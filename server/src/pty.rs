//! Pseudo-terminal sessions for interactive shells (container shell).
//!
//! The container shell used to run under `script -qec …`: the PTY it
//! created had no size (0×0) and could never be resized, so readline, `top`
//! or `vim` drew garbage. Here the server owns the PTY master: it starts at
//! the browser terminal's size and follows its resizes (`TIOCSWINSZ` →
//! `SIGWINCH` to the foreground job, which `ssh -t` / `incus exec -t`
//! forward down to the container).

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};

pub const DEFAULT_COLS: u16 = 80;
pub const DEFAULT_ROWS: u16 = 24;

/// Clamp a requested terminal size to something sane.
pub fn clamp_size(cols: u32, rows: u32) -> (u16, u16) {
    (cols.clamp(2, 500) as u16, rows.clamp(2, 300) as u16)
}

fn winsize(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 }
}

/// Control messages sent by the browser terminal inside the text stream:
/// `"\0KISAVM:{\"resize\":[cols,rows]}"`. A lone Ctrl+@ (`"\0"`) is still
/// passed through as a keystroke.
pub const CONTROL_PREFIX: &str = "\u{0}KISAVM:";

/// `Some((cols, rows))` when `frame` is a resize control message.
pub fn parse_resize(frame: &str) -> Option<(u16, u16)> {
    let json = frame.strip_prefix(CONTROL_PREFIX)?;
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let a = v.get("resize")?.as_array()?;
    let (c, r) = (a.first()?.as_u64()?, a.get(1)?.as_u64()?);
    Some(clamp_size(c.min(u32::MAX as u64) as u32, r.min(u32::MAX as u64) as u32))
}

/// A child process attached to a PTY we own.
pub struct PtyProc {
    child: Child,
    master: OwnedFd,
    pub reader: tokio::fs::File,
    writer: tokio::fs::File,
}

impl PtyProc {
    /// Spawn `argv` on a new PTY of `cols`×`rows` (new session, controlling
    /// terminal = the PTY, `TERM=xterm-256color`).
    pub fn spawn(argv: &[String], cols: u16, rows: u16) -> io::Result<PtyProc> {
        let (prog, args) = argv.split_first().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "empty command"))?;
        let ws = winsize(cols, rows);
        let (mut m, mut s): (libc::c_int, libc::c_int) = (-1, -1);
        // SAFETY: openpty writes two fds; null name/termios are allowed.
        if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null(), &ws) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: both fds were just returned by openpty and are owned here.
        let master = unsafe { OwnedFd::from_raw_fd(m) };
        let slave = unsafe { OwnedFd::from_raw_fd(s) };
        // The child must not inherit the master (it would never see EOF).
        // SAFETY: plain fcntl on an fd we own.
        unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };

        let mut cmd = Command::new(prog);
        cmd.args(args)
            .env("TERM", "xterm-256color")
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave))
            .kill_on_drop(true);
        // SAFETY: only async-signal-safe calls between fork and exec.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn()?;
        drop(cmd); // closes our copies of the slave
        let reader = tokio::fs::File::from_std(std::fs::File::from(master.try_clone()?));
        let writer = tokio::fs::File::from_std(std::fs::File::from(master.try_clone()?));
        Ok(PtyProc { child, master, reader, writer })
    }

    /// Resize the terminal (the kernel sends SIGWINCH to the foreground job).
    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let ws = winsize(cols, rows);
        // SAFETY: TIOCSWINSZ reads a winsize from a valid pointer.
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ as _, &ws) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Current size as seen by the kernel (tests).
    #[cfg(test)]
    pub fn size(&self) -> io::Result<(u16, u16)> {
        let mut ws = winsize(0, 0);
        // SAFETY: TIOCGWINSZ writes a winsize to a valid pointer.
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCGWINSZ as _, &mut ws) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((ws.ws_col, ws.ws_row))
    }

    pub async fn write(&mut self, data: &[u8]) -> io::Result<()> {
        self.writer.write_all(data).await?;
        self.writer.flush().await
    }

    /// Hang up the whole session (SIGHUP to the process group, then SIGKILL)
    /// and reap the child.
    pub async fn terminate(&mut self) {
        if let Some(pid) = self.child.id() {
            // SAFETY: signalling our own child's process group (setsid → pgid = pid).
            unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGHUP) };
        }
        if tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await.is_err() {
            let _ = self.child.start_kill();
            let _ = self.child.wait().await;
        }
    }

    /// Exit code once the child is gone (after the reader hit EOF/EIO).
    pub async fn finish(&mut self) -> i32 {
        match tokio::time::timeout(Duration::from_secs(5), self.child.wait()).await {
            Ok(Ok(st)) => st.code().unwrap_or(-1),
            _ => {
                self.terminate().await;
                -1
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    async fn read_until(p: &mut PtyProc, needle: &str) -> String {
        let mut out = String::new();
        let mut buf = [0u8; 4096];
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !out.contains(needle) {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, p.reader.read(&mut buf)).await {
                Ok(Ok(n)) if n > 0 => out.push_str(&String::from_utf8_lossy(&buf[..n])),
                _ => break,
            }
        }
        out
    }

    #[test]
    fn resize_control_messages() {
        assert_eq!(parse_resize("\u{0}KISAVM:{\"resize\":[120,40]}"), Some((120, 40)));
        assert_eq!(parse_resize("\u{0}KISAVM:{\"resize\":[0,99999]}"), Some((2, 300)));
        assert_eq!(parse_resize("\u{0}"), None, "a lone Ctrl+@ stays a keystroke");
        assert_eq!(parse_resize("ls -la\r"), None);
        assert_eq!(parse_resize("\u{0}KISAVM:not json"), None);
    }

    #[tokio::test]
    async fn real_terminal_with_size_prompt_and_echo() {
        // A login-like shell on our PTY: it is a TTY of the requested size,
        // its prompt (on stderr) shows, and typed input is echoed.
        let argv: Vec<String> = ["sh", "-c", "stty size; PS1='kisa$ ' exec sh -i"].iter().map(|s| s.to_string()).collect();
        let mut p = PtyProc::spawn(&argv, 132, 43).expect("spawn");
        let first = read_until(&mut p, "kisa$ ").await;
        assert!(first.contains("43 132"), "stty sees the requested size: {first:?}");
        assert!(first.contains("kisa$ "), "prompt (written on stderr) reaches the terminal: {first:?}");
        p.write(b"echo typed-$((40+2))\r").await.unwrap();
        let out = read_until(&mut p, "typed-42").await;
        assert!(out.contains("echo typed-$((40+2))"), "keystrokes are echoed: {out:?}");
        assert!(out.contains("typed-42"), "command ran: {out:?}");
        p.resize(200, 50).unwrap();
        assert_eq!(p.size().unwrap(), (200, 50));
        p.write(b"stty size\r").await.unwrap();
        let out = read_until(&mut p, "50 200").await;
        assert!(out.contains("50 200"), "resize reaches the shell: {out:?}");
        p.terminate().await;
    }

    #[tokio::test]
    async fn exit_is_detected() {
        let argv: Vec<String> = ["sh", "-c", "echo bye; exit 3"].iter().map(|s| s.to_string()).collect();
        let mut p = PtyProc::spawn(&argv, 80, 24).unwrap();
        let out = read_until(&mut p, "bye").await;
        assert!(out.contains("bye"));
        let mut buf = [0u8; 64];
        // Master read ends (EOF or EIO) once the child is gone.
        loop {
            match p.reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => continue,
            }
        }
        assert_eq!(p.finish().await, 3);
    }
}
