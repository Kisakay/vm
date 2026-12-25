//! Public IPs relayed by an edge VPS - validation, allocation, libvirt and
//! edge orchestration (routes in `routes/pubip.rs`, schema in `db/pubip.rs`,
//! design in `docs/public-ips.md`).
//!
//! ```text
//! Internet ─▶ edge (public P) ─DNAT P→I─▶ wg tunnel ─▶ node network (bridge) ─▶ VM (I)
//! VM ─▶ node (policy routing: tunnel only) ─▶ edge ─SNAT I→P─▶ Internet
//! ```
//!
//! Node side (no root on the node): `virsh net-update … ip-dhcp-host` pins
//! the internal address I to the NIC's MAC, `virsh attach-device` adds a
//! NIC on the edge's libvirt network when the VM has none. Edge side: the
//! whole desired state of the edge (every assigned `{public, internal}`) is
//! sent as JSON on the stdin of `sudo -n /usr/local/sbin/kisavm-edge apply`
//! over SSH; the helper validates it again and fails closed.
//!
//! Every command is argv (no shell on our side); the only strings that
//! reach a remote shell are the four constant words of the helper call.

use crate::config::cfg;
use crate::db::{Assignment, Db, EdgeDef, EdgeRow, PublicIpRow, SavedNic, SavedPublicIp};
use crate::error::{ApiError, bad};
use crate::exec::{Out, run_input, ssh_dir, virsh};
use crate::parse::{attr_of, find_tags};
use crate::types::Hv;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::sync::LazyLock;
use std::time::Duration;

/// Where the admin installs the helper on the edge (docs/public-ips.md).
pub const EDGE_HELPER: &str = "/usr/local/sbin/kisavm-edge";
/// Wall-clock limit of one SSH call to an edge.
pub const EDGE_TIMEOUT: Duration = Duration::from_secs(60);
/// At most this many mappings per edge (same limit as the helper).
pub const MAX_MAPPINGS: usize = 256;

/// One assign / release / push at a time: internal address allocation and
/// the edge's desired state are read-modify-write across DB, node and edge.
static OP_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

pub async fn op_lock() -> tokio::sync::MutexGuard<'static, ()> {
    OP_LOCK.lock().await
}

// ---------------------------------------------------------------- IPv4

/// Strict dotted quad: four decimal octets 0–255, no leading zero, nothing
/// else (no CIDR, no spaces, no IPv6).
pub fn parse_ipv4(s: &str) -> Option<Ipv4Addr> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut o = [0u8; 4];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|b| b.is_ascii_digit()) || (p.len() > 1 && p.starts_with('0')) {
            return None;
        }
        o[i] = p.parse::<u16>().ok().filter(|v| *v <= 255)? as u8;
    }
    Some(Ipv4Addr::from(o))
}

fn in_cidr(ip: u32, net: u32, prefix: u8) -> bool {
    let mask = if prefix == 0 { 0 } else { u32::MAX << (32 - prefix as u32) };
    ip & mask == net & mask
}

const NOT_PUBLIC: &[(u32, u8)] = &[
    (0x00000000, 8),  // 0.0.0.0/8 "this network"
    (0x0A000000, 8),  // 10/8
    (0x64400000, 10), // 100.64/10 CGNAT
    (0x7F000000, 8),  // loopback
    (0xA9FE0000, 16), // link-local
    (0xAC100000, 12), // 172.16/12
    (0xC0000000, 24), // 192.0.0/24 IETF
    (0xC0000200, 24), // TEST-NET-1
    (0xC0586300, 24), // 6to4 relay anycast
    (0xC0A80000, 16), // 192.168/16
    (0xC6120000, 15), // benchmarking
    (0xC6336400, 24), // TEST-NET-2
    (0xCB007100, 24), // TEST-NET-3
    (0xE0000000, 4),  // multicast
    (0xF0000000, 4),  // reserved + broadcast
];

/// Routable unicast address (what a provider can sell). Same list as the
/// helper's `is_public_int`.
pub fn is_public_v4(ip: Ipv4Addr) -> bool {
    let n = u32::from(ip);
    !NOT_PUBLIC.iter().any(|(net, p)| in_cidr(n, *net, *p))
}

fn is_private_v4(n: u32) -> bool {
    [(0x0A000000u32, 8u8), (0xAC100000, 12), (0xC0A80000, 16), (0x64400000, 10)].iter().any(|(net, p)| in_cidr(n, *net, *p))
}

/// Tenant subnet `a.b.c.d/16..29`, private, host bits zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Subnet {
    pub net: u32,
    pub prefix: u8,
}

impl Subnet {
    pub fn parse(s: &str) -> Result<Subnet, &'static str> {
        const BAD: &str = "invalid subnet (private a.b.c.d/16 to /29, e.g. 10.99.1.0/24)";
        let (ip, len) = s.split_once('/').ok_or(BAD)?;
        if len.is_empty() || len.len() > 2 || !len.bytes().all(|b| b.is_ascii_digit()) || (len.len() > 1 && len.starts_with('0')) {
            return Err(BAD);
        }
        let prefix: u8 = len.parse().map_err(|_| BAD)?;
        if !(16..=29).contains(&prefix) {
            return Err(BAD);
        }
        let net = u32::from(parse_ipv4(ip).ok_or(BAD)?);
        if net & !Self::mask_of(prefix) != 0 {
            return Err("subnet has host bits set (use the network address, e.g. 10.99.1.0/24)");
        }
        if !is_private_v4(net) {
            return Err("subnet must be a private range (10/8, 172.16/12, 192.168/16, 100.64/10)");
        }
        Ok(Subnet { net, prefix })
    }

    fn mask_of(prefix: u8) -> u32 {
        u32::MAX << (32 - prefix as u32)
    }
    pub fn mask(&self) -> u32 {
        Self::mask_of(self.prefix)
    }
    pub fn broadcast(&self) -> u32 {
        self.net | !self.mask()
    }
    /// The node's address on the bridge (`.1`).
    pub fn gateway(&self) -> u32 {
        self.net + 1
    }
    pub fn contains(&self, ip: u32) -> bool {
        in_cidr(ip, self.net, self.prefix)
    }
    /// Usable by a tenant: inside, not network / gateway / broadcast.
    pub fn is_host(&self, ip: u32) -> bool {
        self.contains(ip) && ip != self.net && ip != self.gateway() && ip != self.broadcast()
    }
}

impl std::fmt::Display for Subnet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", Ipv4Addr::from(self.net), self.prefix)
    }
}

// ---------------------------------------------------------------- names

/// Linux interface name accepted by the helper.
pub fn valid_iface(s: &str) -> bool {
    !s.is_empty() && s.len() <= 15 && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// libvirt network name (also a virsh argument: never starts with `-`).
pub fn valid_net_name(s: &str) -> bool {
    crate::config::valid_name(s) && s.len() <= 64 && s.as_bytes()[0].is_ascii_alphanumeric()
}

/// `52:54:00:ab:cd:ef` (lowercase hex, six octets).
pub fn valid_mac(s: &str) -> bool {
    let p: Vec<&str> = s.split(':').collect();
    p.len() == 6 && p.iter().all(|x| x.len() == 2 && x.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

/// Random MAC in the QEMU/KVM prefix.
pub fn random_mac() -> String {
    let b: [u8; 3] = rand::random();
    format!("52:54:00:{:02x}:{:02x}:{:02x}", b[0], b[1], b[2])
}

/// Free text (label, notes): trimmed, bounded, no control characters
/// except newlines in notes.
pub fn clean_text(s: &str, max: usize, multiline: bool) -> Result<String, String> {
    let t = s.trim();
    if t.chars().count() > max {
        return Err(format!("text too long (max {max} characters)"));
    }
    if t.chars().any(|c| c.is_control() && !(multiline && c == '\n')) {
        return Err("control characters are not allowed".into());
    }
    Ok(t.to_string())
}

/// Validate an edge definition (`{name, ssh, outIface?, wgIface?, node,
/// subnet, network}`). Node existence and the libvirt network are checked
/// by the route (they need I/O).
pub fn validate_edge(b: &Value) -> Result<EdgeDef, String> {
    let s = |k: &str| crate::ctx::jstr(b, k).trim().to_string();
    let name = s("name");
    if !crate::config::valid_name(&name) || name.len() > 32 {
        return Err("invalid edge name (a-z, 0-9, _ - ., max 32)".into());
    }
    let ssh = s("ssh");
    if !crate::hv_mgmt::is_safe_ssh_target(&ssh) {
        return Err("invalid ssh (expected user@host, e.g. kisavm@relay.example.net)".into());
    }
    let or = |k: &str, d: &str| {
        let v = s(k);
        if v.is_empty() { d.to_string() } else { v }
    };
    let out_iface = or("outIface", "ens3");
    let wg_iface = or("wgIface", "wg0");
    if !valid_iface(&out_iface) {
        return Err("invalid out interface ([a-z0-9], max 15, e.g. ens3)".into());
    }
    if !valid_iface(&wg_iface) {
        return Err("invalid WireGuard interface ([a-z0-9], max 15, e.g. wg0)".into());
    }
    if out_iface == wg_iface {
        return Err("out and WireGuard interfaces must differ".into());
    }
    let node = s("node");
    if !crate::config::valid_name(&node) || node.len() > 32 {
        return Err("invalid node name".into());
    }
    let subnet = Subnet::parse(&s("subnet")).map_err(String::from)?;
    let network = s("network");
    if !valid_net_name(&network) {
        return Err("invalid libvirt network name".into());
    }
    Ok(EdgeDef { name, ssh, out_iface, wg_iface, node, subnet: subnet.to_string(), network })
}

// ---------------------------------------------------------------- desired state

/// The JSON the helper accepts (`edge/kisavm-edge`, schema version 1).
pub fn desired_state(e: &EdgeRow, mappings: &[(String, String)]) -> Value {
    let mut m: Vec<&(String, String)> = mappings.iter().collect();
    m.sort();
    json!({
        "version": 1,
        "subnet": e.subnet,
        "outIface": e.out_iface,
        "wgIface": e.wg_iface,
        "mappings": m.iter().map(|(p, i)| json!({ "public": p, "internal": i })).collect::<Vec<_>>(),
    })
}

/// Same checks as the helper, on our side first (a bad row never leaves).
pub fn check_desired(e: &EdgeRow, mappings: &[(String, String)]) -> Result<(), String> {
    let sn = Subnet::parse(&e.subnet).map_err(String::from)?;
    if !valid_iface(&e.out_iface) || !valid_iface(&e.wg_iface) || e.out_iface == e.wg_iface {
        return Err("invalid edge interfaces".into());
    }
    if mappings.len() > MAX_MAPPINGS {
        return Err(format!("more than {MAX_MAPPINGS} public IPs on one edge"));
    }
    let (mut pubs, mut ints) = (HashSet::new(), HashSet::new());
    for (p, i) in mappings {
        let pa = parse_ipv4(p).filter(|a| is_public_v4(*a)).ok_or_else(|| format!("invalid public address {p}"))?;
        let ia = parse_ipv4(i).ok_or_else(|| format!("invalid internal address {i}"))?;
        if !sn.is_host(u32::from(ia)) {
            return Err(format!("internal address {i} is not a host of {}", e.subnet));
        }
        if !pubs.insert(pa) || !ints.insert(ia) {
            return Err("duplicate address in the edge state".into());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- edge SSH

/// Private key of an edge (`<ssh dir>/edge-<id>`; ids are hex).
pub fn edge_key_file(id: &str) -> String {
    let safe: String = id.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    format!("{}/edge-{safe}", ssh_dir())
}

/// Public key line to put in the edge user's `authorized_keys`.
pub fn edge_public_key(id: &str) -> Option<String> {
    std::fs::read_to_string(format!("{}.pub", edge_key_file(id))).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Helper sub-commands KisaVM may run (constant words only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeCmd {
    Apply,
    Status,
    Check,
}

impl EdgeCmd {
    pub fn word(self) -> &'static str {
        match self {
            EdgeCmd::Apply => "apply",
            EdgeCmd::Status => "status",
            EdgeCmd::Check => "check",
        }
    }
}

/// `ssh … user@host -- sudo -n /usr/local/sbin/kisavm-edge <cmd>`. The host
/// key must already be pinned (`StrictHostKeyChecking=yes`) when a
/// known_hosts file is configured; the key is the edge's own.
pub fn edge_ssh_argv(target: &str, key: &str, known_hosts: &str, cmd: EdgeCmd) -> Vec<String> {
    let mut a: Vec<String> = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "IdentitiesOnly=yes"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    a.push("-o".into());
    a.push(format!("StrictHostKeyChecking={}", if known_hosts.is_empty() { cfg().ssh_strict.as_str() } else { "yes" }));
    if !known_hosts.is_empty() {
        a.push("-o".into());
        a.push(format!("UserKnownHostsFile={known_hosts}"));
    }
    a.push("-i".into());
    a.push(key.to_string());
    a.push(target.to_string());
    a.push("--".into());
    for w in ["sudo", "-n", EDGE_HELPER, cmd.word()] {
        a.push(w.to_string());
    }
    a
}

/// Turn a failed SSH/helper call into an actionable message.
pub fn explain_edge_failure(o: &Out, target: &str) -> String {
    // The helper prints {"ok":false,"error":…} on stdout.
    if let Some(e) = serde_json::from_str::<Value>(o.out.lines().last().unwrap_or("")).ok().and_then(|v| v["error"].as_str().map(str::to_string)) {
        return format!("edge helper: {e}");
    }
    let err = o.err.trim();
    let low = err.to_lowercase();
    let user = target.split('@').next().unwrap_or("kisavm");
    if o.code == 124 {
        return format!("edge did not answer in time ({err})");
    }
    if low.contains("host key verification failed") || low.contains("remote host identification has changed") {
        return "edge host key unknown or changed: test the edge and trust its fingerprint again".into();
    }
    if low.contains("permission denied (publickey") {
        return format!("SSH key refused: add the edge's public key to ~{user}/.ssh/authorized_keys on the relay");
    }
    if low.contains("a password is required") || low.contains("a terminal is required") || low.contains("not allowed to execute") || low.contains("may not run sudo") {
        return format!("sudo refused: install the sudoers line `{user} ALL=(root) NOPASSWD: {EDGE_HELPER}` (visudo -f /etc/sudoers.d/kisavm-edge)");
    }
    if low.contains("command not found") || low.contains("no such file") {
        return format!("helper missing: install edge/kisavm-edge at {EDGE_HELPER} (root:root, 0755)");
    }
    if low.contains("could not resolve") || low.contains("connection refused") || low.contains("no route") || low.contains("timed out") {
        return format!("edge unreachable over SSH: {err}");
    }
    if err.is_empty() { format!("edge call failed (exit {})", o.code) } else { format!("edge call failed: {err}") }
}

/// Run a helper sub-command on an edge; `Ok(json)` only for `{"ok":true…}`.
pub async fn edge_exec(e: &EdgeRow, cmd: EdgeCmd, input: Option<&[u8]>) -> Result<Value, String> {
    if !crate::hv_mgmt::is_safe_ssh_target(&e.ssh) {
        return Err("invalid edge SSH target".into());
    }
    let argv = edge_ssh_argv(&e.ssh, &edge_key_file(&e.id), &cfg().ssh_known_hosts_file, cmd);
    let o = run_input(&argv, Some(input.unwrap_or(b"")), EDGE_TIMEOUT).await;
    let parsed = o.out.lines().rev().find_map(|l| serde_json::from_str::<Value>(l.trim()).ok().filter(Value::is_object));
    match parsed {
        Some(v) if o.ok() && v["ok"] == true => Ok(v),
        _ => Err(explain_edge_failure(&o, &e.ssh)),
    }
}

/// Push the full desired state of an edge (records the outcome on the row).
pub async fn push_edge(d: &Db, e: &EdgeRow, mappings: &[(String, String)]) -> Result<Value, String> {
    if e.active == 0 {
        let msg = "edge not trusted yet: test it and trust its host key".to_string();
        let _ = d.set_edge_sync(&e.id, false, &msg);
        return Err(msg);
    }
    check_desired(e, mappings)?;
    let body = serde_json::to_vec(&desired_state(e, mappings)).map_err(|x| x.to_string())?;
    let r = edge_exec(e, EdgeCmd::Apply, Some(&body)).await;
    let _ = d.set_edge_sync(&e.id, r.is_ok(), r.as_ref().err().map(String::as_str).unwrap_or(""));
    r
}

/// Push what the database says.
pub async fn sync_edge(d: &Db, e: &EdgeRow) -> Result<Value, String> {
    let m = d.edge_mappings(&e.id).map_err(|x| x.to_string())?;
    push_edge(d, e, &m).await
}

// ---------------------------------------------------------------- libvirt parsing

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhcpHost {
    pub mac: String,
    pub ip: String,
}

/// What we need from `virsh net-dumpxml` (IPv4 part only).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NetXml {
    pub bridge: Option<String>,
    /// Address of the node on the bridge, and its prefix.
    pub ip: Option<(u32, u8)>,
    /// Dynamic DHCP ranges (inclusive).
    pub ranges: Vec<(u32, u32)>,
    pub hosts: Vec<DhcpHost>,
}

fn prefix_of_netmask(m: &str) -> Option<u8> {
    let n = u32::from(parse_ipv4(m)?);
    let p = n.leading_ones();
    (n.count_ones() == p).then_some(p as u8)
}

/// Parse the first IPv4 `<ip>` block of a network definition.
pub fn parse_net_xml(xml: &str) -> NetXml {
    let mut out = NetXml::default();
    if let Some(&(s, e)) = find_tags(xml, "bridge").first() {
        out.bridge = attr_of(&xml[s..e], "name").map(str::to_string);
    }
    // The IPv4 <ip …> element and its body (up to </ip> or a self-close).
    for (s, e) in find_tags(xml, "ip") {
        let tag = &xml[s..e];
        if attr_of(tag, "family").is_some_and(|f| f != "ipv4") {
            continue;
        }
        let Some(addr) = attr_of(tag, "address").and_then(parse_ipv4) else { continue };
        let prefix = attr_of(tag, "prefix").and_then(|p| p.parse::<u8>().ok()).or_else(|| attr_of(tag, "netmask").and_then(prefix_of_netmask));
        let Some(prefix) = prefix.filter(|p| *p <= 32) else { continue };
        out.ip = Some((u32::from(addr), prefix));
        let body_end = if tag.ends_with("/>") { e } else { xml[e..].find("</ip>").map(|i| e + i).unwrap_or(xml.len()) };
        let body = &xml[e..body_end];
        for (rs, re) in find_tags(body, "range") {
            let t = &body[rs..re];
            if let (Some(a), Some(b)) = (attr_of(t, "start").and_then(parse_ipv4), attr_of(t, "end").and_then(parse_ipv4)) {
                out.ranges.push((u32::from(a), u32::from(b)));
            }
        }
        for (hs, he) in find_tags(body, "host") {
            let t = &body[hs..he];
            if let (Some(m), Some(ip)) = (attr_of(t, "mac"), attr_of(t, "ip")) {
                out.hosts.push(DhcpHost { mac: m.to_ascii_lowercase(), ip: ip.to_string() });
            }
        }
        break;
    }
    out
}

/// One row of `virsh domiflist`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DomIf {
    pub kind: String,
    pub source: String,
    pub mac: String,
}

/// `virsh domiflist <dom>`: `Interface  Type  Source  Model  MAC` + rule.
pub fn parse_domiflist(out: &str) -> Vec<DomIf> {
    out.lines()
        .filter_map(|l| {
            let c: Vec<&str> = l.split_whitespace().collect();
            if c.len() < 5 || c[0].eq_ignore_ascii_case("interface") {
                return None;
            }
            let mac = c[c.len() - 1].to_ascii_lowercase();
            valid_mac(&mac).then(|| DomIf { kind: c[1].to_string(), source: c[2].to_string(), mac })
        })
        .collect()
}

// ---------------------------------------------------------------- reinstall: saved NICs

/// NICs of a domain definition (`virsh dumpxml --inactive`), in order.
/// Raw: [`check_saved_nic`] decides whether one can be recreated.
pub fn parse_dom_nics(xml: &str) -> Vec<SavedNic> {
    let mut out = Vec::new();
    for (s, e) in find_tags(xml, "interface") {
        let tag = &xml[s..e];
        let kind = attr_of(tag, "type").unwrap_or("").to_string();
        let body = if tag.ends_with("/>") { "" } else { &xml[e..xml[e..].find("</interface>").map(|i| e + i).unwrap_or(xml.len())] };
        let first = |name: &str| find_tags(body, name).first().map(|&(a, b)| &body[a..b]);
        let source = first("source").and_then(|t| match kind.as_str() {
            "network" => attr_of(t, "network"),
            "bridge" => attr_of(t, "bridge"),
            _ => attr_of(t, "dev").or_else(|| attr_of(t, "network")).or_else(|| attr_of(t, "bridge")),
        });
        let filter_tag = first("filterref");
        let filter_ip = find_tags(body, "parameter")
            .iter()
            .map(|&(a, b)| &body[a..b])
            .find(|t| attr_of(t, "name") == Some("IP"))
            .and_then(|t| attr_of(t, "value"))
            .map(str::to_string);
        out.push(SavedNic {
            kind,
            source: source.unwrap_or("").to_string(),
            mac: first("mac").and_then(|t| attr_of(t, "address")).unwrap_or("").to_ascii_lowercase(),
            model: first("model").and_then(|t| attr_of(t, "type")).map(str::to_string),
            filter: filter_tag.and_then(|t| attr_of(t, "filter")).map(str::to_string),
            filter_ip: filter_tag.and(filter_ip),
        });
    }
    out
}

/// Host bridge name (`br0`, `virbr-pub`): an interface name, never `-…`.
pub fn valid_bridge(s: &str) -> bool {
    !s.is_empty() && s.len() <= 15 && s.as_bytes()[0].is_ascii_alphanumeric() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

fn valid_model(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.as_bytes()[0].is_ascii_alphanumeric() && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
}

/// Can this NIC be recreated as is by virt-install? Every value ends up in a
/// comma-separated `--network` option: only plain names are accepted.
pub fn check_saved_nic(n: &SavedNic) -> Result<(), String> {
    match n.kind.as_str() {
        "network" if valid_net_name(&n.source) => {}
        "bridge" if valid_bridge(&n.source) => {}
        "network" | "bridge" => return Err(format!("{} '{}' has an unsupported name", n.kind, n.source)),
        k => return Err(format!("interface type '{k}' cannot be recreated (only network and bridge)")),
    }
    if !valid_mac(&n.mac) {
        return Err(format!("NIC on {} has no usable MAC address", n.source));
    }
    if n.model.as_deref().is_some_and(|m| !valid_model(m)) {
        return Err(format!("NIC {} has an unsupported model", n.mac));
    }
    if n.filter.as_deref().is_some_and(|f| !valid_net_name(f)) {
        return Err(format!("NIC {} has an unsupported nwfilter name", n.mac));
    }
    if n.filter_ip.as_deref().is_some_and(|ip| parse_ipv4(ip).is_none()) {
        return Err(format!("NIC {} has an unsupported nwfilter IP", n.mac));
    }
    Ok(())
}

/// virt-install `--network` value recreating `n` (checked before): same
/// source, same MAC, same model, same nwfilter (its `IP` parameter is
/// pinned afterwards with `update-device`, virt-install cannot set it).
pub fn saved_nic_arg(n: &SavedNic) -> String {
    let mut a = format!("{}={},mac={}", n.kind, n.source, n.mac);
    if let Some(m) = &n.model {
        a.push_str(&format!(",model={m}"));
    }
    if let Some(f) = &n.filter {
        a.push_str(&format!(",filterref={f}"));
    }
    a
}

/// Full `<interface>` of a saved NIC with its nwfilter IP (`update-device`).
pub fn saved_nic_xml(n: &SavedNic) -> String {
    let src = if n.kind == "bridge" { format!("<source bridge='{}'/>", n.source) } else { format!("<source network='{}'/>", n.source) };
    let model = n.model.as_deref().map(|m| format!("<model type='{m}'/>")).unwrap_or_default();
    let filter = match (&n.filter, &n.filter_ip) {
        (Some(f), Some(ip)) => format!("<filterref filter='{f}'><parameter name='IP' value='{ip}'/></filterref>"),
        (Some(f), None) => format!("<filterref filter='{f}'/>"),
        _ => String::new(),
    };
    format!("<interface type='{}'>{src}<mac address='{}'/>{model}{filter}</interface>", n.kind, n.mac)
}

/// The public IP was released while the reinstall was pending: recreate
/// the NICs as a release would have left them (the edge NIC KisaVM added
/// goes away, a dedicated VM gets its NIC on `default` back).
pub fn nics_after_release(nics: &[SavedNic], ip: &SavedPublicIp) -> Vec<SavedNic> {
    let mut out: Vec<SavedNic> = nics.iter().filter(|n| !(ip.nic_added && n.mac == ip.mac)).cloned().collect();
    if ip.dedicated && !out.iter().any(|n| n.kind == "network" && n.source == "default") {
        let mut m = random_mac();
        while out.iter().any(|n| n.mac == m) {
            m = random_mac();
        }
        out.push(SavedNic { kind: "network".into(), source: "default".into(), mac: m, model: Some("virtio".into()), filter: None, filter_ip: None });
    }
    out
}

/// Pin the nwfilter `IP` parameter of the recreated NICs (best effort,
/// warnings returned): virt-install set the filter, not its parameter.
pub async fn pin_nic_filters(hv: &Hv, vm: &str, nics: &[SavedNic]) -> Vec<String> {
    let mut warnings = Vec::new();
    let todo: Vec<&SavedNic> = nics.iter().filter(|n| n.filter.is_some() && n.filter_ip.is_some()).collect();
    if todo.is_empty() {
        return warnings;
    }
    let live = dom_live(hv, vm).await.unwrap_or(false);
    for n in todo {
        let x = match TmpXml::new(&saved_nic_xml(n)) {
            Ok(x) => x,
            Err(e) => {
                warnings.push(format!("nwfilter of NIC {}: {e}", n.mac));
                continue;
            }
        };
        let path = x.path();
        let mut args = vec!["update-device", vm, path.as_str()];
        args.extend(persist_flags(live));
        let r = virsh(hv, &args).await;
        if !r.ok() {
            warnings.push(format!("{} - the NIC keeps the {} filter in learning mode", err_of(&r, &format!("nwfilter IP of NIC {}", n.mac)), n.filter.as_deref().unwrap_or("")));
        }
    }
    warnings
}

/// `<host mac='…' ip='…'/>` (values validated before).
pub fn dhcp_host_xml(mac: &str, ip: &str) -> String {
    format!("<host mac='{mac}' ip='{ip}'/>")
}

/// `virsh net-update <net> <add-last|delete> ip-dhcp-host <xml> --config [--live]`.
pub fn net_update_args(net: &str, add: bool, xml: &str, live: bool) -> Vec<String> {
    let mut a: Vec<String> = vec!["net-update".into(), net.into(), if add { "add-last" } else { "delete" }.into(), "ip-dhcp-host".into(), xml.into(), "--config".into()];
    if live {
        a.push("--live".into());
    }
    a
}

/// NIC definition on the edge network. With `filter_ip`, libvirt's
/// `clean-traffic` filter stops MAC/IP/ARP spoofing from the guest (a tenant
/// can only send from its own internal address).
pub fn nic_xml(network: &str, mac: &str, filter_ip: Option<&str>) -> String {
    let filter = filter_ip.map(|ip| format!("<filterref filter='clean-traffic'><parameter name='IP' value='{ip}'/></filterref>")).unwrap_or_default();
    format!("<interface type='network'><source network='{network}'/><mac address='{mac}'/><model type='virtio'/>{filter}</interface>")
}


/// Number of leases dnsmasq may hand out on a libvirt network: libvirt sets
/// `dhcp-lease-max` to the total size of the dynamic ranges, the `<host>`
/// reservations do NOT count (bridge_driver.c, networkDnsmasqConfDHCP).
pub fn lease_capacity(ranges: &[(u32, u32)]) -> u64 {
    ranges.iter().map(|(a, b)| u64::from(b.saturating_sub(*a)) + 1).sum()
}

/// Refusal when the network cannot lease one more reserved address: with a
/// one-address range, the first tenant takes the only lease and every other
/// one gets `DHCPNAK … no leases left` despite its reservation (incident
/// 2026-12-25). `extra` = reservations this operation adds.
pub fn lease_shortage(network: &str, subnet: &Subnet, net: &NetXml, extra: usize) -> Option<String> {
    let macs: HashSet<&str> = net.hosts.iter().map(|h| h.mac.as_str()).collect();
    let needed = (macs.len() + extra) as u64;
    let cap = lease_capacity(&net.ranges);
    if cap >= needed {
        return None;
    }
    let b = subnet.broadcast();
    let (lo, hi) = (Ipv4Addr::from(b.saturating_sub(55)), Ipv4Addr::from(b.saturating_sub(5)));
    Some(format!(
        "libvirt network '{network}' can lease only {cap} address(es) at a time (dnsmasq dhcp-lease-max = size of its DHCP ranges; reservations do not count) and {needed} VM(s) would need one: the guest would get no address. Widen the range on the node first, e.g. virsh net-update {network} add ip-dhcp-range \"<range start='{lo}' end='{hi}'/>\" --live --config"
    ))
}

/// Full `<interface …>…</interface>` element of the NIC with `mac` in a
/// domain XML.
pub fn dom_nic_block(xml: &str, mac: &str) -> Option<String> {
    let want = mac.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = xml[from..].find("<interface") {
        let s = from + i;
        let e = xml[s..].find("</interface>").map(|j| s + j + "</interface>".len())?;
        let block = &xml[s..e];
        if block.to_ascii_lowercase().contains(&format!("address='{want}'")) || block.to_ascii_lowercase().contains(&format!("address=\"{want}\"")) {
            return Some(block.to_string());
        }
        from = e;
    }
    None
}

/// The `<address type='pci' …/>` tag of an interface element.
pub fn pci_address_tag(block: &str) -> Option<String> {
    for (s, e) in find_tags(block, "address") {
        let tag = &block[s..e];
        if attr_of(tag, "type") == Some("pci") {
            let t = tag.trim_end_matches('>').trim_end_matches('/').trim_end();
            return Some(format!("{t}/>"));
        }
    }
    None
}

/// An interface element made re-attachable: runtime-only children
/// (`<target dev='vnetN'/>`, `<alias/>`) removed.
pub fn reattachable_nic(block: &str) -> String {
    let mut out = String::new();
    for line in block.split_inclusive('>') {
        let l = line.trim_start();
        if l.starts_with("<target ") || l.starts_with("<alias ") {
            continue;
        }
        out.push_str(line);
    }
    out
}

/// An interface element with `clean-traffic` pinned to `ip`, inserted before
/// its `<address>` (or at the end). The element must not have a filter yet.
pub fn with_clean_traffic(block: &str, ip: &str) -> String {
    let f = format!("<filterref filter='clean-traffic'><parameter name='IP' value='{ip}'/></filterref>");
    match block.find("<address") {
        Some(i) => format!("{}{f}{}", &block[..i], &block[i..]),
        None => block.replacen("</interface>", &format!("{f}</interface>"), 1),
    }
}

/// `nic_xml` at a given PCI address (the slot of the NIC it replaces).
pub fn nic_xml_at(network: &str, mac: &str, filter_ip: Option<&str>, address: Option<&str>) -> String {
    let x = nic_xml(network, mac, filter_ip);
    match address {
        Some(a) => x.replacen("</interface>", &format!("{a}</interface>"), 1),
        None => x,
    }
}
/// `virsh attach-device|detach-interface` flags for a persistent change,
/// applied live too when the domain runs.
pub fn persist_flags(live: bool) -> Vec<&'static str> {
    if live { vec!["--config", "--live"] } else { vec!["--config"] }
}


/// (MAC, address) of the IPv4 leases in `virsh net-dhcp-leases <net>`:
/// ` 2026-12-26 08:22:34   52:54:00:6b:2d:69   ipv4   10.7.1.2/24   host   id`.
pub fn parse_dhcp_leases(out: &str) -> Vec<(String, Ipv4Addr)> {
    out.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let mac = f.iter().find(|t| valid_mac(t))?.to_ascii_lowercase();
            let i = f.iter().position(|t| *t == "ipv4")?;
            let ip = parse_ipv4(f.get(i + 1)?.split('/').next()?)?;
            Some((mac, ip))
        })
        .collect()
}

/// Addresses still leased by dnsmasq to ANOTHER MAC. A released address
/// keeps its lease (24 h on pub-m, persisted across dnsmasq restarts, and a
/// deleted VM never sends DHCPRELEASE): handed to a new MAC meanwhile,
/// dnsmasq refuses it ("not using configured address … leased to") and the
/// new tenant gets a dynamic address its filter and the edge do not expect.
async fn leased_to_others(hv: &Hv, net: &str, mac: &str) -> Vec<u32> {
    let r = virsh(hv, &["net-dhcp-leases", net]).await;
    if !r.ok() {
        return vec![];
    }
    parse_dhcp_leases(&r.out).into_iter().filter(|(m, _)| !m.eq_ignore_ascii_case(mac)).map(|(_, ip)| u32::from(ip)).collect()
}
/// Lowest free tenant address: not the network/gateway/broadcast, not in a
/// dynamic DHCP range, not reserved by a DHCP host entry or another
/// assignment.
pub fn allocate_internal(sn: &Subnet, used: &HashSet<u32>, ranges: &[(u32, u32)]) -> Option<Ipv4Addr> {
    (sn.net + 2..sn.broadcast()).find(|ip| sn.is_host(*ip) && !used.contains(ip) && !ranges.iter().any(|(a, b)| (*a..=*b).contains(ip))).map(Ipv4Addr::from)
}

// ---------------------------------------------------------------- node operations

fn err_of(o: &Out, what: &str) -> String {
    format!("{what}: {}", if o.err.is_empty() { o.msg() } else { o.err.clone() })
}

/// Temp file (0600) holding `xml`, removed on drop.
pub(crate) struct TmpXml(std::path::PathBuf);
impl TmpXml {
    pub(crate) fn new(xml: &str) -> Result<TmpXml, String> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let p = std::env::temp_dir().join(format!("kisavm-nic-{}.xml", &crate::tickets::random_token()[..12]));
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&p).map_err(|e| e.to_string())?;
        f.write_all(xml.as_bytes()).map_err(|e| e.to_string())?;
        Ok(TmpXml(p))
    }
    pub(crate) fn path(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}
impl Drop for TmpXml {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Domain running (or paused): changes must also be applied live.
async fn dom_live(hv: &Hv, vm: &str) -> Result<bool, String> {
    let r = virsh(hv, &["domstate", vm]).await;
    if !r.ok() {
        return Err(err_of(&r, "unknown VM"));
    }
    let s = r.out.to_lowercase();
    Ok(s.contains("running") || s.contains("paused"))
}

async fn net_active(hv: &Hv, net: &str) -> Result<bool, String> {
    let r = virsh(hv, &["net-info", net]).await;
    if !r.ok() {
        return Err(format!("libvirt network '{net}' not found on node {} ({})", hv.name, r.err));
    }
    Ok(r.out.lines().any(|l| l.split_once(':').is_some_and(|(k, v)| k.trim() == "Active" && v.trim() == "yes")))
}

/// Read the node network and check it bridges the edge subnet.
pub async fn node_network(hv: &Hv, e: &EdgeRow) -> Result<NetXml, String> {
    let r = virsh(hv, &["net-dumpxml", &e.network]).await;
    if !r.ok() {
        return Err(format!("libvirt network '{}' not found on node {} ({})", e.network, hv.name, r.err));
    }
    let x = parse_net_xml(&r.out);
    let sn = Subnet::parse(&e.subnet).map_err(String::from)?;
    match x.ip {
        Some((ip, p)) if p == sn.prefix && sn.contains(ip) => Ok(x),
        Some((ip, p)) => Err(format!("libvirt network '{}' is {}/{p}, the edge subnet is {}", e.network, Ipv4Addr::from(ip), e.subnet)),
        None => Err(format!("libvirt network '{}' has no IPv4 address", e.network)),
    }
}

async fn has_clean_traffic(hv: &Hv) -> bool {
    let r = virsh(hv, &["nwfilter-list"]).await;
    r.ok() && r.out.lines().any(|l| l.split_whitespace().any(|w| w == "clean-traffic"))
}

/// Options of an assignment.
#[derive(Debug, Clone, Default)]
pub struct AssignOpts {
    /// Detach the VM's NIC(s) on `default`: only the public IP remains.
    pub dedicated: bool,
    /// Explicit internal address (else: existing reservation, else lowest free).
    pub internal: Option<String>,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignOutcome {
    pub address: String,
    pub internal: String,
    pub mac: String,
    pub nic_added: bool,
    pub live: bool,
    pub anti_spoof: bool,
    pub dedicated: bool,
    pub warnings: Vec<String>,
}

/// Assign `ip` (free, on edge `e`) to the VM `vm` (libvirt uuid) of `hv`.
/// Node changes are rolled back on failure; the edge push comes last and a
/// failure there leaves the assignment in place (traffic does not flow
/// until a sync succeeds - fail closed) and is reported as an error.
pub async fn assign(d: &Db, hv: &Hv, e: &EdgeRow, ip: &PublicIpRow, vm: &str, opts: &AssignOpts) -> Result<AssignOutcome, ApiError> {
    if ip.vm.is_some() {
        return Err(bad(format!("{} is already assigned", ip.address), 409));
    }
    if ip.edge_id != e.id {
        return Err(bad("address and edge do not match", 400));
    }
    if hv.name != e.node {
        return Err(bad(format!("this VM is on node {}, edge {} serves node {}", hv.name, e.name, e.node), 400));
    }
    if e.active == 0 {
        return Err(bad(format!("edge {} is not trusted yet: test it and trust its host key first", e.name), 409));
    }
    if let Some(cur) = d.public_ip_of_vm(vm)? {
        return Err(bad(format!("this VM already has the public IP {}", cur.address), 409));
    }
    let sn = Subnet::parse(&e.subnet).map_err(|x| bad(x, 500))?;
    let live = dom_live(hv, vm).await.map_err(|x| bad(x, 404))?;
    if !net_active(hv, &e.network).await.map_err(|x| bad(x, 400))? {
        return Err(bad(format!("libvirt network '{}' is not active on node {}: start it first", e.network, hv.name), 409));
    }
    let net = node_network(hv, e).await.map_err(|x| bad(x, 400))?;
    let ifs = virsh(hv, &["domiflist", vm]).await;
    if !ifs.ok() {
        return Err(bad(err_of(&ifs, "domiflist"), 500));
    }
    let ifaces = parse_domiflist(&ifs.out);
    let existing = ifaces.iter().find(|i| i.kind == "network" && i.source == e.network).cloned();
    let mac = match &existing {
        Some(i) => i.mac.clone(),
        None => {
            let taken: HashSet<&str> = net.hosts.iter().map(|h| h.mac.as_str()).collect();
            let mut m = random_mac();
            while taken.contains(m.as_str()) {
                m = random_mac();
            }
            m
        }
    };
    // Addresses already spoken for: other assignments of this edge, and
    // DHCP reservations of other MACs on the network.
    let mut used: HashSet<u32> = d.edge_internals(&e.id)?.iter().filter_map(|s| parse_ipv4(s)).map(u32::from).collect();
    used.extend(net.hosts.iter().filter(|h| h.mac != mac).filter_map(|h| parse_ipv4(&h.ip)).map(u32::from));
    used.extend(leased_to_others(hv, &e.network, &mac).await);
    let own = net.hosts.iter().find(|h| h.mac == mac).cloned();
    if let Some(why) = lease_shortage(&e.network, &sn, &net, usize::from(own.is_none())) {
        return Err(bad(why, 409));
    }
    let internal: Ipv4Addr = match (&opts.internal, &own) {
        (Some(want), _) => {
            let a = parse_ipv4(want).ok_or_else(|| bad("invalid internal address", 400))?;
            if !sn.is_host(u32::from(a)) {
                return Err(bad(format!("internal address {want} is not a host address of {}", e.subnet), 400));
            }
            if used.contains(&u32::from(a)) {
                return Err(bad(format!("internal address {want} is already used on {}", e.network), 409));
            }
            if let Some(o) = &own
                && o.ip != a.to_string() {
                    return Err(bad(format!("this NIC already has the DHCP reservation {} on {}: assign that address or remove the reservation", o.ip, e.network), 409));
                }
            a
        }
        (None, Some(o)) => {
            let a = parse_ipv4(&o.ip).filter(|a| sn.is_host(u32::from(*a)) && !used.contains(&u32::from(*a)));
            a.ok_or_else(|| bad(format!("the existing DHCP reservation {} of this NIC cannot be used (outside the subnet or taken)", o.ip), 409))?
        }
        (None, None) => allocate_internal(&sn, &used, &net.ranges).ok_or_else(|| bad(format!("no free internal address left in {}", e.subnet), 409))?,
    };
    let internal_s = internal.to_string();

    // Reserve in the DB first: a concurrent request (other process) cannot
    // take the same VM or internal address.
    let a = Assignment { vm: vm.to_string(), hv: hv.name.clone(), internal: internal_s.clone(), mac: mac.clone(), nic_added: existing.is_none(), dedicated: false };
    match d.set_assignment(&ip.address, &a) {
        Ok(true) => {}
        Ok(false) => return Err(bad(format!("{} was assigned meanwhile", ip.address), 409)),
        Err(x) if crate::db::is_unique_violation(&x) => return Err(bad("this VM or internal address is already used by another public IP", 409)),
        Err(x) => return Err(x.into()),
    }
    let mut out = AssignOutcome { address: ip.address.clone(), internal: internal_s.clone(), mac: mac.clone(), nic_added: existing.is_none(), live, ..Default::default() };

    // Dedicated mode with exactly one NIC on `default`: the edge NIC takes its
    // PCI slot (detach first, then attach at that address). The guest sees
    // the same interface name (ens3, enp1s0…) and its existing DHCP config
    // brings it up; a NIC hot-plugged at a new slot gets a new name (ens7)
    // that the guest never configures (incident 2026-12-25).
    let defaults: Vec<&DomIf> = ifaces.iter().filter(|i| i.kind == "network" && i.source == "default").collect();
    let swap: Option<(String, String, String)> = if opts.dedicated && existing.is_none() && defaults.len() == 1 {
        let x = virsh(hv, &["dumpxml", vm]).await;
        let old = defaults[0].mac.clone();
        if x.ok() { dom_nic_block(&x.out, &old).and_then(|b| pci_address_tag(&b).map(|a| (old, reattachable_nic(&b), a))) } else { None }
    } else {
        None
    };

    // Node: DHCP reservation, then the NIC. Undo in reverse on failure.
    let host = dhcp_host_xml(&mac, &internal_s);
    let added_host = own.is_none();
    let node_ops = async {
        let undo_host = || async {
            if added_host {
                let _ = virsh(hv, &net_update_args(&e.network, false, &host, true).iter().map(String::as_str).collect::<Vec<_>>()).await;
            }
        };
        if added_host {
            let r = virsh(hv, &net_update_args(&e.network, true, &host, true).iter().map(String::as_str).collect::<Vec<_>>()).await;
            if !r.ok() {
                return Err(err_of(&r, "DHCP reservation (net-update)"));
            }
        }
        if existing.is_none() {
            if let Some((old, _, _)) = &swap {
                let mut args = vec!["detach-interface", vm, "network", "--mac", old.as_str()];
                args.extend(persist_flags(live));
                let r = virsh(hv, &args).await;
                if !r.ok() {
                    undo_host().await;
                    return Err(err_of(&r, &format!("detach NIC {old} on default")));
                }
            }
            let anti = has_clean_traffic(hv).await;
            let x = TmpXml::new(&nic_xml_at(&e.network, &mac, anti.then_some(internal_s.as_str()), swap.as_ref().map(|s| s.2.as_str())))?;
            let path = x.path();
            let mut args = vec!["attach-device", vm, path.as_str()];
            args.extend(persist_flags(live));
            let r = virsh(hv, &args).await;
            if !r.ok() {
                // Put the default NIC back where it was before reporting.
                if let Some((_, block, _)) = &swap
                    && let Ok(back) = TmpXml::new(block)
                {
                    let p = back.path();
                    let mut a = vec!["attach-device", vm, p.as_str()];
                    a.extend(persist_flags(live));
                    let _ = virsh(hv, &a).await;
                }
                undo_host().await;
                return Err(err_of(&r, "NIC attach (attach-device)"));
            }
            return Ok(anti);
        }
        Ok(false)
    };
    match node_ops.await {
        Ok(anti) => out.anti_spoof = anti,
        Err(x) => {
            let _ = d.clear_assignment(&ip.address);
            return Err(bad(x, 500));
        }
    }
    if let Some(i) = &existing {
        // A NIC already on the edge network (VM created there, or set up by
        // hand) gets the anti-spoofing filter too, pinned to its address:
        // without it the tenant can claim a neighbour's IP or the gateway
        // (audit 2026-12-25: vps-mianzo had none).
        let x = virsh(hv, &["dumpxml", "--inactive", vm]).await;
        let block = if x.ok() { dom_nic_block(&x.out, &i.mac) } else { None };
        match block.as_deref().map(|b| (b, b.contains("<filterref"))) {
            Some((_, true)) => out.anti_spoof = true,
            Some((b, false)) if has_clean_traffic(hv).await => {
                let pinned = with_clean_traffic(&reattachable_nic(b), &internal_s);
                let res = match TmpXml::new(&pinned) {
                    Ok(t) => {
                        let p = t.path();
                        let mut args = vec!["update-device", vm, p.as_str()];
                        args.extend(persist_flags(live));
                        let r = virsh(hv, &args).await;
                        if r.ok() { Ok(()) } else { Err(err_of(&r, "anti-spoofing filter (update-device)")) }
                    }
                    Err(x) => Err(x),
                };
                match res {
                    Ok(()) => out.anti_spoof = true,
                    Err(x) => out.warnings.push(format!("the NIC on {} has NO anti-spoofing filter: {x}", e.network)),
                }
            }
            _ => out.warnings.push(format!("the NIC on {} has NO anti-spoofing filter (clean-traffic unavailable or NIC definition unreadable)", e.network)),
        }
    }
    if live && existing.is_none() && swap.is_none() {
        out.warnings.push("the NIC was hot-plugged: the guest must bring it up with DHCP (or reboot)".into());
    }
    if live && added_host && existing.is_some() {
        out.warnings.push("the guest gets its new address at its next DHCP renewal (or reboot)".into());
    }

    // Dedicated: drop the NIC(s) on `default` (best effort, reported).
    if opts.dedicated {
        // The default NIC whose slot the edge NIC took is already gone.
        let mut detached = usize::from(swap.is_some());
        for i in ifaces.iter().filter(|i| i.kind == "network" && i.source == "default" && swap.as_ref().is_none_or(|s| s.0 != i.mac)) {
            let mut args = vec!["detach-interface", vm, "network", "--mac", i.mac.as_str()];
            args.extend(persist_flags(live));
            let r = virsh(hv, &args).await;
            if r.ok() {
                detached += 1;
            } else {
                out.warnings.push(err_of(&r, &format!("detach NIC {} on default", i.mac)));
            }
        }
        out.dedicated = detached > 0;
        if out.dedicated {
            let _ = d.set_assignment_nic(&ip.address, existing.is_none(), true);
        }
    }

    // Edge last.
    let m = d.edge_mappings(&e.id)?;
    if let Err(x) = push_edge(d, e, &m).await {
        return Err(bad(format!("{} is reserved for the VM on node {} ({}), but the edge could not be updated: {x}. Fix the edge, then Sync it.", ip.address, hv.name, internal_s), 502));
    }
    Ok(out)
}


/// NICs of a VM reserved for a pending setup with the public IP of `e`: the
/// edge NIC (fixed MAC, anti-spoofing pinned to `internal` when the node has
/// the filter) and, unless `dedicated`, a NIC on `default` too.
pub fn pending_nics(e: &EdgeRow, mac: &str, internal: &str, anti: bool, dedicated: bool, default_mac: &str) -> Vec<SavedNic> {
    let mut v = vec![SavedNic {
        kind: "network".into(),
        source: e.network.clone(),
        mac: mac.to_string(),
        model: Some("virtio".into()),
        filter: anti.then(|| "clean-traffic".to_string()),
        filter_ip: anti.then(|| internal.to_string()),
    }];
    if !dedicated {
        v.push(SavedNic { kind: "network".into(), source: "default".into(), mac: default_mac.to_string(), model: Some("virtio".into()), filter: None, filter_ip: None });
    }
    v
}

/// Assign `ip` to a reservation (`pending_id`) whose domain does not exist
/// yet, so that the owner installs with the public IP already working (an
/// edge-network NIC without a mapping has no Internet: the edge drops it).
/// Same shape as what a reinstall keeps: a MAC, its DHCP reservation, the
/// public IP row pointing at `pending_id`. The setup then recreates exactly
/// these NICs and rebinds the address to the new domain; cancelling or
/// expiring the reservation releases it. Everything is rolled back on
/// failure, the edge push included (nothing half-assigned).
pub async fn reserve_for_pending(d: &Db, hv: &Hv, e: &EdgeRow, ip: &PublicIpRow, pending_id: &str, dedicated: bool) -> Result<crate::db::ReinstallNet, ApiError> {
    if ip.vm.is_some() {
        return Err(bad(format!("{} is already assigned", ip.address), 409));
    }
    if ip.edge_id != e.id {
        return Err(bad("address and edge do not match", 400));
    }
    if hv.name != e.node {
        return Err(bad(format!("public IP {} is served on node {} (edge {}), not on {}", ip.address, e.node, e.name, hv.name), 400));
    }
    if e.active == 0 {
        return Err(bad(format!("edge {} is not trusted yet: test it and trust its host key first", e.name), 409));
    }
    let sn = Subnet::parse(&e.subnet).map_err(|x| bad(x, 500))?;
    if !net_active(hv, &e.network).await.map_err(|x| bad(x, 400))? {
        return Err(bad(format!("libvirt network '{}' is not active on node {}: start it first", e.network, hv.name), 409));
    }
    let net = node_network(hv, e).await.map_err(|x| bad(x, 400))?;
    if let Some(why) = lease_shortage(&e.network, &sn, &net, 1) {
        return Err(bad(why, 409));
    }
    let taken: HashSet<&str> = net.hosts.iter().map(|h| h.mac.as_str()).collect();
    let mut mac = random_mac();
    while taken.contains(mac.as_str()) {
        mac = random_mac();
    }
    let mut used: HashSet<u32> = d.edge_internals(&e.id)?.iter().filter_map(|s| parse_ipv4(s)).map(u32::from).collect();
    used.extend(net.hosts.iter().filter_map(|h| parse_ipv4(&h.ip)).map(u32::from));
    used.extend(leased_to_others(hv, &e.network, &mac).await);
    let internal = allocate_internal(&sn, &used, &net.ranges).ok_or_else(|| bad(format!("no free internal address left in {}", e.subnet), 409))?.to_string();

    let a = Assignment { vm: pending_id.to_string(), hv: hv.name.clone(), internal: internal.clone(), mac: mac.clone(), nic_added: true, dedicated };
    match d.set_assignment(&ip.address, &a) {
        Ok(true) => {}
        Ok(false) => return Err(bad(format!("{} was assigned meanwhile", ip.address), 409)),
        Err(x) if crate::db::is_unique_violation(&x) => return Err(bad("this internal address is already used by another public IP", 409)),
        Err(x) => return Err(x.into()),
    }
    let host = dhcp_host_xml(&mac, &internal);
    let r = virsh(hv, &net_update_args(&e.network, true, &host, true).iter().map(String::as_str).collect::<Vec<_>>()).await;
    if !r.ok() {
        let _ = d.clear_assignment(&ip.address);
        return Err(bad(err_of(&r, "DHCP reservation (net-update)"), 500));
    }
    let undo = || async {
        let _ = virsh(hv, &net_update_args(&e.network, false, &host, true).iter().map(String::as_str).collect::<Vec<_>>()).await;
        let _ = d.clear_assignment(&ip.address);
    };
    let anti = has_clean_traffic(hv).await;
    let m = match d.edge_mappings(&e.id) {
        Ok(m) => m,
        Err(x) => {
            undo().await;
            return Err(x.into());
        }
    };
    if let Err(x) = push_edge(d, e, &m).await {
        undo().await;
        // The edge kept its previous state only if the push failed before
        // loading; resync it so it never forwards a rolled-back mapping.
        if let Ok(m2) = d.edge_mappings(&e.id) {
            let _ = push_edge(d, e, &m2).await;
        }
        return Err(bad(format!("the edge could not be updated, nothing was reserved: {x}"), 502));
    }
    let mut dmac = random_mac();
    while dmac == mac {
        dmac = random_mac();
    }
    Ok(crate::db::ReinstallNet {
        prev_vm: pending_id.to_string(),
        nics: pending_nics(e, &mac, &internal, anti, dedicated, &dmac),
        public_ip: Some(SavedPublicIp { address: ip.address.clone(), mac, nic_added: true, dedicated }),
    })
}
/// Release `ip`. The edge is updated FIRST (the mapping disappears before
/// the internal address can be reused); if it cannot be reached nothing
/// changes, unless `force`. Node clean-up is best effort; idempotent.
pub async fn release(d: &Db, e: &EdgeRow, ip: &PublicIpRow, force: bool, vm_gone: bool) -> Result<Vec<String>, ApiError> {
    let mut warnings = Vec::new();
    let Some(vm) = ip.vm.clone() else { return Ok(warnings) };
    let rest: Vec<(String, String)> = d.edge_mappings(&e.id)?.into_iter().filter(|(p, _)| *p != ip.address).collect();
    if let Err(x) = push_edge(d, e, &rest).await {
        if !force {
            return Err(bad(format!("the edge could not be updated, nothing was changed: {x}. Retry, or release with force (the edge keeps forwarding {} until it is synced).", ip.address), 502));
        }
        warnings.push(format!("edge not updated ({x}): sync it as soon as it is reachable"));
    }
    let node = ip.hv.as_deref().unwrap_or(&e.node);
    match crate::hv::hv_by_name(Some(node)) {
        None => warnings.push(format!("node {node} is gone: nothing to clean up there")),
        Some(hv) => {
            if let (Some(mac), Some(internal)) = (&ip.mac, &ip.internal)
                && valid_mac(mac) && parse_ipv4(internal).is_some() {
                    let host = dhcp_host_xml(mac, internal);
                    let active = net_active(&hv, &e.network).await.unwrap_or(false);
                    let r = virsh(&hv, &net_update_args(&e.network, false, &host, active).iter().map(String::as_str).collect::<Vec<_>>()).await;
                    if !r.ok() && !r.err.to_lowercase().contains("couldn't locate") && !r.err.to_lowercase().contains("not found") {
                        warnings.push(err_of(&r, "DHCP reservation removal"));
                    }
                }
            if !vm_gone {
                match dom_live(&hv, &vm).await {
                    Err(_) => {}
                    Ok(live) => {
                        if ip.nic_added != 0
                            && let Some(mac) = ip.mac.as_deref().filter(|m| valid_mac(m)) {
                                let mut args = vec!["detach-interface", vm.as_str(), "network", "--mac", mac];
                                args.extend(persist_flags(live));
                                let r = virsh(&hv, &args).await;
                                if !r.ok() {
                                    warnings.push(err_of(&r, &format!("NIC {mac} detach")));
                                }
                            }
                        if ip.dedicated != 0 {
                            let mut args = vec!["attach-interface", vm.as_str(), "network", "default", "--model", "virtio"];
                            args.extend(persist_flags(live));
                            let r = virsh(&hv, &args).await;
                            if !r.ok() {
                                warnings.push(err_of(&r, "NIC on default re-attach"));
                            }
                        }
                    }
                }
            }
        }
    }
    d.clear_assignment(&ip.address)?;
    Ok(warnings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn netxml(ranges: &[(&str, &str)], hosts: &[(&str, &str)]) -> NetXml {
        NetXml {
            bridge: None,
            ip: None,
            ranges: ranges.iter().map(|(a, b)| (u32::from(parse_ipv4(a).unwrap()), u32::from(parse_ipv4(b).unwrap()))).collect(),
            hosts: hosts.iter().map(|(m, i)| DhcpHost { mac: m.to_string(), ip: i.to_string() }).collect(),
        }
    }

    #[test]
    fn lease_capacity_is_the_range_size() {
        let sn = Subnet::parse("10.99.1.0/24").unwrap();
        // Incident 2026-12-25: one-address range, one tenant already leased.
        let one = netxml(&[("10.99.1.2", "10.99.1.2")], &[("52:54:00:00:00:02", "10.99.1.2")]);
        assert_eq!(lease_capacity(&one.ranges), 1);
        let why = lease_shortage("pub-m", &sn, &one, 1).expect("second tenant refused");
        assert!(why.contains("can lease only 1") && why.contains("2 VM(s)"), "{why}");
        assert!(why.contains("virsh net-update pub-m add ip-dhcp-range \"<range start='10.99.1.200' end='10.99.1.250'/>\" --live --config"), "{why}");
        // Re-assigning a VM that already has its reservation adds nothing.
        assert!(lease_shortage("pub-m", &sn, &one, 0).is_none());
        let wide = netxml(&[("10.99.1.2", "10.99.1.2"), ("10.99.1.200", "10.99.1.250")], &[("52:54:00:00:00:02", "10.99.1.2")]);
        assert_eq!(lease_capacity(&wide.ranges), 52);
        assert!(lease_shortage("pub-m", &sn, &wide, 1).is_none());
        // No range at all: nothing can be leased.
        assert!(lease_shortage("pub-m", &sn, &netxml(&[], &[]), 1).is_some());
    }

    #[test]
    fn dhcp_leases_of_the_network() {
        // Real `virsh net-dhcp-leases pub-m` output (h2, 2026-12-25).
        let out = " Expiry Time           MAC address         Protocol   IP address    Hostname     Client ID or DUID\n\
-------------------------------------------------------------------------------------------------------------------------------------------\n \
2026-12-26 12:50:46   52:54:00:10:53:92   ipv4       10.7.1.3/24   zeph-prod    ff:b5:5e:67:ff:00:02:00:00:ab:11:e3:ed:96:92:84:63:a8:f5\n \
2026-12-26 08:22:34   52:54:00:6b:2d:69   ipv4       10.7.1.2/24   vps-mianzo   ff:b5:5e:67:ff:00:02:00:00:ab:11:d4:6b:24:2c:1d:38:84:d0\n \
2026-12-26 09:00:00   52:54:00:00:00:99   ipv6       fd00::5/64    x            -\n";
        assert_eq!(
            parse_dhcp_leases(out),
            vec![("52:54:00:10:53:92".to_string(), Ipv4Addr::new(10, 7, 1, 3)), ("52:54:00:6b:2d:69".to_string(), Ipv4Addr::new(10, 7, 1, 2))]
        );
        assert!(parse_dhcp_leases("garbage\n").is_empty());
    }

    #[test]
    fn clean_traffic_insertion() {
        let b = "<interface type='network'><mac address='m'/><source network='pub-m'/><model type='virtio'/><address type='pci' slot='0x03'/></interface>";
        let x = with_clean_traffic(b, "10.7.1.2");
        assert!(x.contains("<model type='virtio'/><filterref filter='clean-traffic'><parameter name='IP' value='10.7.1.2'/></filterref><address"), "{x}");
        let y = with_clean_traffic("<interface type='network'><mac address='m'/></interface>", "10.7.1.3");
        assert!(y.ends_with("<parameter name='IP' value='10.7.1.3'/></filterref></interface>"), "{y}");
    }

    #[test]
    fn nic_pci_slot_reuse() {
        let xml = "<domain><devices>\
<interface type='network'>\n  <mac address='52:54:00:0B:ED:DF'/>\n  <source network='default'/>\n  <target dev='vnet8'/>\n  <model type='virtio'/>\n  <alias name='net0'/>\n  <address type='pci' domain='0x0000' bus='0x00' slot='0x03' function='0x0'/>\n</interface>\
<interface type='network'><mac address='52:54:00:aa:bb:cc'/><source network='pub-m'/></interface>\
</devices></domain>";
        let b = dom_nic_block(xml, "52:54:00:0b:ed:df").expect("found case-insensitively");
        assert!(b.starts_with("<interface") && b.ends_with("</interface>") && b.contains("default") && !b.contains("pub-m"));
        assert_eq!(pci_address_tag(&b).as_deref(), Some("<address type='pci' domain='0x0000' bus='0x00' slot='0x03' function='0x0'/>"));
        let r = reattachable_nic(&b);
        assert!(!r.contains("vnet8") && !r.contains("alias") && r.contains("slot='0x03'") && r.contains("52:54:00:0B:ED:DF"), "{r}");
        assert!(dom_nic_block(xml, "52:54:00:99:99:99").is_none());
        assert!(pci_address_tag(&dom_nic_block(xml, "52:54:00:aa:bb:cc").unwrap()).is_none());
        let n = nic_xml_at("pub-m", "52:54:00:10:53:92", Some("10.7.1.3"), Some("<address type='pci' domain='0x0000' bus='0x00' slot='0x03' function='0x0'/>"));
        assert!(n.ends_with("<address type='pci' domain='0x0000' bus='0x00' slot='0x03' function='0x0'/></interface>"), "{n}");
        assert!(n.contains("<parameter name='IP' value='10.7.1.3'/>"));
        assert_eq!(nic_xml_at("pub-m", "m", None, None), nic_xml("pub-m", "m", None));
    }

    fn edge() -> EdgeRow {
        EdgeRow {
            id: "0123456789abcdef".into(),
            name: "relay1".into(),
            ssh: "kisavm@relay.example".into(),
            out_iface: "ens3".into(),
            wg_iface: "wg0".into(),
            node: "h2".into(),
            subnet: "10.99.1.0/24".into(),
            network: "pub-m".into(),
            active: 1,
            sync_ok: None,
            sync_at: 0,
            sync_error: String::new(),
            created_at: 0,
            updated_at: 0,
        }
    }

    fn nic(kind: &str, source: &str, mac: &str) -> SavedNic {
        SavedNic { kind: kind.into(), source: source.into(), mac: mac.into(), model: Some("virtio".into()), filter: None, filter_ip: None }
    }

    #[test]
    fn dom_nics_from_xml() {
        let xml = "<domain type='kvm'><name>x</name><devices>
          <disk type='file' device='disk'><source file='/img/x.qcow2'/></disk>
          <interface type='network'>
            <mac address='52:54:00:AA:BB:CC'/>
            <source network='pub-m' portid='1f' bridge='virbr-pub'/>
            <target dev='vnet3'/>
            <model type='virtio'/>
            <filterref filter='clean-traffic'>
              <parameter name='IP' value='10.99.1.3'/>
            </filterref>
            <address type='pci' domain='0x0000' bus='0x01' slot='0x00' function='0x0'/>
          </interface>
          <interface type='bridge'><mac address='52:54:00:00:00:01'/><source bridge='br0'/><model type='e1000e'/></interface>
          <interface type='direct'><mac address='52:54:00:00:00:02'/><source dev='eth0' mode='bridge'/></interface>
          <interface type='user'/>
        </devices></domain>";
        let n = parse_dom_nics(xml);
        assert_eq!(n.len(), 4);
        assert_eq!(
            n[0],
            SavedNic { kind: "network".into(), source: "pub-m".into(), mac: "52:54:00:aa:bb:cc".into(), model: Some("virtio".into()), filter: Some("clean-traffic".into()), filter_ip: Some("10.99.1.3".into()) }
        );
        assert_eq!((n[1].kind.as_str(), n[1].source.as_str(), n[1].model.as_deref(), n[1].filter.as_deref()), ("bridge", "br0", Some("e1000e"), None));
        assert_eq!((n[2].kind.as_str(), n[2].source.as_str()), ("direct", "eth0"));
        assert_eq!((n[3].kind.as_str(), n[3].mac.as_str()), ("user", ""));
        assert!(check_saved_nic(&n[0]).is_ok() && check_saved_nic(&n[1]).is_ok());
        assert!(check_saved_nic(&n[2]).unwrap_err().contains("direct"));
        assert!(check_saved_nic(&n[3]).is_err());
        assert!(parse_dom_nics("<domain><devices/></domain>").is_empty());
    }

    #[test]
    fn saved_nic_args_are_injection_free() {
        let mut n = nic("network", "pub-m", "52:54:00:aa:bb:cc");
        n.filter = Some("clean-traffic".into());
        n.filter_ip = Some("10.99.1.3".into());
        assert_eq!(saved_nic_arg(&n), "network=pub-m,mac=52:54:00:aa:bb:cc,model=virtio,filterref=clean-traffic");
        assert_eq!(
            saved_nic_xml(&n),
            "<interface type='network'><source network='pub-m'/><mac address='52:54:00:aa:bb:cc'/><model type='virtio'/><filterref filter='clean-traffic'><parameter name='IP' value='10.99.1.3'/></filterref></interface>"
        );
        let b = SavedNic { model: None, ..nic("bridge", "br-lan", "52:54:00:00:00:01") };
        assert_eq!(saved_nic_arg(&b), "bridge=br-lan,mac=52:54:00:00:00:01");
        // Anything that could add a virt-install sub-option or an XML attribute is refused.
        for bad in [
            nic("network", "pub-m,mac=x", "52:54:00:aa:bb:cc"),
            nic("network", "-x", "52:54:00:aa:bb:cc"),
            nic("bridge", "br0,model=e1000", "52:54:00:aa:bb:cc"),
            nic("bridge", "br'0", "52:54:00:aa:bb:cc"),
            nic("network", "pub-m", "52:54:00:aa:bb:cc,x"),
            nic("network", "pub-m", ""),
            SavedNic { model: Some("virtio,x=1".into()), ..nic("network", "pub-m", "52:54:00:aa:bb:cc") },
            SavedNic { filter: Some("clean'".into()), ..nic("network", "pub-m", "52:54:00:aa:bb:cc") },
            SavedNic { filter: Some("clean-traffic".into()), filter_ip: Some("10.99.1.3'/>".into()), ..nic("network", "pub-m", "52:54:00:aa:bb:cc") },
        ] {
            assert!(check_saved_nic(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn nics_after_a_release_during_reinstall() {
        let pubm = nic("network", "pub-m", "52:54:00:aa:bb:cc");
        let def = nic("network", "default", "52:54:00:11:22:33");
        let ip = |nic_added, dedicated| SavedPublicIp { address: "11.22.33.34".into(), mac: "52:54:00:aa:bb:cc".into(), nic_added, dedicated };
        // NIC added by KisaVM, not dedicated: it goes, default stays.
        assert_eq!(nics_after_release(&[def.clone(), pubm.clone()], &ip(true, false)), vec![def.clone()]);
        // Pre-existing NIC (manual setup): kept as is.
        assert_eq!(nics_after_release(std::slice::from_ref(&pubm), &ip(false, false)), vec![pubm.clone()]);
        // Dedicated: the edge NIC goes, a NIC on default comes back.
        let n = nics_after_release(std::slice::from_ref(&pubm), &ip(true, true));
        assert_eq!(n.len(), 1);
        assert_eq!((n[0].kind.as_str(), n[0].source.as_str()), ("network", "default"));
        assert!(valid_mac(&n[0].mac) && check_saved_nic(&n[0]).is_ok());
        // Dedicated but a default NIC is already there: not doubled.
        assert_eq!(nics_after_release(&[def.clone(), pubm], &ip(true, true)), vec![def]);
    }

    #[test]
    fn strict_ipv4() {
        assert_eq!(parse_ipv4("11.22.33.34"), Some(Ipv4Addr::new(11, 22, 33, 34)));
        assert_eq!(parse_ipv4("0.0.0.0"), Some(Ipv4Addr::new(0, 0, 0, 0)));
        for b in ["", "1.2.3", "1.2.3.4.5", "01.2.3.4", "1.2.3.256", "1.2.3.4/32", " 1.2.3.4", "1.2.3.4\n", "a.b.c.d", "1..2.3", "::1", "1.2.3.+4", "1.2.3.0x1"] {
            assert_eq!(parse_ipv4(b), None, "{b:?}");
        }
    }

    #[test]
    fn public_addresses() {
        for ok in ["11.22.33.34", "11.22.35.9", "8.8.8.8", "100.63.255.255", "172.32.0.1", "223.255.255.254"] {
            assert!(is_public_v4(parse_ipv4(ok).unwrap()), "{ok}");
        }
        for no in ["10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "0.1.2.3", "192.88.99.1", "192.0.0.8"] {
            assert!(!is_public_v4(parse_ipv4(no).unwrap()), "{no}");
        }
    }

    #[test]
    fn subnets() {
        let s = Subnet::parse("10.99.1.0/24").unwrap();
        assert_eq!(s.to_string(), "10.99.1.0/24");
        assert_eq!(Ipv4Addr::from(s.gateway()), Ipv4Addr::new(10, 99, 1, 1));
        assert_eq!(Ipv4Addr::from(s.broadcast()), Ipv4Addr::new(10, 99, 1, 255));
        assert!(s.is_host(u32::from(Ipv4Addr::new(10, 99, 1, 2))));
        for x in ["10.99.1.0", "10.99.1.1", "10.99.1.255", "10.99.2.2"] {
            assert!(!s.is_host(u32::from(parse_ipv4(x).unwrap())), "{x}");
        }
        assert!(Subnet::parse("192.168.0.0/16").is_ok());
        assert!(Subnet::parse("10.0.0.0/29").is_ok());
        for b in ["10.99.1.1/24", "10.0.0.0/8", "10.0.0.0/30", "11.22.33.0/24", "10.99.1.0/024", "10.99.1.0", "10.99.1.0/", "10.99.1.0/24 ", "x/24"] {
            assert!(Subnet::parse(b).is_err(), "{b}");
        }
    }

    #[test]
    fn names_and_macs() {
        assert!(valid_iface("ens3") && valid_iface("wg0") && valid_iface("enp1s0f1"));
        for b in ["", "ENS3", "br-lan", "eth0;", "abcdefghijklmnop", "wg0\n"] {
            assert!(!valid_iface(b), "{b:?}");
        }
        assert!(valid_net_name("pub-m") && valid_net_name("default"));
        assert!(!valid_net_name("-x") && !valid_net_name("a b") && !valid_net_name("a'b"));
        assert!(valid_mac("52:54:00:ab:cd:ef"));
        for b in ["52:54:00:AB:cd:ef", "52:54:00:ab:cd", "52-54-00-ab-cd-ef", "52:54:00:ab:cd:eg", "52:54:00:ab:cd:ef'"] {
            assert!(!valid_mac(b), "{b}");
        }
        for _ in 0..20 {
            let m = random_mac();
            assert!(valid_mac(&m) && m.starts_with("52:54:00:"), "{m}");
        }
        assert_eq!(clean_text("  leased vm  ", 64, false).unwrap(), "leased vm");
        assert!(clean_text("a\nb", 64, false).is_err());
        assert!(clean_text("a\nb", 64, true).is_ok());
        assert!(clean_text(&"x".repeat(65), 64, false).is_err());
    }

    #[test]
    fn edge_validation() {
        let ok = json!({"name":"relay1","ssh":"kisavm@relay.example","node":"h2","subnet":"10.99.1.0/24","network":"pub-m"});
        let e = validate_edge(&ok).unwrap();
        assert_eq!((e.out_iface.as_str(), e.wg_iface.as_str()), ("ens3", "wg0"));
        let with = |k: &str, v: &str| {
            let mut b = ok.clone();
            b[k] = json!(v);
            validate_edge(&b)
        };
        assert!(with("ssh", "-oProxyCommand=x@h").is_err());
        assert!(with("ssh", "kisavm@h;reboot").is_err());
        assert!(with("ssh", "relay.example").is_err());
        assert!(with("outIface", "ens3\"; flush ruleset").is_err());
        assert!(with("wgIface", "ens3").is_err(), "same interfaces");
        assert!(with("subnet", "10.99.1.1/24").is_err());
        assert!(with("subnet", "11.22.33.0/24").is_err());
        assert!(with("network", "--help").is_err());
        assert!(with("node", "a b").is_err());
        assert!(with("name", "").is_err());
        // Subnet normalised.
        assert_eq!(e.subnet, "10.99.1.0/24");
    }

    #[test]
    fn desired_state_json() {
        let m = vec![("11.22.35.9".to_string(), "10.99.1.3".to_string()), ("11.22.33.34".to_string(), "10.99.1.2".to_string())];
        let v = desired_state(&edge(), &m);
        assert_eq!(
            v,
            json!({"version":1,"subnet":"10.99.1.0/24","outIface":"ens3","wgIface":"wg0","mappings":[{"public":"11.22.33.34","internal":"10.99.1.2"},{"public":"11.22.35.9","internal":"10.99.1.3"}]})
        );
        assert!(check_desired(&edge(), &m).is_ok());
        assert!(check_desired(&edge(), &[("10.0.0.1".into(), "10.99.1.2".into())]).is_err());
        assert!(check_desired(&edge(), &[("11.22.33.34".into(), "10.99.2.2".into())]).is_err());
        assert!(check_desired(&edge(), &[("11.22.33.34".into(), "10.99.1.1".into())]).is_err());
        assert!(check_desired(&edge(), &[("11.22.33.34".into(), "10.99.1.2".into()), ("11.22.35.9".into(), "10.99.1.2".into())]).is_err());
        assert!(check_desired(&edge(), &[]).is_ok());
    }

    /// The JSON we produce is accepted by the real helper (when jq exists).
    #[test]
    fn helper_accepts_our_state() {
        if std::process::Command::new("jq").arg("--version").output().is_err() {
            eprintln!("SKIP: jq missing");
            return;
        }
        use std::io::Write;
        let helper = concat!(env!("CARGO_MANIFEST_DIR"), "/../edge/kisavm-edge");
        let v = desired_state(&edge(), &[("11.22.33.34".into(), "10.99.1.2".into())]);
        let mut ch = std::process::Command::new("sh")
            .args([helper, "render"])
            .env("KISAVM_EDGE_PATH", std::env::var("PATH").unwrap_or_default())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        ch.stdin.take().unwrap().write_all(v.to_string().as_bytes()).unwrap();
        let o = ch.wait_with_output().unwrap();
        let text = String::from_utf8_lossy(&o.stdout);
        if !o.status.success() && String::from_utf8_lossy(&o.stderr).contains("must run as root") {
            return;
        }
        assert!(o.status.success(), "{text} {}", String::from_utf8_lossy(&o.stderr));
        assert!(text.contains("iifname \"ens3\" ip daddr 11.22.33.34 dnat to 10.99.1.2"), "{text}");
        assert!(text.contains("oifname \"ens3\" ip saddr 10.99.1.2 snat to 11.22.33.34"), "{text}");
    }

    #[test]
    fn ssh_argv_is_constant_after_target() {
        let a = edge_ssh_argv("kisavm@relay.example", "/ssh/edge-01", "/ssh/known_hosts", EdgeCmd::Apply);
        let i = a.iter().position(|x| x == "kisavm@relay.example").unwrap();
        assert_eq!(&a[i + 1..], ["--", "sudo", "-n", EDGE_HELPER, "apply"]);
        assert!(a.contains(&"StrictHostKeyChecking=yes".to_string()));
        assert!(a.contains(&"UserKnownHostsFile=/ssh/known_hosts".to_string()));
        assert!(a.windows(2).any(|w| w[0] == "-i" && w[1] == "/ssh/edge-01"));
        assert!(a.contains(&"BatchMode=yes".to_string()));
        assert_eq!(edge_ssh_argv("u@h", "/k", "", EdgeCmd::Check).last().unwrap(), "check");
        assert!(edge_key_file("../../etc").ends_with("/edge-______etc"));
    }

    #[test]
    fn failure_messages() {
        let o = |code: i32, out: &str, err: &str| Out { code, out: out.into(), err: err.into() };
        assert!(explain_edge_failure(&o(2, r#"{"ok":false,"error":"interface ens3 not found"}"#, "kisavm-edge: interface ens3 not found"), "kisavm@h").contains("interface ens3 not found"));
        assert!(explain_edge_failure(&o(1, "", "sudo: a password is required"), "kisavm@h").contains("kisavm ALL=(root) NOPASSWD: /usr/local/sbin/kisavm-edge"));
        assert!(explain_edge_failure(&o(255, "", "kisavm@h: Permission denied (publickey)."), "kisavm@h").contains("authorized_keys"));
        assert!(explain_edge_failure(&o(255, "", "Host key verification failed."), "kisavm@h").contains("trust"));
        assert!(explain_edge_failure(&o(1, "", "sudo: /usr/local/sbin/kisavm-edge: command not found"), "kisavm@h").contains("helper missing"));
        assert!(explain_edge_failure(&o(124, "", "ssh: timed out after 60s"), "kisavm@h").contains("in time"));
    }

    #[test]
    fn net_xml_parsing() {
        let xml = r#"<network>
  <name>pub-m</name>
  <forward mode='open'/>
  <bridge name='virbr-pub' stp='on' delay='0'/>
  <mtu size='1420'/>
  <ip address='10.99.1.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='10.99.1.2' end='10.99.1.2'/>
      <host mac='52:54:00:AA:BB:CC' name='rent' ip='10.99.1.2'/>
    </dhcp>
  </ip>
  <ip family='ipv6' address='fd00::1' prefix='64'/>
</network>"#;
        let n = parse_net_xml(xml);
        assert_eq!(n.bridge.as_deref(), Some("virbr-pub"));
        assert_eq!(n.ip, Some((u32::from(Ipv4Addr::new(10, 99, 1, 1)), 24)));
        assert_eq!(n.ranges, vec![(u32::from(Ipv4Addr::new(10, 99, 1, 2)), u32::from(Ipv4Addr::new(10, 99, 1, 2)))]);
        assert_eq!(n.hosts, vec![DhcpHost { mac: "52:54:00:aa:bb:cc".into(), ip: "10.99.1.2".into() }]);
        let p = parse_net_xml("<network><ip address='192.168.100.1' prefix='24'/></network>");
        assert_eq!(p.ip, Some((u32::from(Ipv4Addr::new(192, 168, 100, 1)), 24)));
        assert!(p.hosts.is_empty());
        assert_eq!(prefix_of_netmask("255.255.0.255"), None);
    }

    #[test]
    fn domiflist_parsing() {
        let out = " Interface   Type      Source    Model    MAC\n---------------------------------------------------------\n vnet3       network   default   virtio   52:54:00:12:34:56\n -           network   pub-m     virtio   52:54:00:AA:BB:CC\n";
        let v = parse_domiflist(out);
        assert_eq!(v.len(), 2);
        assert_eq!((v[0].source.as_str(), v[0].mac.as_str()), ("default", "52:54:00:12:34:56"));
        assert_eq!((v[1].kind.as_str(), v[1].source.as_str(), v[1].mac.as_str()), ("network", "pub-m", "52:54:00:aa:bb:cc"));
        assert!(parse_domiflist("").is_empty());
    }

    #[test]
    fn virsh_args() {
        let h = dhcp_host_xml("52:54:00:aa:bb:cc", "10.99.1.3");
        assert_eq!(h, "<host mac='52:54:00:aa:bb:cc' ip='10.99.1.3'/>");
        assert_eq!(net_update_args("pub-m", true, &h, true), vec!["net-update", "pub-m", "add-last", "ip-dhcp-host", &h, "--config", "--live"]);
        assert_eq!(net_update_args("pub-m", false, &h, false), vec!["net-update", "pub-m", "delete", "ip-dhcp-host", &h, "--config"]);
        assert_eq!(
            nic_xml("pub-m", "52:54:00:aa:bb:cc", Some("10.99.1.3")),
            "<interface type='network'><source network='pub-m'/><mac address='52:54:00:aa:bb:cc'/><model type='virtio'/><filterref filter='clean-traffic'><parameter name='IP' value='10.99.1.3'/></filterref></interface>"
        );
        assert!(!nic_xml("pub-m", "52:54:00:aa:bb:cc", None).contains("filterref"));
        assert_eq!(persist_flags(true), vec!["--config", "--live"]);
        assert_eq!(persist_flags(false), vec!["--config"]);
    }

    #[test]
    fn internal_allocation() {
        let s = Subnet::parse("10.99.1.0/24").unwrap();
        let ip = |x: &str| u32::from(parse_ipv4(x).unwrap());
        // .2 is the dynamic range, .3 reserved by another MAC → .4.
        let used: HashSet<u32> = [ip("10.99.1.3")].into_iter().collect();
        assert_eq!(allocate_internal(&s, &used, &[(ip("10.99.1.2"), ip("10.99.1.2"))]), Some(Ipv4Addr::new(10, 99, 1, 4)));
        assert_eq!(allocate_internal(&s, &HashSet::new(), &[]), Some(Ipv4Addr::new(10, 99, 1, 2)));
        // /29: hosts .2–.6 only.
        let small = Subnet::parse("10.0.0.0/29").unwrap();
        let full: HashSet<u32> = (2..=6).map(|n| ip(&format!("10.0.0.{n}"))).collect();
        assert_eq!(allocate_internal(&small, &full, &[]), None);
        let almost: HashSet<u32> = (2..=5).map(|n| ip(&format!("10.0.0.{n}"))).collect();
        assert_eq!(allocate_internal(&small, &almost, &[]), Some(Ipv4Addr::new(10, 0, 0, 6)));
    }
}
