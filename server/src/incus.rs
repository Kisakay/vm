//! LXC system containers driven through the `incus` CLI.
//!
//! Same model as the KVM side: every call is an argv (no shell) - `incus …`
//! on a local node, `ssh <node> -- 'incus' '…'` on a remote one (each
//! argument single-quoted for the remote shell) - and every output is read
//! with `--format json`. This module holds the pure parts (argv building,
//! JSON parsing, validation, the image catalog, cloud-init user-data) plus
//! the cached per-node capability probe.

use crate::exec::{Out, run_timeout, sq, ssh_base};
use crate::parse::{OsFamily, OsInfo, detect_os, yaml_scalar};
use crate::types::Hv;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// Error text of every `/api/containers*` route on a node without Incus.
pub const UNAVAILABLE: &str = "Incus is not available on this node";
/// Ordinary commands (list, config, snapshots, actions).
pub const CMD_TIMEOUT: Duration = Duration::from_secs(120);
/// `incus launch` may download the image first.
pub const LAUNCH_TIMEOUT: Duration = Duration::from_secs(600);
/// `incus info` of the capability probe (a dead node must not hang requests).
const PROBE_TIMEOUT: Duration = Duration::from_secs(12);
/// A node without Incus is re-probed after this long.
const REPROBE_ABSENT: Duration = Duration::from_secs(300);

// ---------------------------------------------------------------- argv

/// argv running `incus <args>` on `hv`: locally as is, remotely through
/// `ssh <node> -- 'incus' '<arg>'…` (every element quoted with [`sq`], so
/// the remote shell sees exactly one word per argument).
pub fn incus_cmd(hv: &Hv, args: &[&str]) -> Vec<String> {
    if !hv.remote {
        let mut v = vec!["incus".to_string()];
        v.extend(args.iter().map(|a| a.to_string()));
        return v;
    }
    let mut v = ssh_base(hv);
    v.push(hv.ssh.clone());
    v.push("--".into());
    v.push(sq("incus"));
    v.extend(args.iter().map(|a| sq(a)));
    v
}

/// Run `incus <args>` on `hv` (remote nodes need `ssh`).
pub async fn incus_t(hv: &Hv, args: &[&str], limit: Duration) -> Out {
    if hv.remote && hv.ssh.is_empty() {
        return Out { code: 1, out: String::new(), err: "REMOTE_SSH not configured (required in remote mode)".into() };
    }
    run_timeout(&incus_cmd(hv, args), limit).await
}

pub async fn incus(hv: &Hv, args: &[&str]) -> Out {
    incus_t(hv, args, CMD_TIMEOUT).await
}

/// Command run inside the container by the shell WebSocket: a login bash
/// when available, else sh. Bash writes its prompt and the echo of what you
/// type on **stderr**: the former `exec bash -l 2>/dev/null` therefore gave a
/// blind shell (no prompt, typed input invisible).
pub const SHELL_INNER: &str = "if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi";

/// argv for the container shell, run on a PTY owned by the server
/// (`crate::pty`). Remote nodes: `ssh -t` (our PTY is its stdin) so the
/// remote `incus exec -t` gets a terminal and window changes are forwarded.
pub fn shell_cmd(hv: &Hv, id: &str) -> Vec<String> {
    let mut argv = incus_cmd(hv, &["exec", id, "-t", "--env", "TERM=xterm-256color", "--", "sh", "-c", SHELL_INNER]);
    if hv.remote {
        argv.insert(1, "-t".into());
    }
    argv
}

// ---------------------------------------------------------------- capability

static CAP: LazyLock<Mutex<HashMap<String, (bool, Instant)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn cap_key(hv: &Hv) -> String {
    // Name + endpoint: a node edited in place (new URI) is probed again.
    format!("{}\u{0}{}\u{0}{}\u{0}{}", hv.id, hv.name, hv.uri, hv.ssh)
}

/// Is a cached answer still good? Present = until the next reload; absent
/// = for [`REPROBE_ABSENT`].
pub fn cache_fresh(present: bool, age: Duration) -> bool {
    present || age < REPROBE_ABSENT
}

/// Cached capability without probing (None = never probed / stale).
pub fn cached(hv: &Hv) -> Option<bool> {
    let m = CAP.lock().unwrap_or_else(|e| e.into_inner());
    m.get(&cap_key(hv)).filter(|(p, at)| cache_fresh(*p, at.elapsed())).map(|(p, _)| *p)
}

/// Probe `incus info` on `hv` now and cache the answer.
pub async fn probe(hv: &Hv) -> bool {
    let ok = incus_t(hv, &["info"], PROBE_TIMEOUT).await.ok();
    CAP.lock().unwrap_or_else(|e| e.into_inner()).insert(cap_key(hv), (ok, Instant::now()));
    ok
}

/// Does `hv` run Incus? (cached; probes when unknown or stale).
pub async fn available(hv: &Hv) -> bool {
    match cached(hv) {
        Some(p) => p,
        None => probe(hv).await,
    }
}

/// Non-blocking variant for hot paths (`/health`): cached answer, and a
/// background probe when unknown/stale (false meanwhile).
pub fn available_now(hv: &Hv) -> bool {
    if let Some(p) = cached(hv) {
        return p;
    }
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        let h = hv.clone();
        rt.spawn(async move {
            probe(&h).await;
        });
    }
    false
}

/// Forget every answer and probe the live nodes again (boot, node reload).
pub fn reprobe_all(nodes: Vec<Hv>) {
    CAP.lock().unwrap_or_else(|e| e.into_inner()).clear();
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async move {
            for h in nodes {
                let ok = probe(&h).await;
                if ok {
                    tracing::info!("[incus] containers available on {}", h.name);
                }
            }
        });
    }
}

// ---------------------------------------------------------------- identity / validation

/// Incus instance name: `ct-` + 12 lowercase hex.
pub fn is_ct_id(s: &str) -> bool {
    s.len() == 15 && s.starts_with("ct-") && s[3..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn new_ct_id() -> String {
    let b: [u8; 6] = rand::random();
    format!("ct-{}", hex::encode(b))
}

/// Display name: VM rules (`[a-zA-Z0-9._-]`), at most 63 characters.
pub fn valid_ct_name(s: &str) -> bool {
    crate::config::valid_name(s) && s.len() <= 63
}

/// Snapshot name `[a-zA-Z0-9._-]{1,63}` (not `.` / `..`, no leading `-`
/// that `incus` would read as an option).
pub fn valid_snapshot_name(s: &str) -> bool {
    valid_ct_name(s) && !s.starts_with('-')
}

/// Curated image of the creation form.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CtImage {
    /// `images:` remote alias (`debian/13`).
    pub id: &'static str,
    pub label: &'static str,
    pub os: &'static str,
    /// A `/cloud` variant exists (cloud-init → SSH keys can be injected).
    pub cloud: bool,
    /// Package providing sshd (installed by cloud-init with keys).
    pub ssh_pkg: &'static str,
}

pub const CATALOG: [CtImage; 8] = [
    CtImage { id: "debian/13", label: "Debian 13 (trixie)", os: "Debian", cloud: true, ssh_pkg: "openssh-server" },
    CtImage { id: "debian/12", label: "Debian 12 (bookworm)", os: "Debian", cloud: true, ssh_pkg: "openssh-server" },
    CtImage { id: "ubuntu/24.04", label: "Ubuntu 24.04 LTS", os: "Ubuntu", cloud: true, ssh_pkg: "openssh-server" },
    CtImage { id: "alpine/3.22", label: "Alpine 3.22", os: "Alpine", cloud: true, ssh_pkg: "openssh" },
    CtImage { id: "archlinux", label: "Arch Linux", os: "Arch", cloud: true, ssh_pkg: "openssh" },
    CtImage { id: "fedora/44", label: "Fedora 44", os: "Fedora", cloud: true, ssh_pkg: "openssh-server" },
    CtImage { id: "rockylinux/9", label: "Rocky Linux 9", os: "RHEL", cloud: true, ssh_pkg: "openssh-server" },
    CtImage { id: "nixos/26.05", label: "NixOS 26.05", os: "NixOS", cloud: false, ssh_pkg: "" },
];

pub fn catalog_image(id: &str) -> Option<&'static CtImage> {
    CATALOG.iter().find(|i| i.id == id)
}

pub fn catalog_json() -> Value {
    Value::Array(CATALOG.iter().map(|i| json!({ "id": i.id, "label": i.label, "os": i.os, "cloud": i.cloud })).collect())
}

/// Incus size string for a byte count (`10GiB`, else `NMiB`, rounded up).
pub fn incus_size(bytes: u64) -> String {
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;
    if bytes > 0 && bytes.is_multiple_of(GIB) {
        format!("{}GiB", bytes / GIB)
    } else {
        format!("{}MiB", bytes.div_ceil(MIB).max(1))
    }
}

/// Bytes of an Incus size (`2GiB`, `512MiB`, `1GB`, `1073741824`,
/// `100kB`). None for percentages / garbage.
pub fn parse_incus_size(s: &str) -> Option<u64> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    let split = t.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(t.len());
    let (num, unit) = t.split_at(split);
    let n: f64 = num.parse().ok().filter(|f: &f64| f.is_finite() && *f >= 0.0)?;
    let mult: f64 = match unit.trim() {
        "" | "B" => 1.0,
        "kB" | "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        "KiB" => 1024.0,
        "MiB" => 1024f64.powi(2),
        "GiB" => 1024f64.powi(3),
        "TiB" => 1024f64.powi(4),
        _ => return None,
    };
    Some((n * mult).round() as u64)
}

/// `limits.cpu`: `"2"` → 2, `"0-3"` → 4, `"0,2"` → 2, empty → 0 (unlimited).
pub fn parse_cpu_limit(s: &str) -> i64 {
    let t = s.trim();
    if t.is_empty() {
        return 0;
    }
    if let Ok(n) = t.parse::<i64>() {
        return n.max(0);
    }
    let mut n = 0i64;
    for part in t.split(',') {
        match part.split_once('-') {
            Some((a, b)) => match (a.trim().parse::<i64>(), b.trim().parse::<i64>()) {
                (Ok(a), Ok(b)) if b >= a => n += b - a + 1,
                _ => return 0,
            },
            None => match part.trim().parse::<i64>() {
                Ok(_) => n += 1,
                Err(_) => return 0,
            },
        }
    }
    n
}

/// Incus status → contract state.
pub fn map_state(status: &str) -> &'static str {
    match status.to_ascii_lowercase().as_str() {
        "running" => "running",
        "stopped" => "stopped",
        "frozen" => "frozen",
        "error" => "error",
        _ => "unknown",
    }
}

/// `2026-11-17T08:00:00.123456789Z` → `2026-11-17T08:00:00Z` (fractional
/// seconds dropped, offset kept). Incus' zero time → empty.
pub fn norm_time(s: &str) -> String {
    if s.is_empty() || s.starts_with("0001-01-01") {
        return String::new();
    }
    match s.find('.') {
        Some(dot) => {
            let rest = &s[dot + 1..];
            let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
            format!("{}{}", &s[..dot], &rest[end..])
        }
        None => s.to_string(),
    }
}

// ---------------------------------------------------------------- parsing

/// One container as read from `incus list --format json`.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CtInfo {
    pub id: String,
    pub status: String,
    pub image: String,
    pub os: String,
    pub cpu: i64,
    pub mem_mib: i64,
    pub disk_gib: i64,
    pub cpu_ns: i64,
    pub mem_bytes: i64,
    pub disk_bytes: i64,
    pub rx_bytes: i64,
    pub tx_bytes: i64,
    pub procs: i64,
    pub ipv4: Vec<String>,
    pub ipv6: Vec<String>,
    pub created_at: String,
    /// Selected configuration keys (see [`selected_config`]).
    pub config: serde_json::Map<String, Value>,
}

fn s_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

fn i_of(v: &Value) -> i64 {
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)).unwrap_or(0).max(0)
}

/// Configuration keys returned by `GET /api/containers/:name`: limits,
/// image metadata, boot and security flags. `volatile.*` (MACs, ids) and
/// `cloud-init.*` (user-data) are left out.
pub fn selected_config(cfg: &serde_json::Map<String, Value>) -> serde_json::Map<String, Value> {
    cfg.iter()
        .filter(|(k, _)| ["limits.", "image.", "boot.", "security.", "snapshots."].iter().any(|p| k.starts_with(p)))
        .map(|(k, v)| (k.clone(), Value::String(s_of(v))))
        .collect()
}

/// One element of the `incus list` array (None for VMs / foreign names).
/// Interface names of the container's `nic` devices (`name`, else the key).
fn nic_names(devices: Option<&serde_json::Map<String, Value>>) -> std::collections::HashSet<String> {
    devices
        .into_iter()
        .flatten()
        .filter(|(_, d)| d.get("type").and_then(Value::as_str) == Some("nic"))
        .map(|(k, d)| d.get("name").and_then(Value::as_str).unwrap_or(k).to_string())
        .collect()
}

/// Interfaces a guest creates itself (used when the NIC devices are unknown).
fn guest_made_iface(name: &str) -> bool {
    ["docker", "br-", "veth", "tailscale", "tun", "tap", "wg", "virbr", "lxcbr", "cni", "flannel", "zt"].iter().any(|p| name.starts_with(p))
}

pub fn parse_instance(v: &Value) -> Option<CtInfo> {
    let id = v.get("name").and_then(Value::as_str)?.to_string();
    if !is_ct_id(&id) {
        return None;
    }
    let kind = v.get("type").and_then(Value::as_str).unwrap_or("container");
    if kind != "container" {
        return None;
    }
    let empty = serde_json::Map::new();
    // expanded_config = instance + profiles (limits often come from a profile).
    let cfg = v.get("expanded_config").and_then(Value::as_object).filter(|m| !m.is_empty()).or_else(|| v.get("config").and_then(Value::as_object)).unwrap_or(&empty);
    let ck = |k: &str| cfg.get(k).map(s_of).unwrap_or_default();
    let devices = v.get("expanded_devices").and_then(Value::as_object).filter(|m| !m.is_empty()).or_else(|| v.get("devices").and_then(Value::as_object));
    let root_size = devices.and_then(|d| d.get("root")).and_then(|r| r.get("size")).map(s_of).unwrap_or_default();
    let st = v.get("state").filter(|s| s.is_object());
    let status = st.and_then(|s| s.get("status")).and_then(Value::as_str).or_else(|| v.get("status").and_then(Value::as_str)).unwrap_or("").to_string();
    let mut info = CtInfo {
        id,
        status,
        image: {
            let d = ck("image.description");
            if d.is_empty() { format!("{} {}", ck("image.os"), ck("image.release")).trim().to_string() } else { d }
        },
        os: ck("image.os"),
        cpu: parse_cpu_limit(&ck("limits.cpu")),
        mem_mib: parse_incus_size(&ck("limits.memory")).map(|b| (b / (1024 * 1024)) as i64).unwrap_or(0),
        disk_gib: parse_incus_size(&root_size).map(|b| (b as f64 / 1024f64.powi(3)).round() as i64).unwrap_or(0),
        created_at: norm_time(v.get("created_at").and_then(Value::as_str).unwrap_or("")),
        config: selected_config(cfg),
        ..Default::default()
    };
    if let Some(st) = st {
        info.cpu_ns = st.get("cpu").and_then(|c| c.get("usage")).map(i_of).unwrap_or(0);
        info.mem_bytes = st.get("memory").and_then(|m| m.get("usage")).map(i_of).unwrap_or(0);
        info.disk_bytes = st.get("disk").and_then(|d| d.get("root")).and_then(|r| r.get("usage")).map(i_of).unwrap_or(0);
        info.procs = st.get("processes").map(i_of).unwrap_or(0);
        // `network` is null on a stopped container; sorted for stable output.
        if let Some(net) = st.get("network").and_then(Value::as_object) {
            let mut ifs: Vec<(&String, &Value)> = net.iter().collect();
            ifs.sort_by(|a, b| a.0.cmp(b.0));
            // Only the NICs Incus gave the container: a tenant's docker0,
            // tailscale0 or wg0 are inside it, and their addresses showed up
            // as the container's IPs and their traffic in its counters
            // (counted twice for docker: veth + bridge).
            let nics = nic_names(devices);
            for (name, nic) in ifs {
                if name == "lo" || nic.get("type").and_then(Value::as_str) == Some("loopback") {
                    continue;
                }
                if !nics.is_empty() && !nics.contains(name.as_str()) || nics.is_empty() && guest_made_iface(name) {
                    continue;
                }
                if let Some(c) = nic.get("counters") {
                    info.rx_bytes += c.get("bytes_received").map(i_of).unwrap_or(0);
                    info.tx_bytes += c.get("bytes_sent").map(i_of).unwrap_or(0);
                }
                for a in nic.get("addresses").and_then(Value::as_array).into_iter().flatten() {
                    let addr = a.get("address").and_then(Value::as_str).unwrap_or("");
                    if addr.is_empty() || a.get("scope").and_then(Value::as_str) == Some("link") {
                        continue;
                    }
                    match a.get("family").and_then(Value::as_str) {
                        Some("inet") => info.ipv4.push(addr.to_string()),
                        Some("inet6") => info.ipv6.push(addr.to_string()),
                        _ => {}
                    }
                }
            }
        }
    }
    Some(info)
}

/// `incus list --format json` → our containers (VMs, foreign names skipped).
pub fn parse_list(text: &str) -> Result<Vec<CtInfo>, String> {
    let t = text.trim();
    if t.is_empty() {
        return Ok(Vec::new());
    }
    let v: Value = serde_json::from_str(t).map_err(|e| format!("incus list: invalid JSON ({e})"))?;
    let arr = v.as_array().ok_or("incus list: expected a JSON array")?;
    Ok(arr.iter().filter_map(parse_instance).collect())
}

/// `incus snapshot list <id> --format json` → `[{name, createdAt, stateful}]`.
pub fn parse_snapshots(text: &str) -> Result<Vec<Value>, String> {
    let t = text.trim();
    if t.is_empty() {
        return Ok(Vec::new());
    }
    let v: Value = serde_json::from_str(t).map_err(|e| format!("incus snapshot list: invalid JSON ({e})"))?;
    let arr = v.as_array().ok_or("incus snapshot list: expected a JSON array")?;
    Ok(arr
        .iter()
        .filter_map(|s| {
            let n = s.get("name").and_then(Value::as_str)?;
            // Older servers answer `<instance>/<snapshot>`.
            let n = n.rsplit('/').next().unwrap_or(n);
            Some(json!({
                "name": n,
                "createdAt": norm_time(s.get("created_at").and_then(Value::as_str).unwrap_or("")),
                "stateful": s.get("stateful").and_then(Value::as_bool).unwrap_or(false),
            }))
        })
        .collect())
}

/// Contract JSON of a container (`owner`: Some(..) only for admins).
pub fn ct_json(c: &CtInfo, display: &str, owner: Option<Option<String>>, description: &str, expires_at: Option<&str>) -> Value {
    let os = os_of(c);
    let mut v = json!({
        "kind": "container",
        "name": display,
        "id": c.id,
        "state": map_state(&c.status),
        "image": c.image,
        "os": os,
        "cpu": c.cpu,
        "memMiB": c.mem_mib,
        "diskGiB": c.disk_gib,
        "usage": {
            "cpuNs": c.cpu_ns, "memBytes": c.mem_bytes, "diskBytes": c.disk_bytes,
            "rxBytes": c.rx_bytes, "txBytes": c.tx_bytes, "procs": c.procs,
        },
        "ipv4": c.ipv4,
        "ipv6": c.ipv6,
        "createdAt": if c.created_at.is_empty() { Value::Null } else { Value::String(c.created_at.clone()) },
        "description": description,
        "expiresAt": expires_at,
    });
    if let Some(o) = owner {
        v["owner"] = o.into();
    }
    v
}

/// OS family/label from the image metadata (containers are always Linux).
pub fn os_of(c: &CtInfo) -> OsInfo {
    let d = detect_os("", &format!("{} {}", c.os, c.image));
    if d.family == OsFamily::Other {
        OsInfo { family: OsFamily::Linux, label: if c.os.is_empty() { "Linux".into() } else { c.os.clone() } }
    } else {
        d
    }
}

// ---------------------------------------------------------------- creation

/// Validated creation request.
#[derive(Debug, Clone, PartialEq)]
pub struct LaunchSpec {
    pub id: String,
    pub image: &'static CtImage,
    pub cpu: i64,
    pub mem_mib: i64,
    pub disk_bytes: u64,
    /// cloud-init user-data (only for `/cloud` images with SSH keys).
    pub user_data: Option<String>,
}

/// `incus launch images:<image>[/cloud] <id> -c limits.cpu=N -c limits.memory=NMiB -d root,size=…`.
pub fn launch_args(s: &LaunchSpec) -> Vec<String> {
    let image = if s.user_data.is_some() { format!("images:{}/cloud", s.image.id) } else { format!("images:{}", s.image.id) };
    let mut a = vec![
        "launch".to_string(),
        image,
        s.id.clone(),
        "-c".into(),
        format!("limits.cpu={}", s.cpu),
        "-c".into(),
        format!("limits.memory={}MiB", s.mem_mib),
        "-d".into(),
        format!("root,size={}", incus_size(s.disk_bytes)),
        // Own UID/GID range per container (out of root's 1e9 subuids on the
        // node): a container escape lands as an unprivileged uid that owns
        // nothing in the other tenants' containers.
        "-c".into(),
        "security.idmap.isolated=true".into(),
    ];
    if let Some(ud) = &s.user_data {
        a.push("-c".into());
        a.push(format!("cloud-init.user-data={ud}"));
    }
    a
}

/// Installing the package does not start sshd everywhere: Alpine (OpenRC)
/// and Arch never enable it, Fedora/Rocky enable it without starting it.
/// Alpine's sshd (no PAM) also refuses an account whose shadow hash starts
/// with `!` (what `lock_passwd` writes) even for key logins: `*` keeps the
/// password unusable and lets keys in.
const SSHD_RUNCMD: &str = "runcmd:\n  - [sh, -c, \"if command -v rc-update >/dev/null; then sed -i 's/^root:![^:]*:/root:*:/' /etc/shadow; rc-update add sshd default; rc-service sshd start; else systemctl enable --now sshd 2>/dev/null || systemctl enable --now ssh; fi\"]\n";

/// `#cloud-config` authorizing `keys` for root and installing sshd.
pub fn ct_user_data(keys: &[String], ssh_pkg: &str) -> Result<String, String> {
    if keys.is_empty() || keys.len() > 10 {
        return Err("1 to 10 SSH keys".into());
    }
    let mut y = String::from("#cloud-config\ndisable_root: false\nssh_pwauth: false\nusers:\n  - name: root\n    lock_passwd: true\n    ssh_authorized_keys:\n");
    for k in keys {
        y.push_str("      - ");
        y.push_str(&yaml_scalar(k).map_err(|e| e.to_string())?);
        y.push('\n');
    }
    if !ssh_pkg.is_empty() {
        y.push_str(&format!("packages: [{}]\n", yaml_scalar(ssh_pkg).map_err(|e| e.to_string())?));
        y.push_str(SSHD_RUNCMD);
    }
    Ok(y)
}

/// Contract action → `incus` argv tail.
pub fn action_args<'a>(action: &str, id: &'a str) -> Option<Vec<&'a str>> {
    Some(match action {
        "start" => vec!["start", id],
        "stop" => vec!["stop", id],
        "restart" => vec!["restart", id],
        "freeze" => vec!["pause", id],
        "unfreeze" => vec!["resume", id],
        "kill" => vec!["stop", "--force", id],
        _ => return None,
    })
}

/// Page cache per container (`incus_memory_Cached_bytes`, cgroup `file`)
/// from the OpenMetrics text of `/1.0/metrics`, default project only.
pub fn parse_cached_metrics(text: &str) -> HashMap<String, i64> {
    let mut m = HashMap::new();
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("incus_memory_Cached_bytes{") else { continue };
        let Some((labels, value)) = rest.split_once('}') else { continue };
        let label = |k: &str| {
            labels.split(',').find_map(|kv| {
                let (lk, lv) = kv.split_once('=')?;
                (lk.trim() == k).then(|| lv.trim().trim_matches('"').to_string())
            })
        };
        if label("type").as_deref() != Some("container") || label("project").is_some_and(|p| p != "default") {
            continue;
        }
        let (Some(name), Ok(v)) = (label("name"), value.split_whitespace().next().unwrap_or("").parse::<f64>()) else { continue };
        if v.is_finite() && v >= 0.0 {
            m.insert(name, v as i64);
        }
    }
    m
}

/// RAM in use = `memory.usage` minus the page cache. Incus's
/// `state.memory.usage` is the cgroup's `memory.current`, which counts the
/// file cache too: any container that reads files climbs to its limit and
/// stays there (10 GiB / 10 GiB). Same figure as `free`'s "used" inside the
/// container (lxcfs MemAvailable = limit − usage + cache).
pub fn apply_cache(rows: &mut [CtInfo], cached: &HashMap<String, i64>) {
    for c in rows {
        if let Some(k) = cached.get(&c.id) {
            c.mem_bytes = (c.mem_bytes - k).max(0);
        }
    }
}

/// Fetch every container of `hv`.
pub async fn list(hv: &Hv) -> Result<Vec<CtInfo>, String> {
    let (r, m) = tokio::join!(incus(hv, &["list", "--format", "json"]), incus_t(hv, &["query", "/1.0/metrics"], Duration::from_secs(15)));
    if !r.ok() {
        return Err(if r.err.is_empty() { "incus list failed".into() } else { r.err });
    }
    let mut rows = parse_list(&r.out)?;
    // Best effort: without metrics (old Incus, error) the raw usage stays.
    if m.ok() {
        apply_cache(&mut rows, &parse_cached_metrics(&m.out));
    }
    Ok(rows)
}

/// One container of `hv` (Ok(None) = no such instance).
/// Free bytes of the storage pool new containers land in (the default
/// profile's root device): `/1.0/storage-pools/<pool>/resources`. None when
/// unknown (the launch is then not blocked on it).
pub async fn pool_free(hv: &Hv) -> Option<u64> {
    let p = incus(hv, &["profile", "device", "get", "default", "root", "pool"]).await;
    let name = p.out.trim();
    let pool = if p.ok() && !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) { name } else { "default" };
    let r = incus(hv, &["query", &format!("/1.0/storage-pools/{pool}/resources")]).await;
    if !r.ok() {
        return None;
    }
    parse_pool_free(&r.out)
}

/// `space.total - space.used` of a pool resources document.
pub fn parse_pool_free(out: &str) -> Option<u64> {
    let v: Value = serde_json::from_str(out).ok()?;
    let total = v["space"]["total"].as_u64().filter(|t| *t > 0)?;
    Some(total.saturating_sub(v["space"]["used"].as_u64().unwrap_or(0)))
}

/// Is an Incus operation still working on instance `id`? A launch whose
/// `ssh` was killed at LAUNCH_TIMEOUT keeps running in the daemon.
pub async fn op_pending(hv: &Hv, id: &str) -> bool {
    let r = incus(hv, &["operation", "list", "--format", "json"]).await;
    r.ok() && r.out.contains(&format!("/instances/{id}\""))
}

/// After a failed launch: delete the instance whenever it shows up, until it
/// is gone with no operation left on it. True = clean. The deletion right
/// after the failure ran before a timed-out launch had created anything,
/// and the instance appeared minutes later, running, with nobody's name on
/// it (audit 2026-12-25).
pub async fn reap_failed_launch(hv: &Hv, id: &str, rounds: u32) -> bool {
    for i in 0..rounds {
        if i > 0 {
            tokio::time::sleep(*REAP_EVERY).await;
        }
        let _ = incus(hv, &["delete", "--force", id]).await;
        if matches!(get(hv, id).await, Ok(None)) && !op_pending(hv, id).await {
            return true;
        }
    }
    false
}

/// Period of [`reap_failed_launch`] (`INCUS_REAP_MS`, e2e tests).
static REAP_EVERY: LazyLock<Duration> = LazyLock::new(|| {
    Duration::from_millis(std::env::var("INCUS_REAP_MS").ok().and_then(|v| v.parse().ok()).filter(|m| *m >= 50).unwrap_or(15_000))
});

pub async fn get(hv: &Hv, id: &str) -> Result<Option<CtInfo>, String> {
    Ok(list(hv).await?.into_iter().find(|c| c.id == id))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../tests/fixtures/incus-list.json");

    fn hv(remote: bool) -> Hv {
        Hv {
            id: "n1".into(),
            name: "n".into(),
            uri: if remote { "qemu+ssh://root@h/system".into() } else { String::new() },
            ssh: if remote { "root@h".into() } else { String::new() },
            pool: "default".into(),
            remote,
        }
    }

    #[test]
    fn page_cache_is_not_used_ram() {
        let text = "# HELP incus_memory_Cached_bytes The amount of cached memory.\n\
# TYPE incus_memory_Cached_bytes gauge\n\
incus_memory_Cached_bytes{name=\"web\",project=\"default\",type=\"container\"} 9.663676416e+09\n\
incus_memory_Cached_bytes{name=\"vm1\",project=\"default\",type=\"virtual-machine\"} 1000\n\
incus_memory_Cached_bytes{name=\"web\",project=\"other\",type=\"container\"} 5\n\
incus_memory_Cached_bytes{name=\"db\",project=\"default\",type=\"container\"} 104857600\n\
incus_memory_RSS_bytes{name=\"web\",project=\"default\",type=\"container\"} 1\n";
        let m = parse_cached_metrics(text);
        assert_eq!(m.len(), 2, "containers of the default project only: {m:?}");
        assert_eq!(m["web"], 9_663_676_416);
        // 10 GiB "used" of which 9 GiB is page cache → ~1 GiB really used.
        let mut rows = vec![
            CtInfo { id: "web".into(), mem_bytes: 10_737_418_240, ..Default::default() },
            CtInfo { id: "db".into(), mem_bytes: 50, ..Default::default() },
            CtInfo { id: "new".into(), mem_bytes: 7, ..Default::default() },
        ];
        apply_cache(&mut rows, &m);
        assert_eq!(rows[0].mem_bytes, 1_073_741_824);
        assert_eq!(rows[1].mem_bytes, 0, "samples taken at different instants never go negative");
        assert_eq!(rows[2].mem_bytes, 7, "no metric: raw usage kept");
        assert!(parse_cached_metrics("garbage\nincus_memory_Cached_bytes{name=\"x\"\n").is_empty());
    }

    #[test]
    fn fixture_parses() {
        let l = parse_list(FIXTURE).unwrap();
        assert_eq!(l.len(), 2, "the VM and the foreign container are skipped");
        let web = &l[0];
        assert_eq!(web.id, "ct-1a2b3c4d5e6f");
        assert_eq!(map_state(&web.status), "running");
        assert_eq!(web.image, "Debian trixie amd64 (20261116_05:24)");
        assert_eq!((web.cpu, web.mem_mib, web.disk_gib), (2, 2048, 10));
        assert_eq!(web.cpu_ns, 123456789);
        assert_eq!(web.mem_bytes, 104857600);
        assert_eq!(web.disk_bytes, 734003200);
        assert_eq!((web.rx_bytes, web.tx_bytes), (1024, 2048), "lo is not counted");
        assert_eq!(web.procs, 23);
        assert_eq!(web.ipv4, vec!["10.42.0.17"]);
        assert_eq!(web.ipv6, vec!["fd42:1::17"], "link-local skipped");
        assert_eq!(web.created_at, "2026-11-17T08:00:00Z");
        assert_eq!(web.config.get("limits.cpu"), Some(&json!("2")));
        assert!(!web.config.keys().any(|k| k.starts_with("volatile.") || k.starts_with("cloud-init.")));
        let off = &l[1];
        assert_eq!(map_state(&off.status), "stopped");
        assert_eq!((off.cpu, off.mem_mib, off.disk_gib), (0, 0, 0), "unlimited / pool default");
        assert!(off.ipv4.is_empty());
        assert_eq!(os_of(off).label, "Alpine");
        let j = ct_json(web, "web-ct", Some(None), "", None);
        assert_eq!(j["kind"], "container");
        assert_eq!(j["name"], "web-ct");
        assert_eq!(j["os"]["family"], "linux");
        assert_eq!(j["os"]["label"], "Debian");
        assert_eq!(j["memMiB"], 2048);
        assert_eq!(j["usage"]["procs"], 23);
        assert!(j["owner"].is_null() && j.get("owner").is_some());
        assert!(ct_json(web, "web-ct", None, "", None).get("owner").is_none(), "owner only for admins");
    }

    #[test]
    fn only_incus_nics_count() {
        let net = r#"{"eth0":{"type":"broadcast","counters":{"bytes_received":100,"bytes_sent":10},"addresses":[{"family":"inet","address":"10.42.0.5","scope":"global"}]},
            "docker0":{"type":"broadcast","counters":{"bytes_received":5000,"bytes_sent":5000},"addresses":[{"family":"inet","address":"172.17.0.1","scope":"global"}]},
            "tailscale0":{"type":"point-to-point","counters":{"bytes_received":7000,"bytes_sent":7000},"addresses":[{"family":"inet","address":"100.64.0.9","scope":"global"}]},
            "lo":{"type":"loopback","counters":{"bytes_received":1,"bytes_sent":1},"addresses":[]}}"#;
        let mk = |devices: &str| format!(r#"{{"name":"ct-aaaaaaaaaaaa","type":"container","status":"Running","expanded_config":{{}},"expanded_devices":{devices},"state":{{"status":"Running","network":{net}}}}}"#);
        let with = parse_instance(&serde_json::from_str(&mk(r#"{"root":{"type":"disk","path":"/"},"eth0":{"type":"nic","network":"incusbr0"}}"#)).unwrap()).unwrap();
        assert_eq!((with.ipv4.clone(), with.rx_bytes, with.tx_bytes), (vec!["10.42.0.5".to_string()], 100, 10));
        // NIC devices unknown (inherited, not expanded): guest-made interfaces skipped by name.
        let without = parse_instance(&serde_json::from_str(&mk(r#"{"root":{"type":"disk","path":"/"}}"#)).unwrap()).unwrap();
        assert_eq!((without.ipv4, without.rx_bytes), (vec!["10.42.0.5".to_string()], 100));
    }

    #[test]
    fn list_errors() {
        assert_eq!(parse_list("").unwrap(), vec![]);
        assert_eq!(parse_list("[]").unwrap(), vec![]);
        assert!(parse_list("{").is_err());
        assert!(parse_list("{}").is_err());
        // Null state / maps (fresh instance) never panic.
        let l = parse_list(r#"[{"name":"ct-000000000000","status":"Stopped","type":"container","config":null,"state":{"status":"Stopped","network":null,"disk":null}}]"#).unwrap();
        assert_eq!(l[0].status, "Stopped");
    }

    #[test]
    fn states() {
        assert_eq!(map_state("Running"), "running");
        assert_eq!(map_state("Frozen"), "frozen");
        assert_eq!(map_state("Error"), "error");
        assert_eq!(map_state("Starting"), "unknown");
        assert_eq!(map_state(""), "unknown");
    }

    #[test]
    fn sizes() {
        assert_eq!(parse_incus_size("2GiB"), Some(2 * 1024 * 1024 * 1024));
        assert_eq!(parse_incus_size("512MiB"), Some(512 * 1024 * 1024));
        assert_eq!(parse_incus_size("1GB"), Some(1_000_000_000));
        assert_eq!(parse_incus_size("1073741824"), Some(1073741824));
        assert_eq!(parse_incus_size("50%"), None);
        assert_eq!(parse_incus_size(""), None);
        assert_eq!(incus_size(10 * 1024 * 1024 * 1024), "10GiB");
        assert_eq!(incus_size(512 * 1024 * 1024), "512MiB");
        assert_eq!(incus_size(1536 * 1024 * 1024 + 1), "1537MiB");
        assert_eq!(parse_cpu_limit("4"), 4);
        assert_eq!(parse_cpu_limit("0-3"), 4);
        assert_eq!(parse_cpu_limit("0,2,4-5"), 4);
        assert_eq!(parse_cpu_limit(""), 0);
        assert_eq!(parse_cpu_limit("x"), 0);
        assert_eq!(norm_time("2026-11-17T08:00:00.123456789Z"), "2026-11-17T08:00:00Z");
        assert_eq!(norm_time("2026-11-17T08:00:00.5+01:00"), "2026-11-17T08:00:00+01:00");
        assert_eq!(norm_time("0001-01-01T00:00:00Z"), "");
    }

    #[test]
    fn names() {
        assert!(is_ct_id("ct-1a2b3c4d5e6f"));
        assert!(!is_ct_id("ct-1A2B3C4D5E6F"));
        assert!(!is_ct_id("ct-1a2b3c4d5e6"));
        assert!(!is_ct_id("vm-1a2b3c4d5e6f"));
        let id = new_ct_id();
        assert!(is_ct_id(&id), "{id}");
        assert!(valid_ct_name("web-ct.1_a"));
        assert!(!valid_ct_name(&"a".repeat(64)));
        assert!(!valid_ct_name("a b"));
        assert!(!valid_ct_name(".."));
        assert!(valid_snapshot_name("before-upgrade"));
        assert!(!valid_snapshot_name("-force"));
        assert!(!valid_snapshot_name("a/b"));
        assert!(!valid_snapshot_name(""));
        assert!(catalog_image("debian/13").is_some());
        assert!(catalog_image("debian/13/cloud").is_none());
        assert!(catalog_image("../x").is_none());
        assert_eq!(catalog_json().as_array().unwrap().len(), 8);
    }

    #[test]
    fn argv_local_and_remote() {
        assert_eq!(incus_cmd(&hv(false), &["list", "--format", "json"]), vec!["incus", "list", "--format", "json"]);
        let r = incus_cmd(&hv(true), &["config", "set", "ct-1", "user.x=it's"]);
        assert_eq!(r[0], "ssh");
        let dd = r.iter().position(|a| a == "--").unwrap();
        assert_eq!(r[dd - 1], "root@h");
        assert_eq!(&r[dd + 1..], ["'incus'", "'config'", "'set'", "'ct-1'", "'user.x=it'\\''s'"]);
        assert!(r.contains(&"BatchMode=yes".to_string()));
    }

    #[test]
    fn pool_free_space() {
        // Real h2 answer (btrfs loop file, 200 GiB).
        assert_eq!(parse_pool_free(r#"{"inodes":{"total":0,"used":0},"space":{"total":214748364800,"used":530882560}}"#), Some(214217482240));
        assert_eq!(parse_pool_free(r#"{"space":{"total":0}}"#), None);
        assert_eq!(parse_pool_free("garbage"), None);
    }

    #[test]
    fn launch_argv() {
        let img = catalog_image("debian/13").unwrap();
        let s = LaunchSpec { id: "ct-aaaaaaaaaaaa".into(), image: img, cpu: 2, mem_mib: 2048, disk_bytes: 10 * 1024 * 1024 * 1024, user_data: None };
        assert_eq!(
            launch_args(&s),
            vec!["launch", "images:debian/13", "ct-aaaaaaaaaaaa", "-c", "limits.cpu=2", "-c", "limits.memory=2048MiB", "-d", "root,size=10GiB", "-c", "security.idmap.isolated=true"]
        );
        let ud = ct_user_data(&["ssh-ed25519 AAAA k@h".into()], img.ssh_pkg).unwrap();
        let s2 = LaunchSpec { user_data: Some(ud.clone()), ..s };
        let a = launch_args(&s2);
        assert_eq!(a[1], "images:debian/13/cloud");
        assert_eq!(a.last().unwrap(), &format!("cloud-init.user-data={ud}"), "user-data is ONE argument");
        assert!(ud.starts_with("#cloud-config\n"));
        assert!(ud.contains("      - \"ssh-ed25519 AAAA k@h\"\n"));
        assert!(ud.contains("packages: [\"openssh-server\"]"));
        assert!(ud.contains("runcmd:\n  - [sh, -c, \"if command -v rc-update"), "sshd enabled and started on every init system");
        assert!(!ct_user_data(&["ssh-ed25519 AAAA k@h".into()], "").unwrap().contains("runcmd"), "no sshd to start without the package");
        assert!(ct_user_data(&[], "x").is_err());
        assert!(ct_user_data(&["a\u{1}b".into()], "x").is_err());
    }

    #[test]
    fn actions() {
        assert_eq!(action_args("freeze", "ct-1"), Some(vec!["pause", "ct-1"]));
        assert_eq!(action_args("unfreeze", "ct-1"), Some(vec!["resume", "ct-1"]));
        assert_eq!(action_args("kill", "ct-1"), Some(vec!["stop", "--force", "ct-1"]));
        assert_eq!(action_args("restart", "ct-1"), Some(vec!["restart", "ct-1"]));
        assert_eq!(action_args("destroy", "ct-1"), None);
    }

    #[test]
    fn shell_argv() {
        let l = shell_cmd(&hv(false), "ct-aaaaaaaaaaaa");
        assert_eq!(l[..8], ["incus", "exec", "ct-aaaaaaaaaaaa", "-t", "--env", "TERM=xterm-256color", "--", "sh"]);
        assert_eq!(l[9], SHELL_INNER);
        // bash keeps its stderr: that is where its prompt and the echo go.
        assert!(!SHELL_INNER.contains("2>/dev/null || exec"), "{SHELL_INNER}");
        assert!(!l.iter().any(|a| a == "script"), "no script(1): the server owns the PTY");
        let r = shell_cmd(&hv(true), "ct-aaaaaaaaaaaa");
        assert_eq!(r[0], "ssh");
        assert_eq!(r[1], "-t", "remote: ssh allocates a terminal and forwards window changes");
        let at = r.iter().position(|a| a == "'incus'").expect("remote incus");
        assert_eq!(r[at..at + 4], ["'incus'", "'exec'", "'ct-aaaaaaaaaaaa'", "'-t'"], "each remote argument quoted on its own");
    }

    #[test]
    fn snapshots() {
        let s = parse_snapshots(r#"[{"name":"snap0","created_at":"2026-11-17T09:00:00.1Z","stateful":false},{"name":"ct-1/old","created_at":"2026-11-16T09:00:00Z","stateful":true}]"#).unwrap();
        assert_eq!(s[0], json!({"name":"snap0","createdAt":"2026-11-17T09:00:00Z","stateful":false}));
        assert_eq!(s[1]["name"], "old");
        assert_eq!(s[1]["stateful"], true);
        assert_eq!(parse_snapshots("null").map(|v| v.len()).unwrap_or(99), 99, "null is an error");
        assert!(parse_snapshots("").unwrap().is_empty());
    }

    #[test]
    fn cache_policy() {
        assert!(cache_fresh(true, Duration::from_secs(10_000)));
        assert!(cache_fresh(false, Duration::from_secs(10)));
        assert!(!cache_fresh(false, Duration::from_secs(301)));
    }
}
