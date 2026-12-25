//! Node management: validation, DB ↔ live registry, SSH client config
//! (port of `src/hv-mgmt.ts`).

use crate::config::cfg;
use crate::db::{Db, udb};
use crate::exec::{hv_host_of, hv_key_file, ssh_dir};
use crate::hv;
use crate::types::Hv;

/// Validated node input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HvInput {
    pub name: String,
    pub uri: String,
    pub ssh: String,
    pub pool: String,
}

/// libvirt URI query parameters an admin may set. Everything else is
/// refused: `command=`/`netcat=`/`socket=` make libvirt exec an
/// arbitrary program, `known_hosts_verify=ignore`/`keyfile=` override the
/// host-key pinning and the per-node key that KisaVM adds itself.
const URI_PARAMS: [&str; 3] = ["no_tty", "mode", "proxy"];
const URI_SCHEMES: [&str; 6] = ["qemu", "qemu+ssh", "qemu+tcp", "qemu+tls", "qemu+libssh", "qemu+libssh2"];

fn is_dns_label_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_'
}

/// Host name / IPv4 / IPv6 (bare or bracketed) that can never be read as a
/// command-line option: first char alphanumeric (or `[` / hex for v6).
pub fn is_safe_host(h: &str) -> bool {
    if h.is_empty() || h.len() > 253 {
        return false;
    }
    if let Some(inner) = h.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
        return inner.parse::<std::net::Ipv6Addr>().is_ok();
    }
    if h.contains(':') {
        return h.parse::<std::net::Ipv6Addr>().is_ok();
    }
    h.as_bytes()[0].is_ascii_alphanumeric() && h.bytes().all(is_dns_label_char)
}

/// SSH / URI user name (`root`, `kisa-vm`, `svc.libvirt`…), never `-…`.
pub fn is_safe_user(u: &str) -> bool {
    !u.is_empty()
        && u.len() <= 64
        && (u.as_bytes()[0].is_ascii_alphanumeric() || u.as_bytes()[0] == b'_')
        && u.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
}

/// `user@host` for direct SSH.
pub fn is_safe_ssh_target(s: &str) -> bool {
    match s.split_once('@') {
        Some((u, h)) => is_safe_user(u) && is_safe_host(h),
        None => false,
    }
}

/// Strict libvirt URI grammar: `scheme://[user@]host[:port]/system|session[?p=v&…]`
/// (`qemu:///system` for the local daemon).
pub fn check_libvirt_uri(uri: &str) -> Result<(), &'static str> {
    const BAD: &str = "invalid libvirt URI (qemu:///… or qemu+ssh://…)";
    let (scheme, rest) = uri.split_once("://").ok_or(BAD)?;
    if !URI_SCHEMES.contains(&scheme) {
        return Err(BAD);
    }
    let (main, query) = match rest.split_once('?') {
        Some((m, q)) => (m, Some(q)),
        None => (rest, None),
    };
    let slash = main.find('/').ok_or(BAD)?;
    let (authority, path) = main.split_at(slash);
    if path != "/system" && path != "/session" {
        return Err(BAD);
    }
    if authority.is_empty() {
        // Local daemon only.
        if scheme != "qemu" {
            return Err(BAD);
        }
    } else {
        let hostport = match authority.rsplit_once('@') {
            Some((user, hp)) => {
                if !is_safe_user(user) {
                    return Err(BAD);
                }
                hp
            }
            None => authority,
        };
        let host = if hostport.starts_with('[') {
            let end = hostport.find(']').ok_or(BAD)?;
            let port = &hostport[end + 1..];
            if !port.is_empty() && !port.strip_prefix(':').is_some_and(|p| !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit())) {
                return Err(BAD);
            }
            &hostport[..=end]
        } else {
            let (h, port) = hostport.split_once(':').unwrap_or((hostport, ""));
            if hostport.contains(':') && (port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit())) {
                return Err(BAD);
            }
            h
        };
        if !is_safe_host(host) {
            return Err(BAD);
        }
    }
    if let Some(q) = query {
        for kv in q.split('&') {
            let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
            if !URI_PARAMS.contains(&k) || !v.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err("libvirt URI parameter not allowed (only no_tty, mode, proxy)");
            }
        }
    }
    Ok(())
}

fn str_field(b: &serde_json::Value, k: &str) -> String {
    crate::ctx::jstr(b, k)
}

/// Validate a node definition (same messages as the TS `validateHvInput`).
pub fn validate_hv_input(b: &serde_json::Value) -> Result<HvInput, String> {
    let name = str_field(b, "name").trim().to_string();
    if !crate::config::valid_name(&name) || name.len() > 32 {
        return Err("invalid node name (a-z, 0-9, _ - ., max 32)".into());
    }
    let uri = str_field(b, "uri").trim().to_string();
    if !uri.is_empty() {
        check_libvirt_uri(&uri).map_err(String::from)?;
    }
    let ssh = str_field(b, "ssh").trim().to_string();
    if !ssh.is_empty() && !is_safe_ssh_target(&ssh) {
        return Err("invalid ssh (expected user@host)".into());
    }
    if uri.contains("+ssh") && ssh.is_empty() {
        return Err("ssh required with a qemu+ssh:// URI".into());
    }
    let pool = str_field(b, "pool").trim().to_string();
    let pool = if pool.is_empty() { "default".to_string() } else { pool };
    if !crate::config::valid_name(&pool) || !pool.as_bytes()[0].is_ascii_alphanumeric() {
        return Err("invalid pool (a-z, 0-9, _ - .)".into());
    }
    Ok(HvInput { name, uri, ssh, pool })
}

/// Active node? (1 by default: env without DB, unknown node).
pub fn hv_active(h: &Hv) -> i64 {
    udb().and_then(|d| d.get_hypervisor(&h.id).ok().flatten()).map(|r| r.active).unwrap_or(1)
}

pub fn row_to_hv(r: &crate::db::HypervisorRow) -> Hv {
    Hv {
        id: r.id.clone(),
        name: r.name.clone(),
        uri: r.uri.clone(),
        ssh: r.ssh.clone(),
        pool: if r.pool.is_empty() { "default".into() } else { r.pool.clone() },
        remote: !r.uri.is_empty(),
    }
}

/// Active nodes from the DB (empty → env/Nix fallback). An inactive or
/// emptied row must never become live (2026-10-10 incident).
pub fn load_hvs_from_db(d: &Db) -> Vec<Hv> {
    d.list_hypervisors().map(|rows| rows.iter().filter(|r| r.active != 0).map(row_to_hv).collect()).unwrap_or_default()
}

/// Insert a node with an explicit id ("legacy" keeps its historic key file).
pub fn insert_hypervisor_with_id(d: &Db, id: &str, h: &HvInput, active: bool) -> rusqlite::Result<()> {
    d.conn().execute(
        "INSERT INTO hypervisors(id, name, uri, ssh, pool, active, created_at) VALUES(?,?,?,?,?,?,?)",
        rusqlite::params![id, h.name, h.uri, h.ssh, h.pool, active as i64, crate::db::now_ms()],
    )?;
    Ok(())
}

/// One-time import of the Nix/env nodes into the DB + auto-repair of an
/// emptied legacy row (Nix is authoritative for the default node).
pub fn import_nix_hvs() {
    let Some(d) = udb() else { return };
    import_nix_hvs_into(d, &hv::parse_hvs());
}

pub fn import_nix_hvs_into(d: &Db, cur: &[Hv]) {
    if d.get_meta("hv_imported").ok().flatten().as_deref() != Some("1") {
        for h in cur {
            if d.get_hypervisor_by_name(&h.name).ok().flatten().is_some() {
                continue;
            }
            let id = if h.id == "legacy" { "legacy".to_string() } else { crate::db::new_id() };
            let inp = HvInput { name: h.name.clone(), uri: h.uri.clone(), ssh: h.ssh.clone(), pool: h.pool.clone() };
            if let Err(e) = insert_hypervisor_with_id(d, &id, &inp, true) {
                tracing::error!("[hv] import of {} failed: {e}", h.name);
            }
        }
        let _ = d.set_meta("hv_imported", "1");
    }
    let Some(leg) = cur.iter().find(|h| h.id == "legacy") else { return };
    if leg.uri.is_empty() && leg.ssh.is_empty() {
        return;
    }
    let Ok(Some(ex)) = d.get_hypervisor("legacy") else { return };
    if (ex.uri.is_empty() || ex.ssh.is_empty()) && (ex.uri != leg.uri || ex.ssh != leg.ssh) {
        let patch = crate::db::HypervisorPatch {
            name: None,
            uri: Some(leg.uri.clone()),
            ssh: Some(leg.ssh.clone()),
            pool: Some(if leg.pool.is_empty() { ex.pool.clone() } else { leg.pool.clone() }),
        };
        match d.update_hypervisor("legacy", &patch) {
            Ok(_) => tracing::warn!("[hv] legacy row repaired from Nix ({})", if leg.ssh.is_empty() { &leg.uri } else { &leg.ssh }),
            Err(e) => tracing::error!("[hv] legacy repair failed: {e}"),
        }
        // Reactivation if the host is already trusted (known_hosts).
        let host = hv_host_of(&leg.ssh, &leg.uri);
        let kh = cfg().ssh_known_hosts_file.clone();
        if is_safe_host(&host) && !kh.is_empty()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            rt.spawn(async move {
                let f = crate::exec::run(&crate::exec::s(&["ssh-keygen", "-F", &host, "-f", &kh])).await;
                if f.ok() && !f.out.trim().is_empty() {
                    if let Some(d) = udb() {
                        let _ = d.set_hypervisor_active("legacy", true);
                    }
                    reload_hvs();
                    tracing::warn!("[hv] legacy reactivated (host already trusted)");
                }
            });
        }
    }
}

/// Reload the live registry from the DB (boot + /api/hypervisors/reload).
pub fn reload_hvs() -> Vec<Hv> {
    if let Some(d) = udb() {
        let from_db = load_hvs_from_db(d);
        if !from_db.is_empty() {
            if from_db.len() > 1 {
                tracing::info!("[hv] {} hypervisors (db): {}", from_db.len(), from_db.iter().map(|h| h.name.as_str()).collect::<Vec<_>>().join(", "));
            }
            hv::set_hvs(from_db);
        } else if d.list_hypervisors().map(|r| !r.is_empty()).unwrap_or(false) {
            tracing::warn!("[hv] no active node in db - Nix config fallback");
        }
    }
    write_hv_ssh_config();
    // Incus capability is cached per node: probe the (new) list again.
    crate::incus::reprobe_all(hv::hvs());
    hv::hvs()
}

/// `ssh_config` text for the remote nodes (ControlMaster multiplexing).
pub fn hv_ssh_config(nodes: &[Hv], dir: &str, known_hosts: &str, strict: &str) -> String {
    let mut lines = vec!["# generated by kisavm (HV reload) - do not edit".to_string()];
    for h in nodes {
        if !h.remote || h.ssh.is_empty() {
            continue;
        }
        let host = hv_host_of(&h.ssh, &h.uri);
        // Rows written before validation existed (or env) may hold anything:
        // a host with whitespace/newline would inject ssh_config directives.
        if !is_safe_host(&host) {
            continue;
        }
        lines.push(format!("Host {host}"));
        lines.push("  ControlMaster auto".into());
        lines.push(format!("  ControlPath {dir}/cm-%r@%h-%p"));
        lines.push("  ControlPersist 300".into());
        lines.push("  ConnectTimeout 10".into());
        lines.push("  BatchMode yes".into());
        let kf = hv_key_file(h);
        if !kf.is_empty() {
            lines.push(format!("  IdentityFile {kf}"));
        }
        if !known_hosts.is_empty() {
            lines.push(format!("  UserKnownHostsFile {known_hosts}"));
        }
        lines.push(format!("  StrictHostKeyChecking {strict}"));
    }
    lines.join("\n") + "\n"
}

/// Write `<ssh dir>/config.d/hv.conf` (included by the Nix module).
pub fn write_hv_ssh_config() {
    let dir = ssh_dir();
    let conf = std::path::Path::new(&dir).join("config.d");
    let text = hv_ssh_config(&hv::hvs(), &dir, &cfg().ssh_known_hosts_file, &cfg().ssh_strict);
    // Atomic (temp file + rename): every node's SSH settings live in this
    // file (libvirt ignores `known_hosts=` on qemu+ssh URIs), and ssh reading
    // a truncated one took all panel nodes offline (audit 2026-12-25).
    let tmp = conf.join(format!(".hv.conf.{}", std::process::id()));
    let res = std::fs::create_dir_all(&conf).and_then(|_| std::fs::write(&tmp, text)).and_then(|_| std::fs::rename(&tmp, conf.join("hv.conf")));
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        tracing::error!("[hv] SSH config write failed: {e}");
    }
}

/// Purge ControlMaster sockets (stale connections after reload/deletion).
pub fn purge_hv_control_masters() {
    let dir = ssh_dir();
    let Ok(rd) = std::fs::read_dir(&dir) else { return };
    for e in rd.flatten() {
        if e.file_name().to_string_lossy().starts_with("cm-") {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn valid_inputs() {
        let v = validate_hv_input(&json!({"name":"hv2","uri":"qemu+ssh://root@fakehv/system","ssh":"root@fakehv","pool":""})).unwrap();
        assert_eq!(v.pool, "default");
        assert!(validate_hv_input(&json!({"name":"default","uri":"","ssh":"","pool":"default"})).is_ok());
        assert!(validate_hv_input(&json!({"name":"a","uri":"qemu:///system"})).is_ok());
        assert!(validate_hv_input(&json!({"name":"a","uri":"qemu+ssh://u@10.0.0.2:2222/system?no_tty=1","ssh":"u@10.0.0.2"})).is_ok());
        assert!(validate_hv_input(&json!({"name":"a","uri":"qemu+ssh://u@[fd00::1]/system","ssh":"u@fd00::1"})).is_ok());
        assert!(validate_hv_input(&json!({"name":"a","uri":"qemu+tcp://h.lan/system"})).is_ok());
    }

    #[test]
    fn rejects_command_execution_uris() {
        // libvirt runs `command=` (ext/ssh transports) / `netcat=`.
        for uri in [
            "qemu+ext:///system?command=/tmp/evil",
            "qemu+ssh://root@h/system?command=/tmp/evil",
            "qemu+ssh://root@h/system?netcat=/tmp/nc",
            "qemu+ssh://root@h/system?known_hosts_verify=ignore",
            "qemu+ssh://root@h/system?keyfile=/root/.ssh/id_rsa",
            "qemu+unix:///system?socket=/tmp/s",
            "qemuX://h/system",
            "qemu+ssh://root@h/../../etc",
            "qemu+ssh:///system",
            "qemu+ssh://root@-oProxyCommand=x/system",
            "qemu+ssh://root@h:abc/system",
        ] {
            assert!(validate_hv_input(&json!({"name":"a","uri":uri,"ssh":"root@h"})).is_err(), "{uri}");
        }
    }

    #[test]
    fn rejects_ssh_option_injection() {
        // `-oProxyCommand=…@h` was accepted by `^[^@\s]+@[^@\s]+$` and
        // landed before `--` on the ssh / ssh-keyscan command lines.
        for ssh in ["-oProxyCommand=sh@h", "root@-oProxyCommand=sh", "root@h@x", "root", "root@", "@h", "ro ot@h", "root@h\nHost *"] {
            assert!(validate_hv_input(&json!({"name":"a","uri":"","ssh":ssh})).is_err(), "{ssh:?}");
        }
        assert!(validate_hv_input(&json!({"name":"a","uri":"qemu+ssh://root@h/system","ssh":""})).is_err());
    }

    #[test]
    fn rejects_bad_names_and_pools() {
        assert!(validate_hv_input(&json!({"name":"bad name!"})).is_err());
        assert!(validate_hv_input(&json!({"name":"a".repeat(33)})).is_err());
        assert!(validate_hv_input(&json!({"name":".."})).is_err());
        assert!(validate_hv_input(&json!({"name":"a","pool":"-x"})).is_err());
        assert!(validate_hv_input(&json!({"name":"a","pool":"p/q"})).is_err());
    }

    #[test]
    fn ssh_config_skips_unsafe_hosts() {
        let mk = |ssh: &str| Hv { id: "x".into(), name: "n".into(), uri: "qemu+ssh://h/system".into(), ssh: ssh.into(), pool: "default".into(), remote: true };
        let t = hv_ssh_config(&[mk("root@good.lan"), mk("root@evil\nProxyCommand x")], "/ssh", "/kh", "yes");
        assert!(t.contains("Host good.lan\n"));
        assert!(t.contains("ControlPath /ssh/cm-%r@%h-%p"));
        assert!(t.contains("UserKnownHostsFile /kh"));
        assert!(!t.contains("ProxyCommand"));
    }

    #[test]
    fn import_and_load() {
        let d = Db::open_in_memory().unwrap();
        let legacy = Hv { id: "legacy".into(), name: "default".into(), uri: "".into(), ssh: "".into(), pool: "default".into(), remote: false };
        let other = Hv { id: "nix:b".into(), name: "b".into(), uri: "qemu+ssh://r@b/system".into(), ssh: "r@b".into(), pool: "default".into(), remote: true };
        import_nix_hvs_into(&d, &[legacy.clone(), other]);
        let rows = d.list_hypervisors().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r.id == "legacy"));
        // Second import is a no-op (meta flag).
        d.delete_hypervisor("legacy").unwrap();
        import_nix_hvs_into(&d, &[legacy]);
        assert_eq!(d.list_hypervisors().unwrap().len(), 1);
        let live = load_hvs_from_db(&d);
        assert_eq!(live.len(), 1);
        assert!(live[0].remote);
        d.set_hypervisor_active(&live[0].id, false).unwrap();
        assert!(load_hvs_from_db(&d).is_empty());
    }
}
