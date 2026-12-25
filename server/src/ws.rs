//! WebSocket sessions (port of `src/ws.ts` + the `websocket` handlers of
//! `src/app.ts`): VNC/SPICE byte bridge, serial console, per-VM stats push,
//! global live channel.
//!
//! Every session is a `tokio::select!` between "the client went away" and
//! the work loop, so a closed socket stops the loop immediately and drops
//! (kills) any child process. Differences with the TS are bug fixes listed
//!.

use crate::db::{udb, vm_id_of};
use crate::exec::{run_timeout, serial_console_cmd, virsh_cmd};
use crate::parse::{parse_dommemstat, parse_domstats};
use crate::tickets::{ConsoleTarget, LiveTicket};
use crate::types::{Hv, Role};
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use bytes::Bytes;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// A client that does not drain a frame for this long is considered dead
/// (the TS queued without limit for a stalled browser).
pub const SEND_TIMEOUT: Duration = Duration::from_secs(30);
/// TCP connect limit of the console bridge.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const STATS_EVERY: Duration = Duration::from_secs(2);
const LIVE_EVERY: Duration = Duration::from_secs(5);
const STATS_CMD_TIMEOUT: Duration = Duration::from_secs(15);
/// Escape key of `virsh console` (Ctrl+]): clean detach.
pub const VIRSH_ESCAPE: u8 = 0x1d;

/// Send one frame, false when the peer is gone or stalled.
pub async fn send_to<S: Sink<Message> + Unpin>(tx: &mut S, m: Message) -> bool {
    matches!(tokio::time::timeout(SEND_TIMEOUT, tx.send(m)).await, Ok(Ok(())))
}

async fn close_with<S: Sink<Message> + Unpin>(tx: &mut S, code: Option<(u16, &str)>) {
    let frame = code.map(|(c, r)| CloseFrame { code: c, reason: r.into() });
    let _ = tokio::time::timeout(Duration::from_secs(2), tx.send(Message::Close(frame))).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), tx.close()).await;
}

/// Payload bytes of a data frame (text or binary); None for control frames.
fn data_of(m: Message) -> Option<Bytes> {
    match m {
        Message::Binary(b) => Some(b),
        Message::Text(t) => Some(Bytes::copy_from_slice(t.as_str().as_bytes())),
        _ => None,
    }
}

/// Resolves when the client closes (close frame, error or end of stream);
/// data frames are ignored.
async fn until_closed<R, E>(rx: &mut R)
where
    R: Stream<Item = Result<Message, E>> + Unpin,
{
    while let Some(Ok(m)) = rx.next().await {
        if matches!(m, Message::Close(_)) {
            return;
        }
    }
}

// ---------------------------------------------------------------- VNC / SPICE

/// Console target sanity (the ticket is server-minted from the domain XML,
/// but never dial port 0 / an empty host).
pub fn valid_target(t: &ConsoleTarget) -> bool {
    t.port != 0 && !t.host.trim().is_empty() && !t.host.contains(['/', ' ', '\0'])
}

pub async fn connect_target(t: &ConsoleTarget) -> std::io::Result<TcpStream> {
    if !valid_target(t) {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid console target"));
    }
    let host = t.host.trim_start_matches('[').trim_end_matches(']');
    let s = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host, t.port)))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "connect timeout"))??;
    let _ = s.set_nodelay(true);
    Ok(s)
}

/// Pure byte relay WS ↔ stream (TCP socket, or the stdio of `ssh -W`)
/// until either side ends. Backpressure: one frame/read in flight per
/// direction (a slow browser slows the stream read, a slow VNC server slows
/// the WS read) - nothing is buffered unbounded.
pub async fn relay<Tx, Rx, E, S>(ws_tx: &mut Tx, ws_rx: &mut Rx, stream: S, mut filter: Option<RfbViewOnly>)
where
    Tx: Sink<Message> + Unpin,
    Rx: Stream<Item = Result<Message, E>> + Unpin,
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut rd, mut wr) = tokio::io::split(stream);
    let up = async {
        while let Some(Ok(m)) = ws_rx.next().await {
            if matches!(m, Message::Close(_)) {
                break;
            }
            let Some(mut data) = data_of(m) else { continue };
            if let Some(f) = filter.as_mut() {
                // A message the filter does not know ends the session:
                // forwarding bytes it cannot frame would let input through.
                let Some(kept) = f.push(&data) else { break };
                data = Bytes::from(kept);
                if data.is_empty() {
                    continue;
                }
            }
            // write_all, never a partial write that silently drops the rest.
            if wr.write_all(&data).await.is_err() {
                break;
            }
        }
        let _ = wr.shutdown().await;
    };
    let down = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match rd.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if !send_to(ws_tx, Message::Binary(Bytes::copy_from_slice(&buf[..n]))).await {
                        break;
                    }
                }
            }
        }
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
    }
}

/// `/websockify?token=` session.
pub async fn vnc_bridge(socket: WebSocket, t: ConsoleTarget) {
    let (mut tx, mut rx) = socket.split();
    let filter = t.view_only.then(RfbViewOnly::default);
    // connect BEFORE reading the client: frames sent right after
    // `open` (SPICE link message) wait in the socket instead of being
    // dropped while the TCP connection is still pending.
    if let Some(hv) = t.via.as_ref().filter(|h| h.remote) {
        // Remote node: through `ssh -W` on the node (same key, known_hosts
        // and ControlMaster as virsh), the console never on the network.
        let mut child = match ssh_w(hv, &t) {
            Ok(c) => c,
            Err(_) => {
                close_with(&mut tx, Some((1011, "tunnel failed"))).await;
                return;
            }
        };
        let (Some(out), Some(inp)) = (child.stdout.take(), child.stdin.take()) else {
            close_with(&mut tx, Some((1011, "tunnel failed"))).await;
            return;
        };
        let revoked = tokio::select! {
            _ = relay(&mut tx, &mut rx, tokio::io::join(out, inp), filter) => false,
            _ = t.grant.revoked() => true,
        };
        let _ = child.start_kill();
        let _ = child.wait().await;
        close_with(&mut tx, revoked.then_some(REVOKED)).await;
        return;
    }
    let tcp = match connect_target(&t).await {
        Ok(s) => s,
        Err(_) => {
            close_with(&mut tx, Some((1011, "tcp failed"))).await;
            return;
        }
    };
    let revoked = tokio::select! {
        _ = relay(&mut tx, &mut rx, tcp, filter) => false,
        _ = t.grant.revoked() => true,
    };
    close_with(&mut tx, revoked.then_some(REVOKED)).await;
}

/// Close frame of a session whose account or VM assignment changed.
const REVOKED: (u16, &str) = (4003, "access revoked");

/// Client→server RFB stream of a view-only session: framebuffer requests,
/// pixel format, encodings, fences and continuous updates go through; key,
/// pointer, clipboard, QEMU extended key, desktop resize and XVP (power)
/// messages are dropped. Anything unknown → None (the bridge closes).
#[derive(Debug, Default)]
pub struct RfbViewOnly {
    stage: RfbStage,
    buf: Vec<u8>,
}

#[derive(Debug, Default, PartialEq)]
enum RfbStage {
    #[default]
    Version,
    /// RFB 3.7+: the client picks a security type (1 byte).
    SecurityType,
    /// VNC authentication response (16 bytes).
    VncAuth,
    ClientInit,
    Messages,
}

impl RfbViewOnly {
    /// Bytes to forward for this chunk (complete messages only).
    pub fn push(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        self.buf.extend_from_slice(data);
        if self.buf.len() > 1 << 20 {
            return None;
        }
        let mut out = Vec::new();
        loop {
            let b = &self.buf;
            let need: usize = match self.stage {
                RfbStage::Version => 12,
                RfbStage::SecurityType => 1,
                RfbStage::VncAuth => 16,
                RfbStage::ClientInit => 1,
                RfbStage::Messages => match rfb_client_msg_len(b)? {
                    Some(n) => n,
                    None => return Some(out),
                },
            };
            if b.len() < need {
                return Some(out);
            }
            let msg: Vec<u8> = self.buf.drain(..need).collect();
            let keep = match self.stage {
                RfbStage::Version => {
                    // "RFB 003.003\n": no security choice from the client.
                    if !msg.starts_with(b"RFB 003.") {
                        return None;
                    }
                    self.stage = if &msg[8..11] == b"003" { RfbStage::ClientInit } else { RfbStage::SecurityType };
                    true
                }
                RfbStage::SecurityType => {
                    self.stage = match msg[0] {
                        1 => RfbStage::ClientInit,
                        2 => RfbStage::VncAuth,
                        _ => return None,
                    };
                    true
                }
                RfbStage::VncAuth => {
                    self.stage = RfbStage::ClientInit;
                    true
                }
                RfbStage::ClientInit => {
                    self.stage = RfbStage::Messages;
                    true
                }
                // 4 key, 5 pointer, 6 clipboard, 250 XVP, 251 desktop size,
                // 255/0 QEMU extended key event.
                RfbStage::Messages => !matches!(msg[0], 4 | 5 | 6 | 250 | 251) && !(msg[0] == 255 && msg[1] == 0),
            };
            if keep {
                out.extend_from_slice(&msg);
            }
        }
    }
}

/// Length of the client message at the head of `b`: Some(None) = need more
/// bytes, None = unknown message.
fn rfb_client_msg_len(b: &[u8]) -> Option<Option<usize>> {
    let Some(&t) = b.first() else { return Some(None) };
    let at = |i: usize| b.get(i).copied();
    let be16 = |i: usize| Some(u16::from_be_bytes([at(i)?, at(i + 1)?]) as usize);
    let be32 = |i: usize| Some(u32::from_be_bytes([at(i)?, at(i + 1)?, at(i + 2)?, at(i + 3)?]));
    Some(match t {
        0 => Some(20),
        2 => be16(2).map(|n| 4 + 4 * n),
        3 => Some(10),
        4 => Some(8),
        5 => Some(6),
        // Extended clipboard: a negative length is its absolute value.
        6 => match be32(4) {
            Some(l) => {
                let l = (l as i32).unsigned_abs() as usize;
                if l > 1 << 20 {
                    return None;
                }
                Some(8 + l)
            }
            None => None,
        },
        150 => Some(10),
        248 => at(8).map(|l| 9 + l as usize),
        250 => Some(4),
        251 => at(6).map(|n| 8 + 16 * n as usize),
        255 => match at(1) {
            None => None,
            Some(0) => Some(12),
            Some(1) => match be16(2) {
                None => None,
                Some(0 | 1) => Some(4),
                Some(2) => Some(10),
                Some(_) => return None,
            },
            Some(_) => return None,
        },
        _ => return None,
    })
}

/// `ssh -W host:port <node>`: a byte pipe to the console as seen from the node.
pub fn ssh_w(hv: &crate::types::Hv, t: &ConsoleTarget) -> std::io::Result<tokio::process::Child> {
    if !valid_target(t) || hv.ssh.is_empty() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid console target"));
    }
    let a = ssh_w_args(hv, t);
    tokio::process::Command::new(&a[0])
        .args(&a[1..])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
}

/// argv of [`ssh_w`] (`[v6]:port` bracketed for `-W`).
pub fn ssh_w_args(hv: &crate::types::Hv, t: &ConsoleTarget) -> Vec<String> {
    let host = t.host.trim_start_matches('[').trim_end_matches(']');
    let hostport = if host.contains(':') { format!("[{host}]:{}", t.port) } else { format!("{host}:{}", t.port) };
    let mut a = crate::exec::ssh_base(hv);
    a.extend(["-o".into(), "ExitOnForwardFailure=yes".into(), "-W".into(), hostport, hv.ssh.clone()]);
    a
}

// ---------------------------------------------------------------- serial

/// Incremental UTF-8 decoder (TS `TextDecoder` with `stream: true`): a
/// multi-byte character split across reads is never mangled.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, data: &[u8]) -> String {
        self.pending.extend_from_slice(data);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    return out;
                }
                Err(e) => {
                    let ok = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.pending[..ok]).unwrap_or(""));
                    match e.error_len() {
                        // Incomplete trailing sequence: keep it for the next read.
                        None => {
                            self.pending.drain(..ok);
                            return out;
                        }
                        Some(bad) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..ok + bad);
                        }
                    }
                }
            }
        }
    }
}

/// `script -qec 'virsh console --force <vm>' /dev/null` child with piped
/// stdio. Dropping it kills the child (`kill_on_drop`).
pub struct SerialProc {
    child: Child,
    pub stdin: Option<ChildStdin>,
    pub stdout: ChildStdout,
    stderr: Option<tokio::task::JoinHandle<String>>,
}

impl SerialProc {
    pub fn spawn(cmd: &[String]) -> std::io::Result<SerialProc> {
        let (prog, args) = cmd.split_first().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "empty command"))?;
        let mut child = Command::new(prog)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("no stdout"))?;
        let stderr = child.stderr.take().map(|mut e| {
            tokio::spawn(async move {
                // Bounded: a chatty stderr cannot grow memory.
                let mut buf = Vec::new();
                let _ = (&mut e).take(16 * 1024).read_to_end(&mut buf).await;
                let mut sink = [0u8; 4096];
                while matches!(e.read(&mut sink).await, Ok(n) if n > 0) {}
                String::from_utf8_lossy(&buf).into_owned()
            })
        });
        Ok(SerialProc { child, stdin, stdout, stderr })
    }

    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        self.child.id()
    }

    pub async fn write(&mut self, data: &[u8]) -> bool {
        match self.stdin.as_mut() {
            Some(s) => s.write_all(data).await.is_ok() && s.flush().await.is_ok(),
            None => false,
        }
    }

    /// Clean detach then guaranteed termination + reap (no zombie, no
    /// orphan holding the console): Ctrl+] → 500 ms → SIGTERM → 1 s → SIGKILL.
    pub async fn detach(mut self) {
        let _ = self.write(&[VIRSH_ESCAPE]).await;
        if tokio::time::timeout(Duration::from_millis(500), self.child.wait()).await.is_ok() {
            return;
        }
        self.terminate().await;
    }

    /// SIGTERM → 1 s → SIGKILL, reaped (no escape key: a shell would just
    /// receive `^]`).
    pub async fn terminate(mut self) {
        if let Some(pid) = self.child.id() {
            // SAFETY: plain kill(2) on our own, not yet reaped, child pid.
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGTERM);
            }
        }
        if tokio::time::timeout(Duration::from_secs(1), self.child.wait()).await.is_ok() {
            return;
        }
        let _ = self.child.start_kill();
        let _ = self.child.wait().await;
    }

    /// The console ended on its own: exit code (−1 = signal/unknown) + stderr.
    pub async fn finish(mut self) -> (i32, String) {
        self.stdin.take();
        let code = match tokio::time::timeout(Duration::from_secs(5), self.child.wait()).await {
            Ok(Ok(st)) => st.code().unwrap_or(-1),
            _ => {
                let _ = self.child.start_kill();
                let _ = self.child.wait().await;
                -1
            }
        };
        let err = match self.stderr.take() {
            Some(h) => tokio::time::timeout(Duration::from_secs(2), h).await.ok().and_then(Result::ok).unwrap_or_default(),
            None => String::new(),
        };
        (code, err)
    }
}

/// Message shown when the console ended by itself (same text as the TS).
pub fn end_message(code: i32, err: &str) -> Option<String> {
    let e = err.trim();
    if !e.is_empty() {
        let first: Vec<&str> = e.split('\n').take(3).collect();
        Some(format!("\r\n[virsh console: {}]\r\n", first.join(" | ")))
    } else if code != 0 {
        Some(format!("\r\n[console closed (exit {code}) - Ctrl+] to detach]\r\n"))
    } else {
        None
    }
}

/// How a relay between a client and a serial process ended.
#[derive(Debug, PartialEq, Eq)]
pub enum SerialEnd {
    /// Client went away (or stalled): detach + kill.
    Client,
    /// The console process closed its output.
    Process,
}

/// `/ws/serial` session (`name` = VM uuid or display name).
pub async fn serial(socket: WebSocket, name: String, hv: Hv, grant: crate::tickets::Grant) {
    let (mut tx, mut rx) = socket.split();
    let vm = vm_id_of(&name);
    let mut proc = match SerialProc::spawn(&serial_console_cmd(&hv, &vm)) {
        Ok(p) => p,
        Err(e) => {
            let _ = send_to(&mut tx, Message::Text(format!("\r\n[cannot start virsh console: {e}]\r\n").into())).await;
            close_with(&mut tx, None).await;
            return;
        }
    };
    let end = tokio::select! {
        e = serial_relay(&mut tx, &mut rx, &mut proc) => Some(e),
        _ = grant.revoked() => None,
    };
    let Some(end) = end else {
        proc.detach().await;
        let _ = send_to(&mut tx, Message::Text("\r\n[access revoked]\r\n".into())).await;
        close_with(&mut tx, Some(REVOKED)).await;
        return;
    };
    match end {
        SerialEnd::Client => proc.detach().await,
        SerialEnd::Process => {
            let (code, err) = proc.finish().await;
            if let Some(m) = end_message(code, &err) {
                let _ = send_to(&mut tx, Message::Text(m.into())).await;
            }
        }
    }
    close_with(&mut tx, None).await;
}

/// Message shown when a container shell ended by itself.
pub fn shell_end_message(code: i32, err: &str) -> Option<String> {
    let e = err.trim();
    if !e.is_empty() {
        let first: Vec<&str> = e.split('\n').take(3).collect();
        Some(format!("\r\n[incus exec: {}]\r\n", first.join(" | ")))
    } else if code != 0 {
        Some(format!("\r\n[shell closed (exit {code})]\r\n"))
    } else {
        Some("\r\n[shell closed]\r\n".into())
    }
}

/// `/ws/ct-shell` session (`id` = Incus instance name): `incus exec` on a
/// PTY owned by the server, sized and resized by the browser terminal
/// (control frames, see `pty::parse_resize`), hung up when the socket closes.
pub async fn ct_shell(socket: WebSocket, id: String, hv: Hv, grant: crate::tickets::Grant) {
    use crate::pty::{DEFAULT_COLS, DEFAULT_ROWS, PtyProc, parse_resize};
    let (mut tx, mut rx) = socket.split();
    let disp = crate::db::vm_disp(&id);
    let mut proc = match PtyProc::spawn(&crate::incus::shell_cmd(&hv, &id), DEFAULT_COLS, DEFAULT_ROWS) {
        Ok(p) => p,
        Err(e) => {
            let _ = send_to(&mut tx, Message::Text(format!("\r\n[cannot start incus exec: {e}]\r\n").into())).await;
            close_with(&mut tx, None).await;
            return;
        }
    };
    let banner = format!("[KisaVM - shell of container {disp} ({id}) - close the terminal to end the session]\r\n");
    if !send_to(&mut tx, Message::Text(banner.into())).await {
        proc.terminate().await;
        return;
    }
    let mut dec = Utf8Stream::default();
    let mut buf = vec![0u8; 16 * 1024];
    let revoked = grant.revoked();
    tokio::pin!(revoked);
    let client_left = loop {
        tokio::select! {
            _ = &mut revoked => {
                let _ = send_to(&mut tx, Message::Text("\r\n[access revoked]\r\n".into())).await;
                break true;
            }
            m = rx.next() => match m {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break true,
                Some(Ok(Message::Text(t))) => {
                    if let Some((c, r)) = parse_resize(t.as_str()) {
                        let _ = proc.resize(c, r);
                    } else if proc.write(t.as_str().as_bytes()).await.is_err() {
                        break false;
                    }
                }
                Some(Ok(Message::Binary(b))) => {
                    if proc.write(&b).await.is_err() {
                        break false;
                    }
                }
                Some(Ok(_)) => {}
            },
            r = proc.reader.read(&mut buf) => match r {
                // EIO = every process on the terminal is gone.
                Ok(0) | Err(_) => break false,
                Ok(n) => {
                    let s = dec.push(&buf[..n]);
                    if !s.is_empty() && !send_to(&mut tx, Message::Text(s.into())).await {
                        break true;
                    }
                }
            },
        }
    };
    if client_left {
        proc.terminate().await;
    } else {
        let code = proc.finish().await;
        if let Some(m) = shell_end_message(code, "") {
            let _ = send_to(&mut tx, Message::Text(m.into())).await;
        }
    }
    close_with(&mut tx, None).await;
}

/// Both directions between a WS and the console process (text frames out,
/// like the TS; text or binary frames in).
pub async fn serial_relay<Tx, Rx, E>(tx: &mut Tx, rx: &mut Rx, proc: &mut SerialProc) -> SerialEnd
where
    Tx: Sink<Message> + Unpin,
    Rx: Stream<Item = Result<Message, E>> + Unpin,
{
    let mut dec = Utf8Stream::default();
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        tokio::select! {
            m = rx.next() => match m {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return SerialEnd::Client,
                Some(Ok(m)) => {
                    if let Some(d) = data_of(m) {
                        let _ = proc.write(&d).await;
                    }
                }
            },
            r = proc.stdout.read(&mut buf) => match r {
                Ok(0) | Err(_) => return SerialEnd::Process,
                Ok(n) => {
                    let s = dec.push(&buf[..n]);
                    if !s.is_empty() && !send_to(tx, Message::Text(s.into())).await {
                        return SerialEnd::Client;
                    }
                }
            },
        }
    }
}

// ---------------------------------------------------------------- stats

/// One `/ws/stats` frame (same JSON as the TS).
pub async fn stats_frame(hv: &Hv, vm: &str) -> String {
    let c1 = virsh_cmd(hv, &["domstats", vm, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"]);
    let c2 = virsh_cmd(hv, &["dommemstat", vm]);
    let (ds, mm) = tokio::join!(run_timeout(&c1, STATS_CMD_TIMEOUT), run_timeout(&c2, STATS_CMD_TIMEOUT));
    let v = if ds.ok() {
        let st = parse_domstats(&ds.out);
        crate::metrics::ensure_guest_mem_stats(hv, vm, &st);
        serde_json::json!({ "ok": true, "t": crate::tickets::now_ms(), "stats": st, "mem": parse_dommemstat(&mm.out) })
    } else {
        serde_json::json!({ "ok": false, "error": if ds.err.is_empty() { "domstats failed" } else { ds.err.as_str() } })
    };
    v.to_string()
}

/// `/ws/stats` session: push every 2 s until the client leaves.
pub async fn stats(socket: WebSocket, name: String, hv: Hv) {
    let (mut tx, mut rx) = socket.split();
    let vm = vm_id_of(&name);
    {
        let producer = async {
            loop {
                let f = stats_frame(&hv, &vm).await;
                if !send_to(&mut tx, Message::Text(f.into())).await {
                    break;
                }
                tokio::time::sleep(STATS_EVERY).await;
            }
        };
        tokio::select! {
            _ = producer => {},
            _ = until_closed(&mut rx) => {},
        }
    }
    close_with(&mut tx, None).await;
}

// ---------------------------------------------------------------- live

/// Which pushes a tick carries: host stats every tick (admin only),
/// inventory every other tick (10 s).
pub fn live_plan(role: Role, n: u64) -> (bool, bool) {
    (role == Role::Admin, n.is_multiple_of(2))
}

/// Account state as seen by the live channel (None = unknown account).
#[derive(Debug, Clone, PartialEq)]
pub struct AccountState {
    pub active: bool,
    pub role: Role,
}

/// may this ticket keep receiving pushes? A `user` ticket needs an
/// account; any account-bound ticket stops when the account is disabled,
/// deleted, or its role changed (the client re-subscribes with a fresh
/// ticket carrying the new role). API-key tickets (no account) stay valid.
pub fn live_allowed(t: &LiveTicket, account: Option<Option<AccountState>>) -> bool {
    match (&t.user_id, account) {
        (None, _) => t.role != Role::User,
        // Accounts DB unavailable: a user ticket cannot be filtered.
        (Some(_), None) => t.role != Role::User,
        (Some(_), Some(None)) => false,
        (Some(_), Some(Some(a))) => a.active && a.role == t.role,
    }
}

fn account_state(user_id: &str) -> Option<Option<AccountState>> {
    let d = udb()?;
    match d.get_user_by_id(user_id) {
        Ok(u) => Some(u.map(|u| AccountState { active: u.is_active(), role: Role::parse_lenient(&u.role) })),
        // DB error: treated like "accounts unavailable".
        Err(_) => None,
    }
}

/// `{type:"vms", ...payload}` (payload keys cannot override `type`).
pub fn vms_frame(payload: serde_json::Value) -> String {
    let mut out = serde_json::Map::new();
    out.insert("type".into(), "vms".into());
    if let serde_json::Value::Object(m) = payload {
        for (k, v) in m {
            out.entry(k).or_insert(v);
        }
    }
    serde_json::Value::Object(out).to_string()
}

/// `/ws/live` session.
pub async fn live(socket: WebSocket, t: LiveTicket) {
    let (mut tx, mut rx) = socket.split();
    let mut reason: Option<(u16, &str)> = None;
    {
        let producer = async {
            let mut n: u64 = 0;
            loop {
                // re-resolve the node every tick; a deleted node ends
                // the channel instead of silently streaming the default one.
                let Some(hv) = crate::hv::hvs().into_iter().find(|h| h.name == t.hv) else {
                    return Some((1008, "hypervisor gone"));
                };
                let account = t.user_id.as_deref().and_then(account_state);
                if !live_allowed(&t, account) {
                    return Some((1008, "session no longer valid"));
                }
                let (host, vms) = live_plan(t.role, n);
                if host {
                    let frame = match crate::host::get_host_stats(&hv).await {
                        Ok(h) => serde_json::json!({ "type": "host", "host": h }),
                        Err(_) => serde_json::json!({ "type": "host", "error": true }),
                    };
                    if !send_to(&mut tx, Message::Text(frame.to_string().into())).await {
                        return None;
                    }
                }
                if vms
                    && let Ok(p) = crate::vms::vms_payload(&hv, t.role, t.user_id.as_deref()).await
                        && !send_to(&mut tx, Message::Text(vms_frame(p).into())).await {
                            return None;
                        }
                n += 1;
                tokio::time::sleep(LIVE_EVERY).await;
            }
        };
        tokio::select! {
            r = producer => reason = r,
            _ = until_closed(&mut rx) => {},
        }
    }
    close_with(&mut tx, reason).await;
}

#[cfg(test)]
mod tests {
    #[test]
    fn view_only_drops_input_keeps_screen_requests() {
        let mut f = RfbViewOnly::default();
        // Handshake RFB 3.8, security None, ClientInit shared.
        let hs = [b"RFB 003.008\n".as_slice(), &[1], &[1]].concat();
        assert_eq!(f.push(&hs).unwrap(), hs);
        let set_enc = [2u8, 0, 0, 2, 0, 0, 0, 7, 0xff, 0xff, 0xff, 0x21];
        let fbur = [3u8, 0, 0, 0, 0, 0, 4, 0, 3, 0];
        let key = [4u8, 1, 0, 0, 0, 0, 0, 0x61];
        let ptr = [5u8, 1, 0, 10, 0, 20];
        let cut = [[6u8, 0, 0, 0, 0, 0, 0, 3].as_slice(), b"abc"].concat();
        let qkey = [255u8, 0, 0, 1, 0, 0, 0, 0x61, 0, 0, 0, 0x1e];
        let xvp = [250u8, 0, 1, 4]; // XVP reboot
        let all = [set_enc.as_slice(), &key, &fbur, &ptr, &cut, &qkey, &xvp, &fbur].concat();
        assert_eq!(f.push(&all).unwrap(), [set_enc.as_slice(), &fbur, &fbur].concat());
        // A message split across frames is held, then forwarded whole.
        assert_eq!(f.push(&fbur[..4]).unwrap(), Vec::<u8>::new());
        assert_eq!(f.push(&fbur[4..]).unwrap(), fbur);
        assert!(f.push(&key[..3]).unwrap().is_empty() && f.push(&key[3..]).unwrap().is_empty(), "split key event dropped too");
        // Unknown message: the session ends, nothing is forwarded blindly.
        assert!(f.push(&[99, 0, 0, 0]).is_none());
    }

    #[test]
    fn view_only_handshake_variants() {
        let mut f = RfbViewOnly::default();
        let hs = [b"RFB 003.003\n".as_slice(), &[0]].concat(); // 3.3: straight to ClientInit
        assert_eq!(f.push(&hs).unwrap(), hs);
        assert!(f.push(&[5, 1, 0, 1, 0, 1]).unwrap().is_empty());
        let mut v = RfbViewOnly::default();
        assert!(v.push(&[b"RFB 003.008\n".as_slice(), &[19]].concat()).is_none(), "VeNCrypt etc.: not framed, refused");
        assert!(RfbViewOnly::default().push(b"GET / HTTP/1.1\r\n").is_none());
    }

    use super::*;
    use futures_util::stream;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    /// Sink half backed by a tokio channel.
    fn sink_of(tx: mpsc::UnboundedSender<Message>) -> impl Sink<Message, Error = ()> + Unpin {
        Box::pin(futures_util::sink::unfold(tx, |tx, m: Message| async move {
            tx.send(m).map_err(|_| ())?;
            Ok::<_, ()>(tx)
        }))
    }

    async fn echo_server() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let (mut r, mut w) = s.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn bridge_relays_binary_and_text_both_ways() {
        let port = echo_server().await;
        let tcp = connect_target(&ConsoleTarget { host: "127.0.0.1".into(), port, via: None, ..Default::default() }).await.unwrap();
        let (otx, mut orx) = mpsc::unbounded_channel();
        let mut sink = sink_of(otx);
        let input = vec![Ok::<_, ()>(Message::Binary(Bytes::from_static(b"RFB 003.008\n"))), Ok(Message::Text("abc".into()))];
        let mut src = stream::iter(input).chain(stream::pending());
        let h = tokio::spawn(async move {
            relay(&mut sink, &mut src, tcp, None).await;
        });
        let mut got = Vec::new();
        while got.len() < 15 {
            match tokio::time::timeout(Duration::from_secs(5), orx.recv()).await.unwrap().unwrap() {
                Message::Binary(b) => got.extend_from_slice(&b),
                m => panic!("unexpected {m:?}"),
            }
        }
        assert_eq!(&got, b"RFB 003.008\nabc");
        h.abort();
    }

    #[tokio::test]
    async fn bridge_ends_when_client_closes() {
        let port = echo_server().await;
        let tcp = connect_target(&ConsoleTarget { host: "127.0.0.1".into(), port, via: None, ..Default::default() }).await.unwrap();
        let (otx, _orx) = mpsc::unbounded_channel();
        let mut sink = sink_of(otx);
        let mut src = stream::iter(vec![Ok::<_, ()>(Message::Close(None))]).chain(stream::pending());
        tokio::time::timeout(Duration::from_secs(5), relay(&mut sink, &mut src, tcp, None)).await.expect("relay must stop on close");
    }

    #[tokio::test]
    async fn bridge_ends_when_tcp_closes() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            drop(s);
        });
        let tcp = connect_target(&ConsoleTarget { host: "127.0.0.1".into(), port, via: None, ..Default::default() }).await.unwrap();
        let (otx, _orx) = mpsc::unbounded_channel();
        let mut sink = sink_of(otx);
        let mut src = stream::pending::<Result<Message, ()>>();
        tokio::time::timeout(Duration::from_secs(5), relay(&mut sink, &mut src, tcp, None)).await.expect("relay must stop on tcp EOF");
    }


    #[test]
    fn console_through_the_node() {
        let hv = crate::types::Hv { id: "n".into(), name: "h2".into(), uri: "qemu+ssh://kisakay@192.168.10.2/system".into(), ssh: "kisakay@192.168.10.2".into(), pool: "images".into(), remote: true };
        let a = ssh_w_args(&hv, &ConsoleTarget { host: "127.0.0.1".into(), port: 5901, via: Some(hv.clone()), ..Default::default() });
        assert_eq!(&a[a.len() - 3..], ["-W", "127.0.0.1:5901", "kisakay@192.168.10.2"], "{a:?}");
        assert!(a.iter().any(|x| x == "ExitOnForwardFailure=yes") && a[0] == "ssh");
        let v6 = ssh_w_args(&hv, &ConsoleTarget { host: "[fd00::1]".into(), port: 5900, via: None, ..Default::default() });
        assert!(v6.contains(&"[fd00::1]:5900".to_string()), "{v6:?}");
        // Wildcard listens are the node's loopback (reached from the node).
        for l in ["", "0.0.0.0", "::", "[::]", " 0.0.0.0 "] {
            assert_eq!(crate::routes::vms::console_host(l), "127.0.0.1", "{l:?}");
        }
        assert_eq!(crate::routes::vms::console_host("127.0.0.1"), "127.0.0.1");
        assert_eq!(crate::routes::vms::console_host("192.168.10.2"), "192.168.10.2");
    }
    #[tokio::test]
    async fn invalid_targets_rejected() {
        assert!(connect_target(&ConsoleTarget { host: "127.0.0.1".into(), port: 0, via: None, ..Default::default() }).await.is_err());
        assert!(connect_target(&ConsoleTarget { host: " ".into(), port: 5900, via: None, ..Default::default() }).await.is_err());
        assert!(!valid_target(&ConsoleTarget { host: "a/b".into(), port: 5900, via: None, ..Default::default() }));
        assert!(valid_target(&ConsoleTarget { host: "[fd00::1]".into(), port: 5900, via: None, ..Default::default() }));
    }

    #[test]
    fn utf8_stream_split_chars() {
        let mut d = Utf8Stream::default();
        let e = "ø€😀".as_bytes();
        let mut out = String::new();
        for b in e {
            out.push_str(&d.push(&[*b]));
        }
        assert_eq!(out, "ø€😀");
        assert_eq!(d.push(b"a\xffb"), "a\u{FFFD}b");
        assert_eq!(d.push(b""), "");
    }

    #[test]
    fn end_messages() {
        assert_eq!(end_message(0, ""), None);
        assert_eq!(end_message(1, "  "), Some("\r\n[console closed (exit 1) - Ctrl+] to detach]\r\n".into()));
        assert_eq!(end_message(1, "a\nb\nc\nd\n"), Some("\r\n[virsh console: a | b | c]\r\n".into()));
    }

    #[test]
    fn shell_end_messages() {
        assert_eq!(shell_end_message(0, ""), Some("\r\n[shell closed]\r\n".into()));
        assert_eq!(shell_end_message(130, ""), Some("\r\n[shell closed (exit 130)]\r\n".into()));
        assert_eq!(shell_end_message(1, "Error: Instance is not running\n"), Some("\r\n[incus exec: Error: Instance is not running]\r\n".into()));
    }

    #[tokio::test]
    async fn terminate_kills_without_escape() {
        let p = SerialProc::spawn(&crate::exec::s(&["cat"])).unwrap();
        let pid = p.pid().unwrap();
        tokio::time::timeout(Duration::from_secs(5), p.terminate()).await.unwrap();
        assert!(!alive(pid));
    }

    fn alive(pid: u32) -> bool {
        // SAFETY: signal 0 only probes existence.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    #[tokio::test]
    async fn serial_relay_echo_and_detach_kills() {
        let mut p = SerialProc::spawn(&crate::exec::s(&["cat"])).unwrap();
        let pid = p.pid().unwrap();
        let (otx, mut orx) = mpsc::unbounded_channel();
        let mut sink = sink_of(otx);
        let (itx, irx) = mpsc::unbounded_channel::<Result<Message, ()>>();
        let mut src = Box::pin(stream::unfold(irx, |mut r| async move { r.recv().await.map(|m| (m, r)) }));
        itx.send(Ok(Message::Text("høllo\n".into()))).unwrap();
        let relay = tokio::spawn(async move {
            let end = serial_relay(&mut sink, &mut src, &mut p).await;
            (end, p)
        });
        match tokio::time::timeout(Duration::from_secs(5), orx.recv()).await.unwrap().unwrap() {
            Message::Text(t) => assert_eq!(t.as_str(), "høllo\n"),
            m => panic!("unexpected {m:?}"),
        }
        drop(itx); // client disconnects
        let (end, p) = tokio::time::timeout(Duration::from_secs(5), relay).await.unwrap().unwrap();
        assert_eq!(end, SerialEnd::Client);
        p.detach().await;
        assert!(!alive(pid), "cat must be killed and reaped");
    }

    #[tokio::test]
    async fn serial_process_end_reports() {
        let mut p = SerialProc::spawn(&crate::exec::s(&["sh", "-c", "echo out; echo 'error: no console' >&2; exit 1"])).unwrap();
        let (otx, mut orx) = mpsc::unbounded_channel();
        let mut sink = sink_of(otx);
        let mut src = stream::pending::<Result<Message, ()>>();
        let end = tokio::time::timeout(Duration::from_secs(5), serial_relay(&mut sink, &mut src, &mut p)).await.unwrap();
        assert_eq!(end, SerialEnd::Process);
        assert!(matches!(orx.recv().await, Some(Message::Text(t)) if t.as_str() == "out\n"));
        let (code, err) = p.finish().await;
        assert_eq!(code, 1);
        assert_eq!(end_message(code, &err).unwrap(), "\r\n[virsh console: error: no console]\r\n");
    }

    #[tokio::test]
    async fn detach_escalates_to_kill() {
        // Ignores Ctrl+] and SIGTERM: must still die and be reaped.
        let p = SerialProc::spawn(&crate::exec::s(&["sh", "-c", "trap '' TERM; while :; do sleep 0.05; done"])).unwrap();
        let pid = p.pid().unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        tokio::time::timeout(Duration::from_secs(5), p.detach()).await.unwrap();
        assert!(!alive(pid));
    }

    #[test]
    fn live_plan_cadence() {
        assert_eq!(live_plan(Role::Admin, 0), (true, true));
        assert_eq!(live_plan(Role::Admin, 1), (true, false));
        assert_eq!(live_plan(Role::User, 0), (false, true));
        assert_eq!(live_plan(Role::Reader, 3), (false, false));
    }

    #[test]
    fn live_filtering_decisions() {
        let t = |role: Role, uid: Option<&str>| LiveTicket { role, user_id: uid.map(String::from), hv: "n".into() };
        let acct = |active: bool, role: Role| Some(Some(AccountState { active, role }));
        // API key sessions (no account).
        assert!(live_allowed(&t(Role::Admin, None), None));
        assert!(live_allowed(&t(Role::Reader, None), None));
        // A user ticket without an account can never be filtered.
        assert!(!live_allowed(&t(Role::User, None), None));
        assert!(!live_allowed(&t(Role::User, Some("u1")), None));
        // Account active, same role.
        assert!(live_allowed(&t(Role::User, Some("u1")), acct(true, Role::User)));
        // Disabled / deleted / role changed → stop.
        assert!(!live_allowed(&t(Role::User, Some("u1")), acct(false, Role::User)));
        assert!(!live_allowed(&t(Role::User, Some("u1")), Some(None)));
        assert!(!live_allowed(&t(Role::Admin, Some("a1")), acct(true, Role::User)));
    }

    #[test]
    fn vms_frame_keeps_type() {
        let f: serde_json::Value = serde_json::from_str(&vms_frame(serde_json::json!({ "type": "evil", "vms": [1], "pending": [] }))).unwrap();
        assert_eq!(f["type"], "vms");
        assert_eq!(f["vms"][0], 1);
        assert!(f.get("pending").is_some());
    }
}
