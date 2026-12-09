//! SSH → serial console proxy (port of `src/ssh-serial.ts`).
//!
//! Built-in SSH server (russh): the SSH username is the VM uuid (stable,
//! never the renamable display name), authentication is by public key of an
//! ACTIVE panel account that owns the VM. Two uses once logged in:
//!
//! - **Jump host** (`ssh -J <uuid>@proxy:2222 root@<uuid>`): `direct-tcpip`
//!   channels to that VM only (host = its uuid or its DHCP-leased IPv4, any
//!   port). The bytes are piped to the guest through the hypervisor
//!   (`ssh -W ip:port <node>`, or a direct TCP connect in local mode). The
//!   proxy never sees inside: the client talks SSH end to end with the
//!   guest's own sshd (real login, pty, exec, scp/sftp, agent, forwards,
//!   the guest's host key).
//! - **Serial console** (`ssh -p 2222 <uuid>@proxy`, `shell` request): a
//!   PTY-less relay of `virsh console --force <uuid>` (same pipeline as
//!   `/ws/serial`), for rescue when the guest network or sshd is down. One
//!   shell = one console (`--force` steals it, like the panel serial button).
//!
//! Key exchange: russh offers the hybrid post-quantum
//! `mlkem768x25519-sha256` first (what the TS added via a vendored ssh2
//! patch), then curve25519.
//!
//! Differences with the TS are bug fixes:
//! - ssh2 does NOT verify the publickey signature - the TS
//!   called `ctx.accept()` on the signed request without checking
//!   `ctx.signature`, so anyone knowing a user's PUBLIC key could open their
//!   VM console. russh verifies the signature before `auth_publickey`.
//! - the "none" probe every OpenSSH client sends first, and every
//!   unknown key of an agent, counted as failures → legitimate users got
//!   IP-banned; offering an accepted key (no signature) also reset the
//!   counter. Now: at most one failure per connection, reset only after a
//!   verified login; the ban table is pruned.
//! - the console always ran on the default node; with several nodes
//!   the VM is located first.
//! - authorization was checked once at login: a disabled account, a
//!   removed key or a VM re-assigned to someone else kept the console
//!   forever. It is now re-checked every 30 s.

use crate::audit::{audit, notify};
use crate::config::cfg;
use crate::db::udb;
use crate::exec::{run_timeout, serial_console_cmd, virsh_cmd};
use crate::types::Hv;
use crate::ws::{SerialProc, end_message};
use russh::server::{Auth, ChannelOpenHandle, Msg, PublicKeyOffer, Server as _, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId, ChannelMsg, MethodKind, MethodSet};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::io::AsyncReadExt;

/// Authorization re-check period of an open console.
const RECHECK_EVERY: Duration = Duration::from_secs(30);
/// Max session channels per SSH connection.
const MAX_CHANNELS: usize = 4;
/// Max simultaneous jump tunnels per SSH connection.
const MAX_TUNNELS: usize = 16;

pub fn banner(vm: &str) -> String {
    format!(
        "VM-serial-proxy {vm} - serial console, not a real SSH shell\r\n\
         (--force: you take over the console, the other session is disconnected.\r\n \
         exit = log out of the guest (console stays). Ctrl+] then Enter = detach (guest stays logged in).)\r\n \
         Real SSH to the guest: ssh -J {vm}@<this proxy> <user>@{vm}\r\n"
    )
}

/// Can `a` be the address of a guest? Never loopback, unspecified,
/// link-local, multicast or broadcast: tunnelling there would reach the
/// hypervisor (or this host) itself.
pub fn usable_guest_ip(a: Ipv4Addr) -> bool {
    !(a.is_loopback() || a.is_unspecified() || a.is_link_local() || a.is_multicast() || a.is_broadcast())
}

/// First usable IPv4 of `virsh domifaddr` output:
/// ` vnet0  52:54:00:aa:bb:cc  ipv4  192.168.122.45/24` (extra addresses
/// of the same NIC come on `-  -  ipv4 …` lines).
pub fn parse_domifaddr_v4(out: &str) -> Option<Ipv4Addr> {
    out.lines().find_map(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        let i = f.iter().position(|x| *x == "ipv4")?;
        let a = f.get(i + 1)?.split('/').next()?.parse::<Ipv4Addr>().ok()?;
        usable_guest_ip(a).then_some(a)
    })
}

/// May a jump channel authenticated for `vm` open `host`? Only that VM: its
/// uuid (any case) or its own leased address.
pub fn jump_target_ok(host: &str, vm: &str, ip: Ipv4Addr) -> bool {
    host.eq_ignore_ascii_case(vm) || host.parse::<Ipv4Addr>().ok() == Some(ip)
}

pub fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshUser {
    pub id: String,
    pub email: String,
}

/// Pure login decision: `key_owner` = ACTIVE account owning the key,
/// `vm_owner` = account id owning `username` (a VM uuid). Err = audit detail.
pub fn decide(username: &str, key_owner: Option<SshUser>, vm_owner: Option<String>) -> Result<SshUser, String> {
    if !is_uuid(username) {
        return Err("rejected (VM UUID required, not display name)".into());
    }
    let Some(owner) = key_owner else {
        return Err("rejected (unknown key or disabled account)".into());
    };
    if vm_owner.as_deref() != Some(owner.id.as_str()) {
        return Err(format!("rejected ({} not assigned)", owner.email));
    }
    Ok(owner)
}

/// Same decision against the accounts DB (lowercase uuid as stored).
pub fn decide_db(username: &str, key_b64: &str) -> Result<SshUser, String> {
    let Some(d) = udb() else { return Err("rejected (accounts disabled)".into()) };
    let owner = d.find_user_by_ssh_key(key_b64).ok().flatten().filter(|u| u.is_active()).map(|u| SshUser { id: u.id, email: u.email });
    let vm_owner = if is_uuid(username) { d.vm_owner(username).ok().flatten() } else { None };
    decide(username, owner, vm_owner)
}

/// Base64 blob of a public key, as stored by the panel (2nd field of the
/// OpenSSH line).
pub fn key_b64(k: &russh::keys::PublicKey) -> Option<String> {
    let line = k.to_openssh().ok()?;
    line.split_whitespace().nth(1).map(str::to_string)
}

// ---------------------------------------------------------------- IP ban

#[derive(Debug, Clone, Copy)]
struct FailState {
    n: u32,
    reset_at: i64,
    ban_until: i64,
}

/// Same policy as the API: 10 failures / min → 5 min ban.
#[derive(Default)]
pub struct BanTable {
    m: HashMap<String, FailState>,
}

impl BanTable {
    pub fn banned(&self, ip: &str, now: i64) -> bool {
        self.m.get(ip).is_some_and(|s| s.ban_until > now)
    }
    pub fn fail(&mut self, ip: &str, now: i64) {
        if self.m.len() > 10_000 {
            self.m.retain(|_, s| s.reset_at > now || s.ban_until > now);
        }
        let s = self.m.entry(ip.to_string()).or_insert(FailState { n: 0, reset_at: now + 60_000, ban_until: 0 });
        if s.reset_at <= now {
            *s = FailState { n: 0, reset_at: now + 60_000, ban_until: s.ban_until };
        }
        s.n += 1;
        if s.n >= 10 {
            s.ban_until = now + 5 * 60_000;
        }
    }
    pub fn ok(&mut self, ip: &str) {
        self.m.remove(ip);
    }
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.m.len()
    }
}

static BANS: LazyLock<Mutex<BanTable>> = LazyLock::new(|| Mutex::new(BanTable::default()));

fn bans() -> std::sync::MutexGuard<'static, BanTable> {
    BANS.lock().unwrap_or_else(|e| e.into_inner())
}

fn now() -> i64 {
    crate::tickets::now_ms()
}

// ---------------------------------------------------------------- server

#[derive(Clone)]
struct SerialServer;

impl russh::server::Server for SerialServer {
    type Handler = Conn;
    fn new_client(&mut self, peer: Option<SocketAddr>) -> Conn {
        Conn {
            ip: peer.map(|p| p.ip().to_string()).unwrap_or_else(|| "unknown".into()),
            authed: None,
            fail_counted: false,
            channels: HashMap::new(),
            tunnels: Arc::new(AtomicUsize::new(0)),
        }
    }
}

struct Authed {
    user: SshUser,
    vm: String,
    key: String,
}

struct Conn {
    ip: String,
    authed: Option<Authed>,
    /// one failure per connection at most.
    fail_counted: bool,
    channels: HashMap<ChannelId, Channel<Msg>>,
    /// Open jump tunnels (decremented by the tunnel task).
    tunnels: Arc<AtomicUsize>,
}

impl Conn {
    fn note_fail(&mut self) {
        if !self.fail_counted {
            self.fail_counted = true;
            bans().fail(&self.ip, now());
        }
    }
    fn ip(&self) -> Option<&str> {
        Some(self.ip.as_str())
    }
    fn email(&self) -> String {
        self.authed.as_ref().map(|a| a.user.email.clone()).unwrap_or_default()
    }
    fn vm(&self) -> String {
        self.authed.as_ref().map(|a| a.vm.clone()).unwrap_or_default()
    }
    fn reject_banned(&self, user: &str) -> bool {
        if bans().banned(&self.ip, now()) {
            audit("ssh-login", if user.is_empty() { "?" } else { user }, "rejected (IP ban)", self.ip());
            return true;
        }
        false
    }
}

fn pubkey_only() -> MethodSet {
    MethodSet::from(&[MethodKind::PublicKey][..])
}

fn reject() -> Auth {
    Auth::Reject { proceed_with_methods: Some(pubkey_only()), partial_success: false }
}

impl russh::server::Handler for Conn {
    type Error = russh::Error;

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        // Method probe: not a failure.
        Ok(reject())
    }

    async fn auth_password(&mut self, user: &str, _password: &str) -> Result<Auth, Self::Error> {
        self.note_fail();
        audit("ssh-login", if user.is_empty() { "?" } else { user }, "rejected (method password, pubkey required)", self.ip());
        Ok(reject())
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        _response: Option<russh::server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        self.note_fail();
        audit("ssh-login", if user.is_empty() { "?" } else { user }, "rejected (method keyboard-interactive, pubkey required)", self.ip());
        Ok(reject())
    }

    async fn auth_publickey_offered(&mut self, user: &str, offer: PublicKeyOffer<'_>) -> Result<Auth, Self::Error> {
        if self.reject_banned(user) {
            return Ok(reject());
        }
        let Some(b64) = key_b64(offer.public_key) else { return Ok(reject()) };
        match decide_db(user, &b64) {
            // Ownership of the key is not proven yet: nothing recorded.
            Ok(_) => Ok(Auth::Accept),
            Err(why) => {
                self.note_fail();
                audit("ssh-login", if user.is_empty() { "?" } else { user }, &why, self.ip());
                Ok(reject())
            }
        }
    }

    async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
        if self.reject_banned(user) {
            return Ok(reject());
        }
        let Some(b64) = key_b64(key.public_key) else { return Ok(reject()) };
        match decide_db(user, &b64) {
            Ok(u) => {
                bans().ok(&self.ip);
                audit("ssh-login", user, &format!("ok ({})", u.email), self.ip());
                notify("ssh.login", serde_json::json!({ "vm": user, "email": u.email, "ip": self.ip }));
                self.authed = Some(Authed { user: u, vm: user.to_string(), key: b64 });
                Ok(Auth::Accept)
            }
            Err(why) => {
                self.note_fail();
                audit("ssh-login", user, &why, self.ip());
                Ok(reject())
            }
        }
    }

    async fn channel_open_session(&mut self, channel: Channel<Msg>, reply: ChannelOpenHandle, _s: &mut Session) -> Result<(), Self::Error> {
        if self.authed.is_none() || self.channels.len() >= MAX_CHANNELS {
            reply.reject(russh::ChannelOpenFailure::AdministrativelyProhibited).await;
            return Ok(());
        }
        reply.accept().await;
        self.channels.insert(channel.id(), channel);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _orig_addr: &str,
        _orig_port: u32,
        reply: ChannelOpenHandle,
        _s: &mut Session,
    ) -> Result<(), Self::Error> {
        let Some(a) = self.authed.as_ref() else {
            reply.reject(russh::ChannelOpenFailure::AdministrativelyProhibited).await;
            return Ok(());
        };
        let port = match u16::try_from(port) {
            Ok(p) if p != 0 => p,
            _ => {
                reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                return Ok(());
            }
        };
        if self.tunnels.fetch_add(1, Ordering::SeqCst) >= MAX_TUNNELS {
            self.tunnels.fetch_sub(1, Ordering::SeqCst);
            audit("ssh-tunnel", &a.vm, &format!("refused {host}:{port}: too many tunnels ({})", a.user.email), self.ip());
            reply.reject(russh::ChannelOpenFailure::ResourceShortage).await;
            return Ok(());
        }
        let t = Tunnel { host: host.to_string(), port, vm: a.vm.clone(), user: a.user.clone(), key: a.key.clone(), ip: self.ip.clone() };
        let n = self.tunnels.clone();
        // Resolving the guest takes a virsh round trip: never block the
        // connection's other channels on it.
        tokio::spawn(async move {
            run_jump_tunnel(channel, reply, t).await;
            n.fetch_sub(1, Ordering::SeqCst);
        });
        Ok(())
    }

    async fn channel_close(&mut self, channel: ChannelId, _s: &mut Session) -> Result<(), Self::Error> {
        self.channels.remove(&channel);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _c: u32,
        _r: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        s: &mut Session,
    ) -> Result<(), Self::Error> {
        s.channel_success(channel)?;
        Ok(())
    }

    async fn env_request(&mut self, channel: ChannelId, _k: &str, _v: &str, s: &mut Session) -> Result<(), Self::Error> {
        s.channel_failure(channel)?;
        Ok(())
    }

    async fn shell_request(&mut self, channel: ChannelId, s: &mut Session) -> Result<(), Self::Error> {
        let (Some(ch), Some(a)) = (self.channels.remove(&channel), self.authed.as_ref()) else {
            s.channel_failure(channel)?;
            return Ok(());
        };
        s.channel_success(channel)?;
        let (user, vm, key, ip) = (a.user.clone(), a.vm.clone(), a.key.clone(), self.ip.clone());
        tokio::spawn(run_serial_bridge(ch, vm, user, key, ip));
        Ok(())
    }

    async fn exec_request(&mut self, channel: ChannelId, _data: &[u8], s: &mut Session) -> Result<(), Self::Error> {
        s.channel_failure(channel)?;
        audit("ssh-session", &self.vm(), &format!("exec denied ({})", self.email()), self.ip());
        Ok(())
    }

    async fn subsystem_request(&mut self, channel: ChannelId, name: &str, s: &mut Session) -> Result<(), Self::Error> {
        s.channel_failure(channel)?;
        let what = if name == "sftp" { "sftp" } else { "subsystem" };
        audit("ssh-session", &self.vm(), &format!("{what} denied ({})", self.email()), self.ip());
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn x11_request(&mut self, channel: ChannelId, _a: bool, _b: &str, _c: &str, _d: u32, s: &mut Session) -> Result<(), Self::Error> {
        s.channel_failure(channel)?;
        Ok(())
    }
}

/// Node that hosts `vm`: the only one in single-node mode, else the first
/// that knows the domain.
async fn locate_hv(vm: &str) -> Option<Hv> {
    let nodes = crate::hv::hvs();
    if nodes.len() <= 1 {
        return nodes.into_iter().next();
    }
    for n in nodes {
        let cmd = virsh_cmd(&n, &["domuuid", vm]);
        if run_timeout(&cmd, Duration::from_secs(15)).await.ok() {
            return Some(n);
        }
    }
    None
}

/// Is the console still allowed? Key still registered to an active
/// account that still owns the VM.
fn still_allowed(vm: &str, key: &str, user_id: &str) -> bool {
    decide_db(vm, key).is_ok_and(|u| u.id == user_id)
}

/// DHCP-leased IPv4 of `vm` on `hv`. Only the `lease` source: it comes from
/// libvirt's dnsmasq (MAC → address it handed out), while `agent` and `arp`
/// report whatever the guest claims (it could name another VM or the
/// hypervisor's loopback).
async fn guest_ipv4(hv: &Hv, vm: &str) -> Option<Ipv4Addr> {
    let cmd = virsh_cmd(hv, &["domifaddr", vm, "--source", "lease"]);
    let o = run_timeout(&cmd, Duration::from_secs(15)).await;
    if !o.ok() {
        return None;
    }
    parse_domifaddr_v4(&o.out)
}

/// Byte pipe to `ip:port` as seen from the node: `ssh -W` through the node
/// (remote mode), or a direct TCP connect (local libvirtd).
enum Pipe {
    Proc(tokio::process::Child),
    Tcp(tokio::net::TcpStream),
}

async fn open_pipe(hv: &Hv, ip: Ipv4Addr, port: u16) -> Result<Pipe, String> {
    if !hv.remote {
        return match tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect((ip, port))).await {
            Ok(Ok(s)) => {
                let _ = s.set_nodelay(true);
                Ok(Pipe::Tcp(s))
            }
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("timeout".into()),
        };
    }
    if hv.ssh.is_empty() {
        return Err("REMOTE_SSH not configured".into());
    }
    let mut a = crate::exec::ssh_base(hv);
    a.extend(["-o".into(), "ExitOnForwardFailure=yes".into(), "-W".into(), format!("{ip}:{port}"), hv.ssh.clone()]);
    tokio::process::Command::new(&a[0])
        .args(&a[1..])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map(Pipe::Proc)
        .map_err(|e| e.to_string())
}

/// One `direct-tcpip` request of an authenticated connection.
struct Tunnel {
    host: String,
    port: u16,
    vm: String,
    user: SshUser,
    key: String,
    ip: String,
}

async fn run_jump_tunnel(ch: Channel<Msg>, reply: ChannelOpenHandle, t: Tunnel) {
    let Tunnel { host, port, vm, user, key, ip } = t;
    let ipo = Some(ip.as_str());
    let refuse = |why: &str| audit("ssh-tunnel", &vm, &format!("refused {host}:{port}: {why} ({})", user.email), ipo);
    let Some(hv) = locate_hv(&vm).await else {
        refuse("VM not found on any hypervisor");
        reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
        return;
    };
    let Some(gip) = guest_ipv4(&hv, &vm).await else {
        refuse("no DHCP lease (VM stopped, or not on a libvirt DHCP network)");
        reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
        return;
    };
    if !jump_target_ok(&host, &vm, gip) {
        refuse(&format!("not this VM (its address is {gip})"));
        reply.reject(russh::ChannelOpenFailure::AdministrativelyProhibited).await;
        return;
    }
    let pipe = match open_pipe(&hv, gip, port).await {
        Ok(p) => p,
        Err(e) => {
            refuse(&format!("cannot reach {gip}:{port}: {e}"));
            reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
            return;
        }
    };
    reply.accept().await;
    audit("ssh-tunnel", &vm, &format!("open {gip}:{port} ({})", user.email), ipo);
    notify("ssh.tunnel", serde_json::json!({ "vm": vm, "email": user.email, "ip": ip, "target": format!("{gip}:{port}") }));

    let mut chs = ch.into_stream();
    let (mut child, mut tcp, mut io) = (None, None, None);
    match pipe {
        Pipe::Tcp(s) => tcp = Some(s),
        Pipe::Proc(mut c) => {
            let (Some(o), Some(i)) = (c.stdout.take(), c.stdin.take()) else { return };
            io = Some(tokio::io::join(o, i));
            child = Some(c);
        }
    }
    let copy = async {
        match (tcp.as_mut(), io.as_mut()) {
            (Some(s), _) => tokio::io::copy_bidirectional(&mut chs, s).await,
            (None, Some(p)) => tokio::io::copy_bidirectional(&mut chs, p).await,
            _ => Ok((0, 0)),
        }
    };
    tokio::pin!(copy);
    let mut tick = tokio::time::interval(RECHECK_EVERY);
    tick.tick().await;
    let how = loop {
        tokio::select! {
            r = &mut copy => break match r {
                Ok((up, down)) => format!("closed ({up} B up, {down} B down)"),
                Err(e) => format!("closed ({e})"),
            },
            _ = tick.tick() => {
                let (vm2, key2, uid) = (vm.clone(), key.clone(), user.id.clone());
                let ok = tokio::task::spawn_blocking(move || still_allowed(&vm2, &key2, &uid)).await.unwrap_or(true);
                if !ok {
                    break "closed: access revoked".to_string();
                }
            },
        }
    };
    let mut err = String::new();
    if let Some(mut c) = child {
        let _ = c.start_kill();
        if let Some(mut e) = c.stderr.take() {
            let _ = tokio::time::timeout(Duration::from_secs(1), e.read_to_string(&mut err)).await;
        }
        let _ = c.wait().await;
    }
    let extra = err.trim().lines().last().map(|l| format!(" - {l}")).unwrap_or_default();
    audit("ssh-tunnel", &vm, &format!("{gip}:{port} {how}{extra} ({})", user.email), ipo);
}

#[derive(Debug, PartialEq, Eq)]
enum End {
    Client,
    Process,
    Revoked,
}

async fn run_serial_bridge(ch: Channel<Msg>, vm: String, user: SshUser, key: String, ip: String) {
    let ipo = Some(ip.as_str());
    let (mut rd, wr) = ch.split();
    let say = |s: String| bytes::Bytes::from(s.into_bytes());
    let Some(hv) = locate_hv(&vm).await else {
        let _ = wr.data_bytes(say("\r\n[VM not found on any hypervisor]\r\n".into())).await;
        let _ = wr.exit_status(1).await;
        let _ = wr.close().await;
        audit("ssh-session", &vm, &format!("VM not found ({})", user.email), ipo);
        return;
    };
    let mut proc = match SerialProc::spawn(&serial_console_cmd(&hv, &vm)) {
        Ok(p) => p,
        Err(e) => {
            let _ = wr.data_bytes(say(format!("\r\n[cannot start virsh console: {e}]\r\n"))).await;
            let _ = wr.exit_status(1).await;
            let _ = wr.close().await;
            audit("ssh-session", &vm, &format!("spawn failed ({}): {e}", user.email), ipo);
            return;
        }
    };
    audit("ssh-session", &vm, &format!("console opened ({})", user.email), ipo);
    notify("ssh.session", serde_json::json!({ "vm": vm, "email": user.email, "ip": ip }));
    let _ = wr.data_bytes(say(banner(&vm))).await;

    let mut buf = vec![0u8; 16 * 1024];
    let mut tick = tokio::time::interval(RECHECK_EVERY);
    tick.tick().await;
    let end = loop {
        tokio::select! {
            m = rd.wait() => match m {
                Some(ChannelMsg::Data { data }) => { let _ = proc.write(&data).await; }
                Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break End::Client,
                _ => {}
            },
            r = proc.stdout.read(&mut buf) => match r {
                Ok(0) | Err(_) => break End::Process,
                Ok(n) => {
                    if wr.data_bytes(bytes::Bytes::copy_from_slice(&buf[..n])).await.is_err() {
                        break End::Client;
                    }
                }
            },
            _ = tick.tick() => {
                let (vm2, key2, uid) = (vm.clone(), key.clone(), user.id.clone());
                let ok = tokio::task::spawn_blocking(move || still_allowed(&vm2, &key2, &uid)).await.unwrap_or(true);
                if !ok {
                    break End::Revoked;
                }
            },
        }
    };
    match end {
        End::Client | End::Revoked => {
            if end == End::Revoked {
                let _ = wr.data_bytes(say("\r\n[access revoked - console closed]\r\n".into())).await;
                audit("ssh-session", &vm, &format!("access revoked ({})", user.email), ipo);
            }
            proc.detach().await;
            audit("ssh-session", &vm, &format!("console closed ({})", user.email), ipo);
            let _ = wr.exit_status(0).await;
        }
        End::Process => {
            let (code, err) = proc.finish().await;
            if let Some(m) = end_message(code, &err) {
                let _ = wr.data_bytes(say(m)).await;
            }
            audit("ssh-session", &vm, &format!("console closed exit={code} ({})", user.email), ipo);
            let _ = wr.exit_status(code.max(0) as u32).await;
        }
    }
    let _ = wr.eof().await;
    let _ = wr.close().await;
}

/// Bind SERIAL_SSH_HOST:SERIAL_SSH_PORT and serve forever (logs and returns
/// on configuration errors).
pub async fn start() {
    let c = cfg();
    if c.serial_ssh_port == 0 {
        return;
    }
    let kf = &c.serial_ssh_host_key_file;
    if kf.is_empty() || !std::path::Path::new(kf).exists() {
        tracing::error!(
            "[ssh-serial] SERIAL_SSH_PORT={} but host key missing ({}) - SSH proxy disabled",
            c.serial_ssh_port,
            if kf.is_empty() { "not configured" } else { kf.as_str() }
        );
        return;
    }
    let key = match russh::keys::load_secret_key(kf, None) {
        Ok(k) => k,
        Err(e) => {
            tracing::error!("[ssh-serial] cannot load host key {kf}: {e} - SSH proxy disabled");
            return;
        }
    };
    let config = russh::server::Config {
        server_id: russh::SshId::Standard("SSH-2.0-KisaVM-serial".into()),
        methods: pubkey_only(),
        keys: vec![key],
        auth_rejection_time: Duration::from_millis(500),
        auth_rejection_time_initial: Some(Duration::ZERO),
        max_auth_attempts: 10,
        // A console may legitimately stay idle: no inactivity kill, but
        // keepalives detect dead peers.
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        nodelay: true,
        ..Default::default()
    };
    let listener = match tokio::net::TcpListener::bind((c.serial_ssh_host.as_str(), c.serial_ssh_port)).await {
        Ok(l) => l,
        Err(e) => {
            tracing::error!("[ssh-serial] listener error: {e}");
            return;
        }
    };
    tracing::info!("[ssh-serial] SSH proxy on {}:{} (SSH user = VM uuid, pubkey only; -J jump to the guest sshd, or serial console)", c.serial_ssh_host, c.serial_ssh_port);
    if let Err(e) = SerialServer.run_on_socket(Arc::new(config), &listener).await {
        tracing::error!("[ssh-serial] listener error: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const U: &str = "123e4567-e89b-42d3-a456-426614174000";

    fn su(id: &str) -> SshUser {
        SshUser { id: id.into(), email: format!("{id}@x") }
    }

    #[test]
    fn uuid_check() {
        assert!(is_uuid(U));
        assert!(is_uuid(&U.to_uppercase()));
        assert!(!is_uuid("testvm"));
        assert!(!is_uuid("123e4567e89b42d3a456426614174000"));
        assert!(!is_uuid("123e4567-e89b-42d3-a456-42661417400g"));
    }

    #[test]
    fn auth_decisions() {
        assert_eq!(decide(U, Some(su("u1")), Some("u1".into())), Ok(su("u1")));
        assert_eq!(decide("testvm", Some(su("u1")), Some("u1".into())).unwrap_err(), "rejected (VM UUID required, not display name)");
        // Unknown key / disabled account (find_user_by_ssh_key returns active only).
        assert_eq!(decide(U, None, Some("u1".into())).unwrap_err(), "rejected (unknown key or disabled account)");
        // VM re-assigned to someone else, or unassigned.
        assert_eq!(decide(U, Some(su("u1")), Some("u2".into())).unwrap_err(), "rejected (u1@x not assigned)");
        assert!(decide(U, Some(su("u1")), None).is_err());
    }

    #[test]
    fn ban_policy() {
        let mut b = BanTable::default();
        for _ in 0..9 {
            b.fail("1.1.1.1", 0);
        }
        assert!(!b.banned("1.1.1.1", 0));
        b.fail("1.1.1.1", 0);
        assert!(b.banned("1.1.1.1", 1));
        assert!(!b.banned("1.1.1.1", 5 * 60_000 + 1));
        // Window reset after a minute.
        b.fail("2.2.2.2", 0);
        for _ in 0..9 {
            b.fail("2.2.2.2", 61_000);
        }
        assert!(!b.banned("2.2.2.2", 61_000));
        b.ok("2.2.2.2");
        assert!(!b.banned("2.2.2.2", 61_000));
        // Pruning: stale entries do not accumulate.
        let mut p = BanTable::default();
        for i in 0..10_002 {
            p.fail(&format!("ip{i}"), 0);
        }
        p.fail("late", 10 * 60_000);
        assert!(p.len() < 100);
    }

    #[test]
    fn domifaddr_parsing() {
        let out = " Name       MAC address          Protocol     Address\n\
-------------------------------------------------------------------------------\n \
vnet3      52:54:00:12:34:56    ipv6         fe80::1/64\n \
-          -                    ipv4         192.168.122.45/24\n";
        assert_eq!(parse_domifaddr_v4(out), Some(Ipv4Addr::new(192, 168, 122, 45)));
        assert_eq!(parse_domifaddr_v4(" vnet0 52:54:00:aa:bb:cc ipv4 10.0.0.9/24\n"), Some(Ipv4Addr::new(10, 0, 0, 9)));
        // Nothing leased, or only unusable addresses.
        assert_eq!(parse_domifaddr_v4(" Name MAC address Protocol Address\n----\n"), None);
        assert_eq!(parse_domifaddr_v4(" vnet0 m ipv4 127.0.0.1/8\n - - ipv4 169.254.1.1/16\n - - ipv4 0.0.0.0/0\n"), None);
        assert_eq!(parse_domifaddr_v4(" vnet0 m ipv4 127.0.0.1/8\n - - ipv4 10.1.2.3/24\n"), Some(Ipv4Addr::new(10, 1, 2, 3)));
    }

    #[test]
    fn jump_targets() {
        let ip = Ipv4Addr::new(192, 168, 122, 45);
        assert!(jump_target_ok(U, U, ip));
        assert!(jump_target_ok(&U.to_uppercase(), U, ip));
        assert!(jump_target_ok("192.168.122.45", U, ip));
        assert!(!jump_target_ok("192.168.122.46", U, ip));
        assert!(!jump_target_ok("123e4567-e89b-42d3-a456-426614174001", U, ip));
        assert!(!jump_target_ok("localhost", U, ip));
        assert!(!jump_target_ok("127.0.0.1", U, ip));
        assert!(!jump_target_ok("", U, ip));
    }

    #[test]
    fn banner_text() {
        let b = banner(U);
        assert!(b.starts_with(&format!("VM-serial-proxy {U} - serial console")));
        assert!(b.contains("\r\n exit = log out of the guest"));
        assert!(b.contains("detach (guest stays logged in).)\r\n"));
        assert!(b.ends_with(&format!("ssh -J {U}@<this proxy> <user>@{U}\r\n")));
    }

    #[test]
    fn key_blob_matches_openssh_line() {
        let k = russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
        let pubk = k.public_key();
        let line = pubk.to_openssh().unwrap();
        assert_eq!(key_b64(pubk).unwrap(), line.split(' ').nth(1).unwrap());
        assert!(key_b64(pubk).unwrap().starts_with("AAAAC3NzaC1lZDI1NTE5"));
    }
}
