//! Non-destructive node probe: host-key fingerprint + virsh + ssh
//! (port of `src/probe.ts`).

use crate::config::cfg;
use crate::exec::{hv_host_of, join_uri_params, run_timeout, s};
use crate::hv_mgmt::is_safe_host;
use base64::Engine;
use serde::Serialize;
use std::time::Duration;

const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub fingerprint: Option<String>,
    pub virsh_ok: bool,
    pub ssh_ok: bool,
    pub trusted: bool,
    pub error: String,
}

/// Scanned host key: the exact `known_hosts` lines and their fingerprint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostKey {
    pub lines: Vec<String>,
    pub fingerprint: String,
}

/// Fingerprint of `ssh-keyscan` output (first `host type base64` line).
/// Computed in-process (the TS wrote a temp file and ran `ssh-keygen -lf`).
pub fn parse_keyscan(out: &str) -> Option<HostKey> {
    let lines: Vec<String> = out.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).map(String::from).collect();
    let first = lines.first()?;
    let b64 = first.split_whitespace().nth(2)?;
    let raw = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    Some(HostKey { fingerprint: crate::parse::ssh_fingerprint_bytes(&raw), lines })
}

/// `ssh-keyscan -t ed25519 <host>` (None if unreachable / unsafe host).
pub async fn keyscan(host: &str) -> Option<HostKey> {
    if !is_safe_host(host) {
        return None;
    }
    let ks = run_timeout(&s(&["ssh-keyscan", "-t", "ed25519", host]), PROBE_TIMEOUT).await;
    if !ks.ok() {
        return None;
    }
    parse_keyscan(&ks.out)
}

/// Is `host` already in the panel's known_hosts?
pub async fn host_trusted(host: &str) -> bool {
    let kh = cfg().ssh_known_hosts_file.clone();
    if kh.is_empty() || !is_safe_host(host) || !std::path::Path::new(&kh).exists() {
        return false;
    }
    let f = run_timeout(&s(&["ssh-keygen", "-F", host, "-f", &kh]), PROBE_TIMEOUT).await;
    f.ok() && !f.out.trim().is_empty()
}

/// Scan `host` ONCE, compare with the fingerprint the admin read on the
/// machine, and append exactly the compared lines to known_hosts.
pub async fn pin_host_key(host: &str, want: &str) -> Result<(), crate::error::ApiError> {
    use crate::error::bad;
    use std::io::Write;
    if !want.starts_with("SHA256:") {
        return Err(bad("SHA256 fingerprint required (see test)", 400));
    }
    let Some(key) = keyscan(host).await else { return Err(bad("keyscan failed: host unreachable", 502)) };
    if key.fingerprint != want {
        return Err(bad(format!("fingerprint mismatch (expected {want}, got {}) - refused", key.fingerprint), 400));
    }
    let kh = cfg().ssh_known_hosts_file.clone();
    if !kh.is_empty() {
        let known = std::fs::read_to_string(&kh).unwrap_or_default();
        let add = crate::routes::hypervisors::missing_known_hosts(&known, &key.lines);
        if !add.is_empty() {
            let res = std::fs::create_dir_all(crate::exec::ssh_dir()).and_then(|_| {
                let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&kh)?;
                let sep = if known.is_empty() || known.ends_with('\n') { "" } else { "\n" };
                writeln!(f, "{sep}{}", add.join("\n"))
            });
            if let Err(e) = res {
                return Err(bad(format!("cannot write known_hosts: {e}"), 500));
            }
        }
    }
    Ok(())
}

pub async fn probe_hv(uri: &str, ssh: &str, key_file: &str) -> ProbeResult {
    let host = hv_host_of(ssh, uri);
    let kh = cfg().ssh_known_hosts_file.clone();
    let fingerprint = if host.is_empty() { None } else { keyscan(&host).await.map(|k| k.fingerprint) };
    let mut trusted = uri.is_empty(); // local: nothing to check
    if !kh.is_empty() && !host.is_empty() && std::path::Path::new(&kh).exists() {
        trusted = if is_safe_host(&host) {
            let f = run_timeout(&s(&["ssh-keygen", "-F", &host, "-f", &kh]), PROBE_TIMEOUT).await;
            f.ok() && !f.out.trim().is_empty()
        } else {
            false
        };
    }
    let key = (!key_file.is_empty() && std::path::Path::new(key_file).exists()).then(|| key_file.to_string());
    let mut error = String::new();
    let virsh_ok = if uri.is_empty() {
        let v = run_timeout(&s(&["virsh", "list", "--name"]), PROBE_TIMEOUT).await;
        if !v.ok() {
            error = "no local libvirt (normal without daemon): set a qemu+ssh://user@host/system URI".into();
        }
        v.ok()
    } else {
        let mut params = Vec::new();
        if let Some(k) = &key {
            params.push(format!("keyfile={k}"));
        }
        if !kh.is_empty() {
            params.push(format!("known_hosts={kh}"));
        }
        // Connectivity probe: the fingerprint is verified separately (explicit trust).
        params.push("known_hosts_verify=ignore".into());
        let full = join_uri_params(uri, &params);
        let v = run_timeout(&s(&["virsh", "-c", &full, "list", "--name"]), PROBE_TIMEOUT).await;
        if !v.ok() {
            error = if v.err.is_empty() { "virsh unreachable".into() } else { v.err.clone() };
        }
        v.ok()
    };
    let mut ssh_ok = true;
    if !ssh.is_empty() {
        if !crate::hv_mgmt::is_safe_ssh_target(ssh) {
            ssh_ok = false;
            if error.is_empty() {
                error = "invalid ssh target".into();
            }
        } else {
            let mut cmd = s(&["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null"]);
            if let Some(k) = &key {
                cmd.push("-i".into());
                cmd.push(k.clone());
            }
            cmd.extend(s(&[ssh, "--", "echo", "ok"]));
            let o = run_timeout(&cmd, PROBE_TIMEOUT).await;
            ssh_ok = o.ok() && o.out.trim() == "ok";
            if !ssh_ok && error.is_empty() {
                error = if o.err.is_empty() { "ssh unreachable".into() } else { o.err.clone() };
            }
        }
    }
    ProbeResult { fingerprint, virsh_ok, ssh_ok, trusted, error }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE: &str = "fakehv ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL3mw1LuQAT2PUc88BmtBy3l629wVJOI69IW1D9RV10+";

    #[test]
    fn keyscan_parsing() {
        let k = parse_keyscan(&format!("# fakehv:22 SSH-2.0\n{LINE}\n")).unwrap();
        assert_eq!(k.lines, vec![LINE.to_string()]);
        // Same value as `ssh-keygen -lf`.
        assert_eq!(k.fingerprint, "SHA256:/dSRtr4QjGvcgYa3MtezmIvW/NO+j4PYEYxjNOaAfTM");
        assert_eq!(parse_keyscan("# only comments\n"), None);
        assert_eq!(parse_keyscan("host ssh-ed25519 !!!notbase64"), None);
    }

    #[tokio::test]
    async fn unsafe_host_is_never_scanned() {
        assert_eq!(keyscan("-oProxyCommand=x").await, None);
    }

    #[test]
    fn serializes_camel_case() {
        let r = ProbeResult { fingerprint: None, virsh_ok: true, ssh_ok: false, trusted: false, error: String::new() };
        let v = serde_json::to_value(r).unwrap();
        assert_eq!(v["virshOk"], true);
        assert_eq!(v["sshOk"], false);
        assert!(v["fingerprint"].is_null());
    }
}
