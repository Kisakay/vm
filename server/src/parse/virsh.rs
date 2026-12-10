//! Parsers for virsh / qemu-img / coreutils output and libvirt XML.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

use super::{ParseError, err, is_rule, js_len, table_rows};

// ---------------------------------------------------------------- domstats

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct NetStat {
    pub name: String,
    pub dev: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_pkts: u64,
    pub tx_pkts: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BlockStat {
    pub name: String,
    pub dev: String,
    pub path: String,
    pub rd_bytes: u64,
    pub wr_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DomStats {
    pub cpu_time_ns: u64,
    pub vcpus: u64,
    /// RAM allocated to the VM (`balloon.current`), NOT what it uses.
    pub mem_current_kib: u64,
    pub mem_max_kib: u64,
    /// RAM in use (see [`mem_used`]).
    #[serde(default)]
    pub mem_used_kib: u64,
    /// `mem_used_kib` comes from the guest's balloon driver (else: host-side
    /// estimate).
    #[serde(default)]
    pub mem_from_guest: bool,
    pub net: Vec<NetStat>,
    pub block: Vec<BlockStat>,
}

/// TS `num()`: lenient number, 0 when absent/invalid.
fn num(v: Option<&str>) -> u64 {
    let Some(v) = v else { return 0 };
    let v = v.trim();
    if let Ok(n) = v.parse::<u64>() {
        return n;
    }
    match v.parse::<f64>() {
        Ok(f) if f.is_finite() && f > 0.0 => f.round() as u64,
        _ => 0,
    }
}

/// Insertion-ordered map with last-write-wins values (JS object semantics).
#[derive(Default)]
struct OrderedKv {
    keys: Vec<String>,
    vals: HashMap<String, String>,
}
impl OrderedKv {
    fn insert(&mut self, k: &str, v: &str) {
        if self.vals.insert(k.to_string(), v.to_string()).is_none() {
            self.keys.push(k.to_string());
        }
    }
    fn get(&self, k: &str) -> Option<&str> {
        self.vals.get(k).map(String::as_str)
    }
    fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.keys.iter().map(|k| (k.as_str(), self.vals[k].as_str()))
    }
}

/// Parse `virsh domstats --cpu-total --balloon --vcpu --interface --block`.
pub fn parse_domstats(out: &str) -> DomStats {
    let mut kv = OrderedKv::default();
    // values may contain spaces (`block.0.path=/images/My VM.qcow2`).
    let line_re = re!(r"^\s*([A-Za-z0-9_.-]+)=(\S.*?)\s*$");
    for line in out.split('\n') {
        if let Some(c) = line_re.captures(line) {
            kv.insert(&c[1], &c[2]);
        }
    }
    let net_re = re!(r"^(net\.\d+)\.(rx\.bytes|tx\.bytes|rx\.pkts|tx\.pkts|name)$");
    let blk_re = re!(r"^(block\.\d+)\.(rd\.bytes|wr\.bytes|name|path)$");
    let mut nets: Vec<NetStat> = Vec::new();
    let mut blocks: Vec<BlockStat> = Vec::new();
    for (k, v) in kv.iter() {
        if let Some(c) = net_re.captures(k) {
            let id = &c[1];
            let i = match nets.iter().position(|n| n.name == id) {
                Some(i) => i,
                None => {
                    nets.push(NetStat { name: id.to_string(), ..Default::default() });
                    nets.len() - 1
                }
            };
            let n = &mut nets[i];
            match &c[2] {
                "rx.bytes" => n.rx_bytes = num(Some(v)),
                "tx.bytes" => n.tx_bytes = num(Some(v)),
                "rx.pkts" => n.rx_pkts = num(Some(v)),
                "tx.pkts" => n.tx_pkts = num(Some(v)),
                _ => {
                    if !v.is_empty() && n.dev.is_empty() {
                        n.dev = v.to_string();
                    }
                }
            }
            continue;
        }
        if let Some(c) = blk_re.captures(k) {
            let id = &c[1];
            let i = match blocks.iter().position(|b| b.name == id) {
                Some(i) => i,
                None => {
                    blocks.push(BlockStat { name: id.to_string(), ..Default::default() });
                    blocks.len() - 1
                }
            };
            let b = &mut blocks[i];
            match &c[2] {
                "rd.bytes" => b.rd_bytes = num(Some(v)),
                "wr.bytes" => b.wr_bytes = num(Some(v)),
                "name" => {
                    if b.dev.is_empty() {
                        b.dev = v.to_string();
                    }
                }
                _ => b.path = v.to_string(),
            }
        }
    }
    for n in &mut nets {
        if n.dev.is_empty() {
            n.dev = n.name.clone();
        }
    }
    for b in &mut blocks {
        if b.dev.is_empty() {
            b.dev = b.name.clone();
        }
    }
    let vcpus = match num(kv.get("vcpu.current")) {
        0 => match num(kv.get("vcpu.maximum")) {
            0 => 1,
            n => n,
        },
        n => n,
    };
    let mem_current_kib = num(kv.get("balloon.current"));
    let (mem_used_kib, mem_from_guest) = mem_used(&kv, mem_current_kib);
    DomStats {
        cpu_time_ns: num(kv.get("cpu.time")),
        vcpus,
        mem_current_kib,
        mem_max_kib: num(kv.get("balloon.maximum")),
        mem_used_kib,
        mem_from_guest,
        net: nets,
        block: blocks,
    }
}

/// RAM really in use, in KiB, and whether the guest reported it.
///
/// `balloon.current` is the RAM *given* to the VM, not what it uses: a
/// 10 GiB VM always read 10/10. The guest's virtio-balloon driver reports
/// its own view once a stats period is set (`<stats period='10'/>`):
/// - `available - usable` = MemTotal − MemAvailable, i.e. what `free`
///   calls used (page cache and reclaimable memory excluded);
/// - `available - unused` (older guests without `usable`) = MemTotal −
///   MemFree, page cache included.
///
/// Without guest stats (period unset, no balloon driver, Windows without
/// the driver), the host-side footprint of the QEMU process (`balloon.rss`,
/// shrunk by free page reporting) capped at the allocation, then the
/// allocation as last resort.
fn mem_used(kv: &OrderedKv, current: u64) -> (u64, bool) {
    let has = |k: &str| kv.get(k).is_some_and(|v| v.trim().parse::<u64>().is_ok());
    let avail = num(kv.get("balloon.available"));
    if avail > 0 {
        for free_key in ["balloon.usable", "balloon.unused"] {
            if has(free_key) {
                return (avail.saturating_sub(num(kv.get(free_key))), true);
            }
        }
    }
    match num(kv.get("balloon.rss")) {
        0 => (current, false),
        rss if current > 0 => (rss.min(current), false),
        rss => (rss, false),
    }
}

/// Parse `virsh dommemstat` / `virsh nodememstats` (`key value` or `key: value`).
pub fn parse_dommemstat(out: &str) -> BTreeMap<String, u64> {
    let re = re!(r"^\s*([a-z_]+)\s*:?\s*(\d+)");
    let mut m = BTreeMap::new();
    for line in out.split('\n') {
        if let Some(c) = re.captures(line) {
            m.insert(c[1].to_string(), c[2].parse::<u64>().unwrap_or(u64::MAX));
        }
    }
    m
}

// ---------------------------------------------------------------- sizes / pools

/// `sizeToBytes(n, unit)`: SI (KB, MB…) and binary (KiB, K, M…) units, unknown unit = bytes.
pub fn size_to_bytes(n: f64, unit: &str) -> u64 {
    let mult: f64 = match unit.to_ascii_uppercase().as_str() {
        "B" => 1.0,
        "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        "KIB" | "K" => 1024.0,
        "MIB" | "M" => 1024f64.powi(2),
        "GIB" | "G" => 1024f64.powi(3),
        "TIB" | "T" => 1024f64.powi(4),
        _ => 1.0,
    };
    let v = (n * mult).round();
    if v.is_finite() && v > 0.0 { v as u64 } else { 0 }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PoolUsage {
    pub capacity: u64,
    pub allocation: u64,
    pub available: u64,
}

/// Parse `virsh pool-info` (`Capacity: 456.23 GiB` …).
pub fn parse_pool_info(out: &str) -> Option<PoolUsage> {
    // A decimal comma (`456,23 GiB`, LC_NUMERIC=fr_FR) is accepted too.
    let re = re!(r"^\s*([A-Za-z]+)\s*:\s*([\d.,]+)\s*([A-Za-z]+)?\s*$");
    let mut kv: HashMap<String, u64> = HashMap::new();
    for line in out.split('\n') {
        if let Some(c) = re.captures(line) {
            let n: f64 = c[2].replace(',', ".").parse().unwrap_or(f64::NAN);
            let unit = c.get(3).map_or("B", |m| m.as_str());
            kv.insert(c[1].to_lowercase(), size_to_bytes(n, unit));
        }
    }
    let capacity = *kv.get("capacity")?;
    Some(PoolUsage {
        capacity,
        allocation: kv.get("allocation").copied().unwrap_or(0),
        available: kv.get("available").copied().unwrap_or(0),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QemuImgInfo {
    pub virtual_bytes: u64,
    pub disk_bytes: u64,
}

/// Parse `qemu-img info` (`virtual size: 40 GiB (42949672960 bytes)` + `disk size: 2.1 GiB`).
pub fn parse_qemu_img_info(out: &str) -> Option<QemuImgInfo> {
    let vm = re!(r"virtual size:\s*[\d.]+\s*[A-Za-z]+\s*\((\d+)\s*bytes\)").captures(out)?;
    let disk_bytes = re!(r"disk size:\s*([\d.]+)\s*([A-Za-z]+)")
        .captures(out)
        .map_or(0, |d| size_to_bytes(d[1].parse().unwrap_or(f64::NAN), &d[2]));
    Some(QemuImgInfo { virtual_bytes: vm[1].parse().unwrap_or(0), disk_bytes })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PoolEntry {
    pub name: String,
    pub state: String,
    pub autostart: String,
}

/// Parse `virsh pool-list --all`.
pub fn parse_pool_list(out: &str) -> Vec<PoolEntry> {
    let (lines, has_rule) = table_rows(out);
    let mut rows = Vec::new();
    for line in lines {
        let t = line.trim();
        if t.is_empty() || is_rule(t) {
            continue;
        }
        let f: Vec<&str> = t.split_whitespace().collect();
        // legacy header heuristic only without a rule, and only on the exact word.
        if !has_rule && f[0].eq_ignore_ascii_case("name") {
            continue;
        }
        if f.len() < 2 || !re!(r"^[A-Za-z0-9._-]+$").is_match(f[0]) {
            continue;
        }
        rows.push(PoolEntry {
            name: f[0].to_string(),
            state: f[1].to_string(),
            autostart: f.get(2).unwrap_or(&"").to_string(),
        });
    }
    rows
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IfaceCounters {
    pub name: String,
    pub rx: u64,
    pub tx: u64,
}

/// Parse `/proc/net/dev` (rx_bytes = field 1, tx_bytes = field 9 after `:`).
pub fn parse_proc_net_dev(out: &str) -> Vec<IfaceCounters> {
    let mut rows = Vec::new();
    for line in out.split('\n') {
        let Some(ci) = line.find(':') else { continue };
        let name = line[..ci].trim();
        let f: Vec<&str> = line[ci + 1..].split_whitespace().collect();
        if !re!(r"^[a-zA-Z0-9_.-]+$").is_match(name) || f.len() < 9 {
            continue;
        }
        let (Ok(rx), Ok(tx)) = (f[0].parse::<u64>(), f[8].parse::<u64>()) else { continue };
        rows.push(IfaceCounters { name: name.to_string(), rx, tx });
    }
    rows
}

// ---------------------------------------------------------------- OS detection

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OsFamily {
    Windows,
    Linux,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OsInfo {
    pub family: OsFamily,
    pub label: String,
}

/// OS detection from `virsh dumpxml` (+ domain name as fallback).
///
/// the TS matched substrings against the *whole* XML, so the
/// mandatory `<type arch='x86_64'>` made every unknown guest "Arch", and
/// `darwin-…` contained `win-` (Windows). Here the haystack is restricted to
/// the meaningful signals (libosinfo id, `<description>`, disk source paths,
/// domain name) and short tokens (`arch`, `win…`) must start a word.
pub fn detect_os(xml: &str, name: &str) -> OsInfo {
    let meta = re!(r#"libosinfo:os[^>]*\bid=["']([^"']+)["']"#)
        .captures(xml)
        .map(|c| c[1].to_lowercase())
        .unwrap_or_default();
    let desc = re!(r"(?s)<description>(.*?)</description>")
        .captures(xml)
        .map(|c| c[1].to_lowercase())
        .unwrap_or_default();
    let sources: Vec<String> = re!(r#"<source\b[^>]*?\b(?:file|dev|volume)=['"]([^'"]+)['"]"#)
        .captures_iter(xml)
        .map(|c| c[1].to_lowercase())
        .collect();
    let hay = format!("{meta} {desc} {} {}", sources.join(" "), name.to_lowercase());

    if re!(r"microsoft|windows|(?:^|[^a-z])win(?:1[01]|2k|-)").is_match(&hay) {
        let v = re!(r"windows\s?(?:11|10|8\.1|8|7|xp|server\s?\d*)")
            .find(&hay)
            .map_or("Windows", |m| m.as_str());
        let v = re!(r"\s+").replace_all(v, " ").trim().to_string();
        let mut chars = v.chars();
        let label = match chars.next() {
            Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
            None => String::new(),
        };
        return OsInfo { family: OsFamily::Windows, label };
    }
    let distros: [(&regex::Regex, &str); 11] = [
        (re!("ubuntu"), "Ubuntu"),
        (re!("debian"), "Debian"),
        (re!("fedora"), "Fedora"),
        (re!("rhel|red hat|centos|rocky|alma"), "RHEL"),
        (re!(r"(?:^|[^a-z])arch(?:linux)?(?:[^a-z]|$)"), "Arch"),
        (re!("nixos"), "NixOS"),
        (re!("opensuse|sles"), "openSUSE"),
        (re!("gentoo"), "Gentoo"),
        (re!("alpine"), "Alpine"),
        (re!("freebsd"), "FreeBSD"),
        (re!("macos|darwin"), "macOS"),
    ];
    for (re, label) in distros {
        if re.is_match(&hay) {
            return OsInfo { family: OsFamily::Linux, label: label.to_string() };
        }
    }
    if hay.contains("linux") {
        return OsInfo { family: OsFamily::Linux, label: "Linux".into() };
    }
    OsInfo { family: OsFamily::Other, label: "Other".into() }
}

// ---------------------------------------------------------------- graphics XML

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Graphics {
    #[serde(rename = "type")]
    pub kind: String,
    pub port: i64,
    pub listen: String,
    pub passwd: bool,
}

pub(crate) struct Attr<'a> {
    pub(crate) name: &'a str,
    pub(crate) value: &'a str,
    /// Byte span in the tag, *including* the leading whitespace.
    span: (usize, usize),
}

/// Byte ranges of every `<tag …>` element start, scanning quoted attribute
/// values properly (a raw `>` inside a value does not end the tag).
pub(crate) fn find_tags(xml: &str, tag: &str) -> Vec<(usize, usize)> {
    let b = xml.as_bytes();
    let open = format!("<{tag}");
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(rel) = xml[from..].find(&open) {
        let start = from + rel;
        let after = start + open.len();
        from = after;
        match b.get(after) {
            Some(c) if c.is_ascii_whitespace() || *c == b'/' || *c == b'>' => {}
            _ => continue,
        }
        let mut quote: Option<u8> = None;
        let mut end = None;
        for (i, &c) in b.iter().enumerate().skip(after) {
            match quote {
                Some(q) if c == q => quote = None,
                Some(_) => {}
                None if c == b'\'' || c == b'"' => quote = Some(c),
                None if c == b'>' => {
                    end = Some(i + 1);
                    break;
                }
                None => {}
            }
        }
        let Some(end) = end else { break };
        out.push((start, end));
        from = end;
    }
    out
}

/// Attributes of a start tag (`<name a='1' b="2"/>`).
/// Value of attribute `name` in a start tag.
pub(crate) fn attr_of<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    tag_attrs(tag).into_iter().find(|a| a.name == name).map(|a| a.value)
}

pub(crate) fn tag_attrs(tag: &str) -> Vec<Attr<'_>> {
    let b = tag.as_bytes();
    let mut i = 1;
    while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'>' && b[i] != b'/' {
        i += 1;
    }
    let mut out = Vec::new();
    loop {
        let ws = i;
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= b.len() || b[i] == b'>' || b[i] == b'/' || i == ws {
            break;
        }
        let ns = i;
        while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'=' && b[i] != b'>' && b[i] != b'/' {
            i += 1;
        }
        let name = &tag[ns..i];
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= b.len() || b[i] != b'=' {
            out.push(Attr { name, value: "", span: (ws, i) });
            continue;
        }
        i += 1;
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < b.len() && (b[i] == b'\'' || b[i] == b'"') {
            let q = b[i];
            let vs = i + 1;
            let mut j = vs;
            while j < b.len() && b[j] != q {
                j += 1;
            }
            let value = &tag[vs..j.min(b.len())];
            i = (j + 1).min(b.len());
            out.push(Attr { name, value, span: (ws, i) });
        } else {
            let vs = i;
            while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'>' {
                i += 1;
            }
            out.push(Attr { name, value: &tag[vs..i], span: (ws, i) });
        }
    }
    out
}

/// `<graphics type='vnc' port='5901' autoport='yes' listen='0.0.0.0'/>` (first element).
///
/// attributes are matched by exact name; the TS regex `port='…'` also
/// matched inside `autoport='yes'` when `autoport` came first.
pub fn parse_graphics(xml: &str) -> Option<Graphics> {
    let (s, e) = *find_tags(xml, "graphics").first()?;
    let attrs = tag_attrs(&xml[s..e]);
    let attr = |n: &str| attrs.iter().find(|a| a.name == n).map_or("", |a| a.value);
    let kind = match attr("type") {
        "" => "?".to_string(),
        t => t.to_string(),
    };
    let port = attr("port").trim().parse::<i64>().unwrap_or(0);
    Some(Graphics { kind, port, listen: attr("listen").to_string(), passwd: !attr("passwd").is_empty() })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StrippedXml {
    pub xml: String,
    pub stripped: bool,
}

/// Remove `passwd='…'` from every `<graphics>` element (passwordless import).
///
/// the TS tag regex `<graphics\b([^>]*?)>` stopped at a raw `>` inside an
/// attribute value, so `passwd='a>b'` was left in place.
pub fn strip_graphics_passwd(xml: &str) -> StrippedXml {
    let mut out = String::with_capacity(xml.len());
    let mut last = 0;
    let mut stripped = false;
    for (s, e) in find_tags(xml, "graphics") {
        let tag = &xml[s..e];
        let attrs = tag_attrs(tag);
        if !attrs.iter().any(|a| a.name == "passwd") {
            continue;
        }
        stripped = true;
        out.push_str(&xml[last..s]);
        let mut pos = 0;
        for a in attrs.iter().filter(|a| a.name == "passwd") {
            out.push_str(&tag[pos..a.span.0]);
            pos = a.span.1;
        }
        out.push_str(&tag[pos..]);
        last = e;
    }
    out.push_str(&xml[last..]);
    StrippedXml { xml: out, stripped }
}

// ---------------------------------------------------------------- disks / ISOs

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiskDev {
    #[serde(rename = "type")]
    pub kind: String,
    pub device: String,
    pub target: String,
    pub source: String,
}

/// Parse `virsh domblklist --details`.
pub fn parse_domblklist(out: &str) -> Vec<DiskDev> {
    let (lines, has_rule) = table_rows(out);
    let re = re!(r"^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S.*?)\s*$");
    lines
        .into_iter()
        .filter_map(|l| re.captures(l))
        .filter(|c| !is_rule(&c[1]) && (has_rule || !c[1].eq_ignore_ascii_case("type")))
        .map(|c| DiskDev { kind: c[1].into(), device: c[2].into(), target: c[3].into(), source: c[4].into() })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IsoFile {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IsoDistro {
    pub slug: String,
    pub label: String,
    pub version: String,
}

/// Guess the distro from an ISO filename (gallery).
///
/// versions no longer swallow the `.` before the extension
/// (`ubuntu-24.04.iso` → `24.04`, not `24.04.`). Fedora/Debian/NixOS
/// edition words (`Fedora-Workstation-Live-x86_64-41`) are skipped. 
/// Windows Server ISOs are no longer labelled "Windows 7" from a hex hash.
/// Short tokens (`arch-`, `win`, `alma`) must start a word.
pub fn detect_iso_distro(filename: &str) -> Option<IsoDistro> {
    let low = filename.to_lowercase();
    // CPU architecture tokens carry digits that are never versions.
    let vlow = re!(r"x86[-_]64|aarch64|amd64|arm64|i[3-6]86|ppc64le|s390x").replace_all(&low, "");
    type Rule = (&'static regex::Regex, &'static str, &'static str, &'static regex::Regex);
    let rules: [Rule; 10] = [
        (re!("debian"), "debian", "Debian", re!(r"debian[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+(?:\.\d+)*)")),
        (re!("ubuntu"), "ubuntu", "Ubuntu", re!(r"ubuntu[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+(?:\.\d+)*)")),
        (re!("rocky"), "rockylinux", "Rocky Linux", re!(r"rocky[-_ ]?(?:linux[-_ ]?)?(\d+(?:\.\d+)*)")),
        (re!(r"(?:^|[^a-z])alma"), "almalinux", "AlmaLinux", re!(r"alma(?:linux)?[-_ ]?(\d+(?:\.\d+)*)")),
        (re!("fedora"), "fedora", "Fedora", re!(r"fedora[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+)")),
        (re!(r"archlinux|(?:^|[^a-z])arch[-_]"), "archlinux", "Arch Linux", re!(r"(\d{4}\.\d{2}(?:\.\d+)?)")),
        (re!("centos"), "centos", "CentOS", re!(r"centos(?:-stream)?[-_ ]?(\d+)")),
        (re!("nixos"), "nixos", "NixOS", re!(r"nixos[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+(?:\.\d+)*)")),
        (
            re!(r"(?:^|[^a-z])win(?:dows)?[-_ ]?(?:server[-_ ]?)?(?:2025|2022|2019|2016|11|10|8\.1|8|7|xp)"),
            "windows",
            "Windows",
            re!(r"(?:^|[^a-z])win(?:dows)?[-_ ]?(?:server[-_ ]?)?(2025|2022|2019|2016|11|10|8\.1|8|7|xp)"),
        ),
        (
            re!(r"windows|(?:^|[^a-z])win(?:10|11|7|8)"),
            "windows",
            "Windows",
            re!(r"(?:^|[^0-9a-z.])(11|10|8\.1|8|7)(?:[^0-9]|$)"),
        ),
    ];
    for (re, slug, label, vre) in rules {
        if re.is_match(&low) {
            let v = vre
                .captures(&vlow)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().replace(['-', '_'], "."))
                .unwrap_or_default();
            let label = if v.is_empty() { label.to_string() } else { format!("{label} {v}") };
            return Some(IsoDistro { slug: slug.into(), label, version: v });
        }
    }
    None
}

/// cloud-init seed images (`<uuid>-seed.iso`): internal, never shown in the ISO library.
pub fn is_seed_iso(path: &str) -> bool {
    path.rsplit('/').next().unwrap_or(path).to_lowercase().ends_with("-seed.iso")
}

/// Parse `ls -l --block-size=1` (regular `.iso` files; names with spaces OK;
/// day/month order varies by locale).
///
/// the mode may carry an SELinux/ACL marker (`-rw-r--r--.` on
/// RHEL/Rocky/Fedora hosts, `+` with ACLs); the TS regex rejected those lines.
pub fn parse_ls_l(out: &str, dir: &str) -> Vec<IsoFile> {
    let re = re!(r"^([bcdlsp-])[rwxsStT-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+[\d:]+\s+(.+)$");
    out.split('\n')
        .filter_map(|l| re.captures(l))
        .filter(|c| &c[1] == "-" && c[3].to_lowercase().ends_with(".iso"))
        .map(|c| IsoFile { path: format!("{dir}/{}", &c[3]), size: c[2].parse().unwrap_or(0) })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub name: String,
    pub created: String,
    pub state: String,
}

/// Parse `virsh snapshot-list` (Name / Creation Time / State).
pub fn parse_snapshot_list(out: &str) -> Vec<Snapshot> {
    let (lines, has_rule) = table_rows(out);
    let re = re!(r"^\s*(\S+)\s+(.+?)\s+(\S+)\s*$");
    lines
        .into_iter()
        .filter_map(|l| re.captures(l))
        .filter(|c| !is_rule(&c[1]) && (has_rule || !c[1].eq_ignore_ascii_case("name")))
        .map(|c| Snapshot { name: c[1].into(), created: c[2].into(), state: c[3].into() })
        .collect()
}

/// Safe ISO filename (basename, `.iso`, no shell characters).
pub fn sanitize_iso_name(input: &str) -> Result<String, ParseError> {
    let name = input.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if !name.to_lowercase().ends_with(".iso") {
        return err("file must have .iso extension");
    }
    let len = js_len(name);
    if len > 128 || len <= 4 {
        return err("invalid filename");
    }
    if name.starts_with('-') || name.starts_with('.') {
        return err("invalid filename");
    }
    if !re!(r"^[A-Za-z0-9._+() @-]+$").is_match(name) {
        return err("invalid name (a-z, 0-9, spaces, . _ + ( ) @ -)");
    }
    Ok(name.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VirtNet {
    pub name: String,
    pub state: String,
    pub autostart: bool,
    pub persistent: bool,
}

/// Parse `virsh net-list --all` (Name / State / Autostart / Persistent).
pub fn parse_net_list(out: &str) -> Vec<VirtNet> {
    let (lines, has_rule) = table_rows(out);
    let re = re!(r"^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*$");
    let yes = |s: &str| re!(r"(?i)^(y|yes|true|1)$").is_match(s);
    lines
        .into_iter()
        .filter_map(|l| re.captures(l))
        .filter(|c| !is_rule(&c[1]) && (has_rule || !c[1].eq_ignore_ascii_case("name")))
        .map(|c| VirtNet { name: c[1].into(), state: c[2].into(), autostart: yes(&c[3]), persistent: yes(&c[4]) })
        .collect()
}

/// Domain name from libvirt XML (`<name>…</name>`).
pub fn extract_xml_name(xml: &str) -> Option<String> {
    re!(r"<name>\s*([^<>\s]+)\s*</name>").captures(xml).map(|c| c[1].to_string())
}

/// Directory of a dir/fs pool from `virsh pool-dumpxml`.
pub fn parse_hv_pool_path(xml: &str) -> Option<String> {
    re!(r"<target>\s*<path>([^<]+)</path>").captures(xml).map(|c| c[1].trim().to_string())
}

/// Extract the hash of `filename` from a `SHA256SUMS`-style `<hash>  <file>` list.
pub fn parse_sums_line(sums_text: &str, filename: &str) -> Option<String> {
    let re = re!(r"^([0-9a-fA-F]{64,128})\s+\*?(.+)$");
    sums_text.split('\n').find_map(|line| {
        let c = re.captures(line)?;
        (c[2].trim().rsplit('/').next() == Some(filename)).then(|| c[1].to_lowercase())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOMSTATS: &str = "Domain: 'win10'
  state.state=1
  state.reason=1
  cpu.time=123456789000
  cpu.user=100000000
  cpu.system=20000000
  balloon.current=4194304
  balloon.maximum=4194304
  balloon.swap_in=0
  vcpu.current=2
  vcpu.maximum=2
  net.count=1
  net.0.name=vnet3
  net.0.rx.bytes=104857600
  net.0.rx.pkts=80000
  net.0.tx.bytes=52428800
  net.0.tx.pkts=60000
  block.count=1
  block.0.name=vda
  block.0.rd.bytes=1073741824
  block.0.wr.bytes=2147483648
";

    const WIN_XML: &str = r#"<domain><name>win10</name><os><type arch='x86_64'>hvm</type></os>
<metadata><libosinfo:libosinfo xmlns:libosinfo="x"><libosinfo:os id="http://microsoft.com/win/10"/></libosinfo:libosinfo></metadata>
<devices><graphics type='vnc' port='5901' autoport='yes' listen='0.0.0.0'/></devices></domain>"#;

    #[test]
    fn domstats_full() {
        let st = parse_domstats(DOMSTATS);
        assert_eq!(st.cpu_time_ns, 123456789000);
        assert_eq!(st.vcpus, 2);
        assert_eq!(st.mem_current_kib, 4194304);
        assert_eq!(st.mem_max_kib, 4194304);
        assert_eq!(
            st.net,
            vec![NetStat { name: "net.0".into(), dev: "vnet3".into(), rx_bytes: 104857600, tx_bytes: 52428800, rx_pkts: 80000, tx_pkts: 60000 }]
        );
        assert_eq!(
            st.block,
            vec![BlockStat { name: "block.0".into(), dev: "vda".into(), path: "".into(), rd_bytes: 1073741824, wr_bytes: 2147483648 }]
        );
        // No guest stats nor rss: the allocation, flagged as not from the guest.
        assert_eq!((st.mem_used_kib, st.mem_from_guest), (4194304, false));
    }

    #[test]
    fn domstats_memory_in_use() {
        let mem = |extra: &str| {
            let s = parse_domstats(&format!("Domain: 'a'\n  balloon.current=10485760\n  balloon.maximum=10485760\n{extra}"));
            (s.mem_used_kib, s.mem_from_guest)
        };
        // Guest view: 10 GiB VM, MemTotal 10 GiB, MemAvailable 8 GiB → 2 GiB used
        // (never the 10/10 of balloon.current).
        assert_eq!(mem("  balloon.available=10200000\n  balloon.usable=8100000\n  balloon.unused=500000\n  balloon.rss=10485760\n"), (2100000, true));
        // Older guest without `usable`: MemTotal − MemFree.
        assert_eq!(mem("  balloon.available=10200000\n  balloon.unused=9000000\n"), (1200000, true));
        // usable = 0 is a real reading (guest full), not "absent".
        assert_eq!(mem("  balloon.available=10200000\n  balloon.usable=0\n"), (10200000, true));
        // No guest stats: host RSS capped at the allocation.
        assert_eq!(mem("  balloon.rss=3000000\n"), (3000000, false));
        assert_eq!(mem("  balloon.rss=10600000\n"), (10485760, false));
        // usable without available (driver half-up): not trusted.
        assert_eq!(mem("  balloon.usable=8100000\n  balloon.rss=3000000\n"), (3000000, false));
    }

    #[test]
    fn domstats_partial_and_empty() {
        let p = parse_domstats("Domain: 'x'\n  cpu.time=5\n");
        assert_eq!(p, DomStats { cpu_time_ns: 5, vcpus: 1, ..Default::default() });
        assert_eq!(parse_domstats(""), DomStats { vcpus: 1, ..Default::default() });
    }

    #[test]
    fn domstats_json_shape_is_camel_case() {
        let j = serde_json::to_value(parse_domstats(DOMSTATS)).unwrap();
        assert_eq!(j["cpuTimeNs"], 123456789000u64);
        assert_eq!(j["memCurrentKib"], 4194304);
        assert_eq!(j["net"][0]["rxBytes"], 104857600);
        assert_eq!(j["block"][0]["wrBytes"], 2147483648u64);
    }

    #[test]
    fn domstats_path_with_spaces_p1() {
        let st = parse_domstats("  block.0.name=vda\n  block.0.path=/var/lib/libvirt/images/My VM.qcow2\n");
        assert_eq!(st.block[0].path, "/var/lib/libvirt/images/My VM.qcow2");
    }

    #[test]
    fn domstats_vcpu_fallback_and_missing_dev() {
        let st = parse_domstats("vcpu.maximum=4\nnet.1.rx.bytes=7\nblock.2.wr.bytes=x\n");
        assert_eq!(st.vcpus, 4);
        assert_eq!(st.net[0].dev, "net.1");
        assert_eq!(st.net[0].rx_bytes, 7);
        assert_eq!(st.block[0].dev, "block.2");
        assert_eq!(st.block[0].wr_bytes, 0);
    }

    #[test]
    fn domstats_keeps_device_order() {
        let st = parse_domstats("net.0.name=a\nnet.10.name=c\nnet.2.name=b\n");
        let names: Vec<_> = st.net.iter().map(|n| n.dev.as_str()).collect();
        assert_eq!(names, ["a", "c", "b"]);
    }

    #[test]
    fn dommemstat_both_formats() {
        let m = parse_dommemstat("actual 4194304\nrss 3012345\nswap_in 0\n");
        assert_eq!(m.get("actual"), Some(&4194304));
        assert_eq!(m.get("rss"), Some(&3012345));
        assert_eq!(m.get("swap_in"), Some(&0));
        assert_eq!(m.len(), 3);
        let n = parse_dommemstat("total  :  15229132 KiB\nfree   :   8234567 KiB\n");
        assert_eq!(n.get("total"), Some(&15229132));
        assert_eq!(n.get("free"), Some(&8234567));
        assert!(parse_dommemstat("garbage line\n").is_empty());
    }

    #[test]
    fn size_units() {
        assert_eq!(size_to_bytes(1.0, "KiB"), 1024);
        assert_eq!(size_to_bytes(1.0, "kb"), 1000);
        assert_eq!(size_to_bytes(2.0, "G"), 2 * 1024 * 1024 * 1024);
        assert_eq!(size_to_bytes(5.0, "parsecs"), 5);
        assert_eq!(size_to_bytes(f64::NAN, "B"), 0);
    }

    #[test]
    fn pool_info() {
        let p = parse_pool_info(
            "Name:           default\nState:          running\nCapacity:       500 GiB\nAllocation:     100 GiB\nAvailable:      400 GiB\n",
        );
        assert_eq!(p, Some(PoolUsage { capacity: 536870912000, allocation: 107374182400, available: 429496729600 }));
        assert_eq!(parse_pool_info(""), None);
        let c = parse_pool_info("Capacity: 1,50 KiB\n").unwrap();
        assert_eq!(c.capacity, 1536);
        assert_eq!(c.allocation, 0);
    }

    #[test]
    fn qemu_img_info() {
        let q = parse_qemu_img_info(
            "image: /v/d.qcow2\nfile format: qcow2\nvirtual size: 40 GiB (42949672960 bytes)\ndisk size: 2.10 GiB\ncluster_size: 65536\n",
        );
        assert_eq!(q, Some(QemuImgInfo { virtual_bytes: 42949672960, disk_bytes: (2.1f64 * 1024f64.powi(3)).round() as u64 }));
        assert_eq!(
            parse_qemu_img_info("virtual size: 512 MiB (536870912 bytes)\ndisk size: 193 KiB\n"),
            Some(QemuImgInfo { virtual_bytes: 536870912, disk_bytes: 193 * 1024 })
        );
        assert_eq!(parse_qemu_img_info("garbage"), None);
        assert_eq!(parse_qemu_img_info("virtual size: 1 GiB (1073741824 bytes)\ndisk size: unavailable\n").unwrap().disk_bytes, 0);
    }

    #[test]
    fn pool_list() {
        let p = parse_pool_list(
            " Name                 State      Autostart\n-------------------------------------------\n default              active     yes\n images               inactive   no\n",
        );
        assert_eq!(
            p,
            vec![
                PoolEntry { name: "default".into(), state: "active".into(), autostart: "yes".into() },
                PoolEntry { name: "images".into(), state: "inactive".into(), autostart: "no".into() },
            ]
        );
        assert_eq!(parse_pool_list(""), vec![]);
    }

    #[test]
    fn pool_list_name_prefixed_pool_p9() {
        let p = parse_pool_list(" Name   State   Autostart\n------------------\n name-images  active  yes\n");
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].name, "name-images");
        // without a rule line: still only the exact header word is skipped
        let q = parse_pool_list("Name State Autostart\nname.bak active no\n");
        assert_eq!(q.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["name.bak"]);
    }

    #[test]
    fn localized_headers_are_not_rows_p10() {
        let p = parse_pool_list(" Name     State    Autostart\n-------------------------------\n default  active   yes\n");
        assert_eq!(p.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["default"]);
        let s = parse_snapshot_list(
            " Name    Creation Time               State\n-----------------------------------\n snap1   2026-10-09 12:00:00 +0200   shutoff\n",
        );
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].name, "snap1");
    }

    #[test]
    fn proc_net_dev() {
        let netdev = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n  eth0: 104857600    80000    0    0    0     0          0         0  52428800    60000    0    0    0     0       0          0\n    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0\n";
        assert_eq!(
            parse_proc_net_dev(netdev),
            vec![
                IfaceCounters { name: "eth0".into(), rx: 104857600, tx: 52428800 },
                IfaceCounters { name: "lo".into(), rx: 1000, tx: 1000 },
            ]
        );
        // no space after the colon, short rows ignored
        assert_eq!(parse_proc_net_dev("eth1:5 0 0 0 0 0 0 0 6 0\nbad: 1 2\n"), vec![IfaceCounters { name: "eth1".into(), rx: 5, tx: 6 }]);
    }

    #[test]
    fn proc_net_dev_counters_above_2_pow_53() {
        let r = parse_proc_net_dev("eth0: 18446744073709551615 0 0 0 0 0 0 0 9007199254740993 0\n");
        assert_eq!(r[0].rx, u64::MAX);
        assert_eq!(r[0].tx, 9007199254740993);
    }

    #[test]
    fn os_detection_ported() {
        assert_eq!(detect_os(WIN_XML, "win10").family, OsFamily::Windows);
        assert_eq!(detect_os("<domain><name>srv</name></domain>", "debian12").family, OsFamily::Linux);
        assert_eq!(
            detect_os("<domain><name>x</name><description>Ubuntu 24.04 LTS</description></domain>", "x"),
            OsInfo { family: OsFamily::Linux, label: "Ubuntu".into() }
        );
        assert_eq!(detect_os("<domain/>", "???"), OsInfo { family: OsFamily::Other, label: "Other".into() });
    }

    #[test]
    fn os_arch_attribute_is_not_arch_linux_p2() {
        let xml = "<domain><name>x</name><os><type arch='x86_64' machine='pc-q35'>hvm</type></os></domain>";
        assert_eq!(detect_os(xml, "nixos-box").label, "NixOS");
        assert_eq!(detect_os(xml, "alpine-1").label, "Alpine");
        assert_eq!(detect_os(xml, "mystery").family, OsFamily::Other);
        assert_eq!(detect_os(xml, "arch-vm").label, "Arch");
        assert_eq!(detect_os(xml, "research").family, OsFamily::Other);
    }

    #[test]
    fn os_darwin_is_not_windows_p3() {
        let o = detect_os("<domain/>", "darwin-test");
        assert_eq!(o, OsInfo { family: OsFamily::Linux, label: "macOS".into() });
        assert_eq!(detect_os("<domain/>", "erwin-lab").family, OsFamily::Other);
        assert_eq!(detect_os("<domain/>", "vm_win10").family, OsFamily::Windows);
        assert_eq!(detect_os("<domain/>", "win-srv").family, OsFamily::Windows);
    }

    #[test]
    fn os_from_disk_source_and_windows_label() {
        let xml = "<domain><devices><disk><source file='/img/fedora-41.qcow2'/></disk></devices></domain>";
        assert_eq!(detect_os(xml, "vm1").label, "Fedora");
        let w = detect_os("<domain><description>Windows Server 2022 box</description></domain>", "x");
        assert_eq!(w, OsInfo { family: OsFamily::Windows, label: "Windows server 2022".into() });
        assert_eq!(detect_os("<domain/>", "windows11").label, "Windows11");
        assert_eq!(detect_os("<domain/>", "my linux").label, "Linux");
    }

    #[test]
    fn os_json_family_lowercase() {
        let j = serde_json::to_value(detect_os(WIN_XML, "win10")).unwrap();
        assert_eq!(j["family"], "windows");
    }

    #[test]
    fn graphics_ported() {
        assert_eq!(parse_graphics(WIN_XML), Some(Graphics { kind: "vnc".into(), port: 5901, listen: "0.0.0.0".into(), passwd: false }));
        assert_eq!(parse_graphics("<domain/>"), None);
        assert!(!parse_graphics("<graphics type='vnc' port='5901' listen='0.0.0.0'/>").unwrap().passwd);
        assert!(parse_graphics(r#"<graphics type="vnc" port="5901" passwd="secret"/>"#).unwrap().passwd);
        assert!(parse_graphics("<graphics type='spice' port='5900' passwd='x'/>").unwrap().passwd);
        let j = serde_json::to_value(parse_graphics(WIN_XML).unwrap()).unwrap();
        assert_eq!(j["type"], "vnc");
    }

    #[test]
    fn graphics_autoport_before_port_p4() {
        let g = parse_graphics("<graphics type='vnc' autoport='no' port='5907' listen='127.0.0.1'/>").unwrap();
        assert_eq!(g.port, 5907);
        let h = parse_graphics("<graphics autoport='yes' type='vnc'/>").unwrap();
        assert_eq!(h.port, 0);
        assert_eq!(h.kind, "vnc");
    }

    #[test]
    fn graphics_defaults_and_non_graphics_prefix() {
        assert_eq!(parse_graphics("<graphicsx type='a'/><graphics>"), Some(Graphics { kind: "?".into(), port: 0, listen: "".into(), passwd: false }));
        assert_eq!(parse_graphics("<graphics type='vnc' port='-1'/>").unwrap().port, -1);
        assert!(!parse_graphics("<graphics type='vnc' passwd=''/>").unwrap().passwd);
    }

    #[test]
    fn strip_passwd_ported() {
        let s = strip_graphics_passwd("<domain><graphics type='vnc' port='5901' passwd='s3cret' listen='0.0.0.0'/></domain>");
        assert!(s.stripped);
        assert_eq!(s.xml, "<domain><graphics type='vnc' port='5901' listen='0.0.0.0'/></domain>");
        assert!(!strip_graphics_passwd("<graphics type='vnc' port='5901'/>").stripped);
    }

    #[test]
    fn strip_passwd_with_gt_in_value_p5() {
        let s = strip_graphics_passwd("<graphics type='vnc' passwd='a>b' port='5901'>\n<listen/></graphics>");
        assert!(s.stripped);
        assert!(!s.xml.contains("passwd"));
        assert_eq!(s.xml, "<graphics type='vnc' port='5901'>\n<listen/></graphics>");
    }

    #[test]
    fn strip_passwd_all_graphics_and_keeps_other_attrs() {
        let s = strip_graphics_passwd(r#"<graphics type="spice" passwd="x" passwdValidTo="2030"/><graphics type='vnc' passwd='y'/>"#);
        assert_eq!(s.xml, r#"<graphics type="spice" passwdValidTo="2030"/><graphics type='vnc'/>"#);
    }

    #[test]
    fn domblklist() {
        let d = parse_domblklist(
            "Type Device Target Source\n------------------------------------------------\nfile disk vda /var/lib/libvirt/images/win10.qcow2\nfile cdrom sda -\n",
        );
        assert_eq!(
            d,
            vec![
                DiskDev { kind: "file".into(), device: "disk".into(), target: "vda".into(), source: "/var/lib/libvirt/images/win10.qcow2".into() },
                DiskDev { kind: "file".into(), device: "cdrom".into(), target: "sda".into(), source: "-".into() },
            ]
        );
        assert_eq!(parse_domblklist(""), vec![]);
        assert_eq!(parse_domblklist("file disk vdb /img/My Disk.qcow2  \n")[0].source, "/img/My Disk.qcow2");
    }

    #[test]
    fn iso_distro_ported() {
        let d = |f: &str| detect_iso_distro(f);
        let mk = |s: &str, l: &str, v: &str| Some(IsoDistro { slug: s.into(), label: l.into(), version: v.into() });
        assert_eq!(d("debian-12.10.0-amd64-netinst.iso"), mk("debian", "Debian 12.10.0", "12.10.0"));
        assert_eq!(d("ubuntu-24.04.2-live-server-amd64.iso"), mk("ubuntu", "Ubuntu 24.04.2", "24.04.2"));
        assert_eq!(d("Rocky-9.5-x86_64-minimal.iso"), mk("rockylinux", "Rocky Linux 9.5", "9.5"));
        assert_eq!(d("Win11_French_x64.iso"), mk("windows", "Windows 11", "11"));
        assert_eq!(d("archlinux-2025.10.01-x86_64.iso"), mk("archlinux", "Arch Linux 2025.10.01", "2025.10.01"));
        assert_eq!(d("random-tool.iso"), None);
    }

    #[test]
    fn iso_version_no_trailing_dot_p6() {
        assert_eq!(detect_iso_distro("ubuntu-24.04.iso").unwrap().version, "24.04");
        assert_eq!(detect_iso_distro("debian-13.iso").unwrap().label, "Debian 13");
        assert_eq!(detect_iso_distro("Rocky-9.5.iso").unwrap().version, "9.5");
    }

    #[test]
    fn iso_edition_words_skipped_p7() {
        assert_eq!(detect_iso_distro("Fedora-Workstation-Live-x86_64-41-1.4.iso").unwrap().label, "Fedora 41");
        assert_eq!(detect_iso_distro("Fedora-Server-dvd-x86_64-41-1.4.iso").unwrap().version, "41");
        assert_eq!(detect_iso_distro("debian-live-12.7.0-amd64-kde.iso").unwrap().version, "12.7.0");
        assert_eq!(detect_iso_distro("nixos-minimal-24.11.712-x86_64-linux.iso").unwrap().version, "24.11.712");
        assert_eq!(detect_iso_distro("debian-testing-amd64-netinst.iso").unwrap().version, "");
    }

    #[test]
    fn iso_windows_server_not_windows7_p8() {
        let w = detect_iso_distro("en-us_windows_server_2022_x64_dvd_620d7eac.iso").unwrap();
        assert_eq!(w.version, "2022");
        let w10 = detect_iso_distro("Win10_22H2_French_x64v1.iso").unwrap();
        assert_eq!(w10.version, "10");
        let generic = detect_iso_distro("windows_dvd_620d7eac.iso").unwrap();
        assert_eq!(generic.label, "Windows");
    }

    #[test]
    fn iso_substring_false_positives() {
        assert_eq!(detect_iso_distro("research-tool.iso"), None);
        assert_eq!(detect_iso_distro("palma-maps.iso"), None);
        assert_eq!(detect_iso_distro("darwin10.iso"), None);
        assert_eq!(detect_iso_distro("arch-2024.01.01.iso").unwrap().slug, "archlinux");
        assert_eq!(detect_iso_distro("AlmaLinux-9.4-x86_64-dvd.iso").unwrap().label, "AlmaLinux 9.4");
        assert_eq!(detect_iso_distro("CentOS-Stream-9-latest-x86_64-dvd1.iso").unwrap().version, "9");
    }

    #[test]
    fn seed_iso() {
        assert!(is_seed_iso("/var/lib/libvirt/isos/1bf5a77c-cf26-44f8-812c-8767c046d81e-seed.iso"));
        assert!(!is_seed_iso("/iso/debian-13.7.0-amd64-netinst.iso"));
        assert!(!is_seed_iso("/iso/SEED.ISO"));
        assert!(is_seed_iso("X-SEED.ISO"));
    }

    #[test]
    fn ls_l_ported() {
        let ls = "total 8\n-rw-r--r-- 1 root root 4831838208 oct.  9 2025 win10.iso\n-rw-r--r-- 1 root root  2341234 oct.  9 12:00 debian netinst.iso\ndrwxr-xr-x 2 root root 4096 oct. 9 12:00 subdir\n-rw-r--r-- 1 root root 123 oct. 9 12:00 notes.txt\n-rw-r--r-- 1 root root 999999999 9 oct.  13:43 fr-locale.iso\n";
        assert_eq!(
            parse_ls_l(ls, "/iso"),
            vec![
                IsoFile { path: "/iso/win10.iso".into(), size: 4831838208 },
                IsoFile { path: "/iso/debian netinst.iso".into(), size: 2341234 },
                IsoFile { path: "/iso/fr-locale.iso".into(), size: 999999999 },
            ]
        );
    }

    #[test]
    fn ls_l_selinux_and_acl_markers_p11() {
        let ls = "-rw-r--r--. 1 qemu qemu 1048576 Oct  9 12:00 rocky.iso\n-rw-rw-r--+ 1 root kvm 2048 Oct  9 2025 acl.iso\nlrwxrwxrwx. 1 root root 9 Oct 9 12:00 l.iso -> rocky.iso\n";
        assert_eq!(
            parse_ls_l(ls, "/iso"),
            vec![IsoFile { path: "/iso/rocky.iso".into(), size: 1048576 }, IsoFile { path: "/iso/acl.iso".into(), size: 2048 }]
        );
    }

    #[test]
    fn snapshot_list_ported() {
        let snaps = " Name                 Creation Time             State\n------------------------------------------------------------\n snap1                2026-10-09 12:00:00 +0200 shutoff\n snap2                2026-10-10 08:30:11 +0200 running\n";
        assert_eq!(
            parse_snapshot_list(snaps),
            vec![
                Snapshot { name: "snap1".into(), created: "2026-10-09 12:00:00 +0200".into(), state: "shutoff".into() },
                Snapshot { name: "snap2".into(), created: "2026-10-10 08:30:11 +0200".into(), state: "running".into() },
            ]
        );
        assert_eq!(parse_snapshot_list(" Name Creation Time State\n------------------------------------------------------------\n"), vec![]);
    }

    #[test]
    fn snapshot_named_name_is_kept() {
        let s = parse_snapshot_list(" Name  Creation Time  State\n------\n name  2026-10-09 12:00:00 +0200  shutoff\n");
        assert_eq!(s[0].name, "name");
    }

    #[test]
    fn sanitize_iso_ported() {
        assert_eq!(sanitize_iso_name("win10.iso").unwrap(), "win10.iso");
        assert_eq!(sanitize_iso_name("debian netinst (1).ISO").unwrap(), "debian netinst (1).ISO");
        assert_eq!(sanitize_iso_name("../evil.iso").unwrap(), "evil.iso");
        assert_eq!(sanitize_iso_name("C:\\x\\win.iso").unwrap(), "win.iso");
        let long = "a".repeat(130) + ".iso";
        for bad in ["x.img", "a'b.iso", ".iso", "-x.iso", long.as_str(), "semi;colon.iso", "a$(x).iso", "dir/"] {
            assert!(sanitize_iso_name(bad).is_err(), "{bad}");
        }
        assert_eq!(sanitize_iso_name("x.img").unwrap_err().0, "file must have .iso extension");
    }

    #[test]
    fn net_list() {
        let n = parse_net_list(
            " Name      State    Autostart   Persistent\n------------------------------------------------\n default   active   yes         yes\n iso-net   inactive no          yes\n",
        );
        assert_eq!(
            n,
            vec![
                VirtNet { name: "default".into(), state: "active".into(), autostart: true, persistent: true },
                VirtNet { name: "iso-net".into(), state: "inactive".into(), autostart: false, persistent: true },
            ]
        );
        assert!(parse_net_list("x active TRUE 1\n")[0].persistent);
    }

    #[test]
    fn xml_name_pool_path_sums() {
        assert_eq!(extract_xml_name("<domain type='kvm'><name>win10</name><os/></domain>").as_deref(), Some("win10"));
        assert_eq!(extract_xml_name("<domain/>"), None);
        assert_eq!(
            parse_hv_pool_path("<pool><target><path>/var/lib/libvirt/images</path></target></pool>").as_deref(),
            Some("/var/lib/libvirt/images")
        );
        assert_eq!(parse_hv_pool_path("<pool><name>x</name></pool>"), None);
        assert_eq!(parse_sums_line("abcd1234  debian-13-genericcloud-amd64.qcow2\n", "other.iso"), None);
        assert_eq!(
            parse_sums_line(
                "ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890  ./debian-13-genericcloud-amd64.qcow2\n",
                "debian-13-genericcloud-amd64.qcow2"
            )
            .as_deref(),
            Some("abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890")
        );
    }

    #[test]
    fn sums_binary_marker_and_crlf() {
        let h = "a".repeat(64);
        let t = format!("{}  other.img\r\n{h} *noble-server-cloudimg-amd64.img\r\n", "b".repeat(64));
        assert_eq!(parse_sums_line(&t, "noble-server-cloudimg-amd64.img"), Some(h));
    }

#[cfg(test)]
mod osinfo_quote_tests {
    use super::*;
    #[test]
    fn libosinfo_id_single_or_double_quotes() {
        for q in ['"', '\''] {
            let xml = format!("<domain><metadata><libosinfo:os id={q}http://debian.org/debian/12{q}/></metadata></domain>");
            assert_eq!(detect_os(&xml, "vm1").label, "Debian", "quote {q}");
        }
    }
}

}
