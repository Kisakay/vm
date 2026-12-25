//! virsh / SSH execution (port of `src/exec.ts`).
//!
//! The Bun version relied on an AsyncLocalStorage "current hypervisor"; here
//! the hypervisor is always passed explicitly (`&Hv`), which removes a class
//! of bugs where a background task (scheduler, jobs) silently ran against the
//! default node because it escaped the request's async context.

use crate::config::cfg;
use crate::types::Hv;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

/// Default wall-clock limit of a spawned command. The TS `run()` had none: a
/// hung `virsh -c qemu+ssh://` (dead host, half-open TCP) froze the request -
/// and every request after it in `listVMs` - forever.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Out {
    pub code: i32,
    pub out: String,
    pub err: String,
}

impl Out {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    /// Most useful error text: stderr, else stdout, else the exit code.
    pub fn msg(&self) -> String {
        if !self.err.is_empty() {
            self.err.clone()
        } else if !self.out.is_empty() {
            self.out.clone()
        } else {
            format!("exit code {}", self.code)
        }
    }
}

/// Spawn `cmd` (argv, no shell), capture trimmed stdout/stderr.
pub async fn run(cmd: &[String]) -> Out {
    run_timeout(cmd, DEFAULT_TIMEOUT).await
}

pub async fn run_timeout(cmd: &[String], limit: Duration) -> Out {
    run_input(cmd, None, limit).await
}

/// Same as [`run_timeout`] with optional bytes written to stdin.
pub async fn run_input(cmd: &[String], input: Option<&[u8]>, limit: Duration) -> Out {
    let Some((prog, args)) = cmd.split_first() else {
        return Out { code: 127, out: String::new(), err: "empty command".into() };
    };
    let mut c = Command::new(prog);
    c.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .kill_on_drop(true);
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => return Out { code: 127, out: String::new(), err: format!("{prog}: {e}") },
    };
    if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
        use tokio::io::AsyncWriteExt;
        let data = data.to_vec();
        tokio::spawn(async move {
            let _ = stdin.write_all(&data).await;
            let _ = stdin.shutdown().await;
        });
    }
    match tokio::time::timeout(limit, child.wait_with_output()).await {
        Ok(Ok(o)) => Out {
            code: o.status.code().unwrap_or(-1),
            out: String::from_utf8_lossy(&o.stdout).trim().to_string(),
            err: String::from_utf8_lossy(&o.stderr).trim().to_string(),
        },
        Ok(Err(e)) => Out { code: 127, out: String::new(), err: e.to_string() },
        Err(_) => Out { code: 124, out: String::new(), err: format!("{prog}: timed out after {}s", limit.as_secs()) },
    }
}

pub fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

/// Directory holding per-node SSH keys.
pub fn ssh_dir() -> String {
    let f = if cfg().ssh_key_file.is_empty() { default_ssh_key_file() } else { cfg().ssh_key_file.clone() };
    std::path::Path::new(&f).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into())
}

#[cfg(not(test))]
fn default_ssh_key_file() -> String {
    "/var/lib/kisavm/ssh/id_hv".into()
}

/// Unit tests reach `reload_hvs` (node routes, onboarding) without
/// `SSH_KEY_FILE`: the production directory would get their `hv.conf` and
/// lose its ControlMaster sockets. The nightly suite runs as root on the
/// panel host, so it emptied the live `hv.conf` and every node added from
/// the panel failed host key verification (2026-12-25).
#[cfg(test)]
fn default_ssh_key_file() -> String {
    std::env::temp_dir().join(format!("kisavm-unit-ssh-{}", std::process::id())).join("id_hv").to_string_lossy().into_owned()
}

/// Node SSH private key: historic `id_hv` for legacy, `hv-<id>` otherwise.
pub fn hv_key_file(hv: &Hv) -> String {
    if !hv.remote {
        return String::new();
    }
    // Nodes declared in Nix (`nix:<name>`) use the module's key (id_hv,
    // generated at activation), like the legacy node: nothing ever created
    // their per-node `hv-nix_<name>`, so every connection to them failed.
    if hv.id == "legacy" || hv.id.starts_with("nix:") || cfg().ssh_key_file.is_empty() {
        return cfg().ssh_key_file.clone();
    }
    // Node ids are generated hex or `nix:<name>`: never let a crafted id
    // escape the key directory.
    let safe: String = hv.id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    format!("{}/hv-{}", ssh_dir(), safe)
}

/// Public key line the node must accept (`authorized_keys` of the SSH user):
/// the `.pub` next to [`hv_key_file`]. None for a local node or a missing key.
pub fn hv_public_key(hv: &Hv) -> Option<String> {
    let kf = hv_key_file(hv);
    if kf.is_empty() {
        return None;
    }
    std::fs::read_to_string(format!("{kf}.pub")).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// libvirt URI with keyfile/known_hosts parameters (virsh's internal ssh
/// would otherwise use neither).
pub fn effective_uri(hv: &Hv) -> String {
    if !hv.remote {
        return String::new();
    }
    let mut params: Vec<String> = Vec::new();
    let kf = hv_key_file(hv);
    if !kf.is_empty() {
        params.push(format!("keyfile={kf}"));
    }
    if !cfg().ssh_known_hosts_file.is_empty() {
        params.push(format!("known_hosts={}", cfg().ssh_known_hosts_file));
    }
    if cfg().libvirt_known_hosts_verify == "ignore" {
        params.push("known_hosts_verify=ignore".into());
    }
    join_uri_params(&hv.uri, &params)
}

pub fn join_uri_params(uri: &str, params: &[String]) -> String {
    if params.is_empty() {
        return uri.to_string();
    }
    format!("{}{}{}", uri, if uri.contains('?') { "&" } else { "?" }, params.join("&"))
}

pub fn virsh_cmd(hv: &Hv, args: &[&str]) -> Vec<String> {
    let mut v = vec!["virsh".to_string()];
    if hv.remote {
        v.push("-c".into());
        v.push(effective_uri(hv));
    }
    v.extend(args.iter().map(|a| a.to_string()));
    v
}

/// Run `virsh <args>` against `hv`.
pub async fn virsh(hv: &Hv, args: &[&str]) -> Out {
    run(&virsh_cmd(hv, args)).await
}

/// Host part of a libvirt URI / `user@host` (None in local mode).
pub fn remote_host(hv: &Hv) -> Option<String> {
    if !hv.remote {
        return None;
    }
    Some(host_of_uri(&hv.uri).unwrap_or_else(|| hv.uri.clone()))
}

/// `qemu+ssh://user@host:22/system` → `host`.
pub fn host_of_uri(uri: &str) -> Option<String> {
    let rest = uri.split_once("://").map(|(_, r)| r)?;
    let authority = rest.split('/').next().unwrap_or("");
    let hostport = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
    let host = if let Some(stripped) = hostport.strip_prefix('[') {
        stripped.split(']').next().unwrap_or("")
    } else {
        hostport.split(':').next().unwrap_or("")
    };
    if host.is_empty() { None } else { Some(host.to_string()) }
}

/// Node SSH host: from `user@host`, otherwise from the libvirt URI.
pub fn hv_host_of(ssh: &str, uri: &str) -> String {
    let s = ssh.rsplit('@').next().unwrap_or("").trim();
    if !s.is_empty() {
        return s.to_string();
    }
    host_of_uri(uri).unwrap_or_default()
}

/// Bounded concurrency map (keeps order). Parallel virsh bursts get rejected
/// by the hypervisor's MaxStartups / fail2ban.
pub async fn pool_map<T, R, F, Fut>(items: Vec<T>, n: usize, f: F) -> Vec<R>
where
    F: Fn(T) -> Fut,
    Fut: std::future::Future<Output = R>,
{
    use futures_util::stream::{self, StreamExt};
    stream::iter(items.into_iter().map(f)).buffered(n.max(1)).collect().await
}

pub fn ssh_base(hv: &Hv) -> Vec<String> {
    let mut a = s(&["ssh", "-o", "BatchMode=yes", "-o"]);
    a.push(format!("StrictHostKeyChecking={}", cfg().ssh_strict));
    a.extend(s(&["-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]));
    let kf = hv_key_file(hv);
    if !kf.is_empty() {
        a.push("-i".into());
        a.push(kf);
    }
    if !cfg().ssh_known_hosts_file.is_empty() {
        a.push("-o".into());
        a.push(format!("UserKnownHostsFile={}", cfg().ssh_known_hosts_file));
    }
    a
}

/// POSIX single-quote for the remote shell.
pub fn sq(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn need_ssh(hv: &Hv) -> Result<(), crate::error::ApiError> {
    if hv.ssh.is_empty() {
        return Err(crate::error::bad("REMOTE_SSH not configured (required in remote mode)", 500));
    }
    Ok(())
}

/// Command executed ON the hypervisor, each argument quoted.
pub async fn ssh_run(hv: &Hv, remote_cmd: &[&str]) -> Result<Out, crate::error::ApiError> {
    need_ssh(hv)?;
    let mut c = ssh_base(hv);
    c.push(hv.ssh.clone());
    c.push("--".into());
    c.extend(remote_cmd.iter().map(|a| sq(a)));
    Ok(run(&c).await)
}


/// First of `REMOTE_ISO_DIRS` that is (or becomes) writable on the node.
pub async fn remote_writable_iso_dir(hv: &Hv) -> Result<String, String> {
    for d in &cfg().remote_iso_dirs {
        let Ok(mk) = ssh_run(hv, &["mkdir", "-p", d]).await else { break };
        if !mk.ok() {
            continue;
        }
        if let Ok(w) = ssh_run(hv, &["test", "-w", d]).await
            && w.ok() {
                return Ok(d.clone());
            }
    }
    let tried = if cfg().remote_iso_dirs.is_empty() { "(none configured)".to_string() } else { cfg().remote_iso_dirs.join(", ") };
    let user = hv.ssh.split_once('@').map(|(u, _)| u.trim()).filter(|u| !u.is_empty()).unwrap_or("user");
    Err(format!(
        "no writable ISO directory on hypervisor (tried: {tried}). On the hypervisor, as root: mkdir -p /var/lib/libvirt/isos && chown {user}:libvirtd /var/lib/libvirt/isos && chmod 775 /var/lib/libvirt/isos"
    ))
}

/// Command line that attaches to a domain serial console through a PTY
/// (`virsh console` requires a controlling terminal).
pub fn serial_console_cmd(hv: &Hv, vm: &str) -> Vec<String> {
    let inner = virsh_cmd(hv, &["console", "--force", vm]).iter().map(|a| sq(a)).collect::<Vec<_>>().join(" ");
    vec!["script".into(), "-qec".into(), inner, "/dev/null".into()]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hv(uri: &str, ssh: &str) -> Hv {
        Hv { id: "x1".into(), name: "n".into(), uri: uri.into(), ssh: ssh.into(), pool: "default".into(), remote: !uri.is_empty() }
    }

    #[test]
    fn quoting() {
        assert_eq!(sq("a b"), "'a b'");
        assert_eq!(sq("it's"), "'it'\\''s'");
        assert_eq!(sq(""), "''");
    }

    #[test]
    fn uri_hosts() {
        assert_eq!(host_of_uri("qemu+ssh://root@10.0.0.2/system").as_deref(), Some("10.0.0.2"));
        assert_eq!(host_of_uri("qemu+ssh://root@h.lan:2222/system").as_deref(), Some("h.lan"));
        assert_eq!(host_of_uri("qemu+ssh://h.lan/system").as_deref(), Some("h.lan"));
        assert_eq!(host_of_uri("qemu+ssh://u@[fd00::1]:22/system").as_deref(), Some("fd00::1"));
        assert_eq!(host_of_uri("qemu:///system"), None);
        assert_eq!(host_of_uri("garbage"), None);
    }

    #[test]
    fn unit_tests_never_use_the_production_ssh_dir() {
        if cfg().ssh_key_file.is_empty() {
            assert!(!ssh_dir().starts_with("/var/lib/kisavm"), "{}", ssh_dir());
            assert!(ssh_dir().starts_with(&*std::env::temp_dir().to_string_lossy()));
        }
    }

    #[test]
    fn hv_host() {
        assert_eq!(hv_host_of("root@a.b", "qemu+ssh://x@c.d/system"), "a.b");
        assert_eq!(hv_host_of("", "qemu+ssh://x@c.d/system"), "c.d");
        assert_eq!(hv_host_of("", ""), "");
    }

    #[test]
    fn uri_params() {
        assert_eq!(join_uri_params("qemu+ssh://h/system", &[]), "qemu+ssh://h/system");
        assert_eq!(join_uri_params("qemu+ssh://h/system", &["a=1".into(), "b=2".into()]), "qemu+ssh://h/system?a=1&b=2");
        assert_eq!(join_uri_params("qemu+ssh://h/system?no_tty=1", &["a=1".into()]), "qemu+ssh://h/system?no_tty=1&a=1");
    }

    #[test]
    fn virsh_local_vs_remote() {
        assert_eq!(virsh_cmd(&hv("", ""), &["list"]), vec!["virsh", "list"]);
        let r = virsh_cmd(&hv("qemu+ssh://root@h/system", "root@h"), &["list"]);
        assert_eq!(r[0..2], ["virsh".to_string(), "-c".to_string()]);
        assert!(r[2].starts_with("qemu+ssh://root@h/system"));
        assert_eq!(r.last().unwrap(), "list");
    }

    #[test]
    fn key_file_is_sanitized() {
        let mut h = hv("qemu+ssh://h/system", "u@h");
        h.id = "../../etc/x".into();
        let k = hv_key_file(&h);
        assert!(!k.contains(".."), "{k}");
    }

    #[test]
    fn nix_nodes_use_the_module_key() {
        let mut h = hv("qemu+ssh://kisakay@h2/system", "kisakay@h2");
        h.id = "nix:h2".into();
        assert_eq!(hv_key_file(&h), cfg().ssh_key_file, "a Nix-declared node has no generated per-node key");
        h.id = "0123abcd".into();
        if !cfg().ssh_key_file.is_empty() {
            assert!(hv_key_file(&h).ends_with("/hv-0123abcd"), "panel nodes keep their own key");
        }
    }

    #[test]
    fn serial_cmd_quotes_vm() {
        let c = serial_console_cmd(&hv("", ""), "vm'1");
        assert_eq!(c[0], "script");
        assert!(c[2].contains("'vm'\\''1'"));
    }

    #[tokio::test]
    async fn run_captures_and_times_out() {
        let o = run(&s(&["sh", "-c", "echo hi; echo err >&2; exit 3"])).await;
        assert_eq!((o.code, o.out.as_str(), o.err.as_str()), (3, "hi", "err"));
        let t = run_timeout(&s(&["sleep", "5"]), Duration::from_millis(100)).await;
        assert_eq!(t.code, 124);
        let missing = run(&s(&["/nonexistent-binary-kisavm"])).await;
        assert_eq!(missing.code, 127);
        let stdin = run_input(&s(&["cat"]), Some(b"abc"), DEFAULT_TIMEOUT).await;
        assert_eq!(stdin.out, "abc");
    }

    #[tokio::test]
    async fn pool_keeps_order() {
        let r = pool_map(vec![3u64, 1, 2], 2, |x| async move {
            tokio::time::sleep(Duration::from_millis(x * 5)).await;
            x * 10
        })
        .await;
        assert_eq!(r, vec![30, 10, 20]);
    }
}
