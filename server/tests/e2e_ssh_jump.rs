//! E2E SSH jump proxy (`ssh -J <uuid>@proxy <user>@<uuid>`): server
//! real remote mode, fake `virsh domifaddr` (lease 10.0.0.5) + fake
//! node `ssh -W` (`tests/fakebin-jump`) relayed to a fake guest sshd
//! local. Checks that bytes pass through unchanged (end-to-end SSH)
//! and that only the guest of the authenticated VM is reachable.

mod common;
use common::*;
use russh::ChannelMsg;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const E2E_UUID: &str = "123e4567-e89b-42d3-a456-426614174000";
const E2E_UUID_OTHER: &str = "123e4567-e89b-42d3-a456-426614174001";

/// Fake guest sshd: sends an SSH banner then echoes back.
async fn fake_guest() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let _ = s.write_all(b"SSH-2.0-FakeGuest\r\n").await;
                let mut b = [0u8; 4096];
                while let Ok(n) = s.read(&mut b).await {
                    if n == 0 || s.write_all(&b[..n]).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    port
}

/// Opens a direct-tcpip channel to `host:port`, writes `line`, returns everything
/// that comes back in ~1.5 s. Err = open refused.
async fn jump(h: &SshHandle, host: &str, port: u32, line: &str) -> Result<String, String> {
    let mut ch = tokio::time::timeout(Duration::from_secs(8), h.channel_open_direct_tcpip(host, port, "127.0.0.1", 40000))
        .await
        .map_err(|_| "timeout open".to_string())?
        .map_err(|e| format!("open: {e}"))?;
    ch.data(line.as_bytes()).await.map_err(|e| format!("write: {e}"))?;
    let mut got = Vec::new();
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(1500) {
        match tokio::time::timeout(Duration::from_millis(200), ch.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => got.extend_from_slice(&data),
            Ok(Some(ChannelMsg::Close)) | Ok(None) => break,
            _ => {}
        }
    }
    let _ = ch.close().await;
    Ok(String::from_utf8_lossy(&got).into_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_ssh_jump() {
    let t = tempdir("e2e-sshjump-");
    let dir = t.path();
    let db = dir.join("users.db");
    let client = gen_key();
    let other = gen_key();
    {
        let seed = Seed::create(&db);
        let u = seed.user("jump@example.com", PASSWORD);
        seed.assign_vm(E2E_UUID, &u);
        seed.add_key(&u, "e2e", &client);
        let o = seed.user("other@example.com", PASSWORD);
        seed.assign_vm(E2E_UUID_OTHER, &o);
        seed.add_key(&o, "e2e", &other);
    }
    let guest = fake_guest().await;
    std::fs::create_dir_all(dir.join("novnc")).unwrap();
    let log = dir.join("jump.log");
    std::fs::write(dir.join("ssh-id_hv"), "").unwrap();
    std::fs::write(dir.join("kh"), "").unwrap();
    let srv = Server::start(
        dir,
        ServerOpts::new("a".repeat(40))
            .fakebin("fakebin-jump")
            .users_db(&db)
            .ssh()
            .env("LIBVIRT_URI", "qemu+ssh://u@fakehv/system")
            .env("REMOTE_SSH", "u@fakehv")
            .env("SSH_KEY_FILE", dir.join("ssh-id_hv"))
            .env("SSH_KNOWN_HOSTS_FILE", dir.join("kh"))
            .env("FAKE_GUEST_PORT", guest.to_string())
            .env("FAKE_JUMP_LOG", &log)
            .env("NOVNC_DIR", dir.join("novnc")),
    )
    .await;
    let port = srv.ssh_port.unwrap();
    let mut c = Checks::new();

    let h = ssh_connect(port, E2E_UUID, &client).await.expect("login proxy");

    // 1. Jump by uuid: raw bytes end to end (guest sshd banner).
    match jump(&h, E2E_UUID, 22, "ping-jump\n").await {
        Ok(out) => {
            c.ok(out.starts_with("SSH-2.0-FakeGuest\r\n"), format!("guest sshd banner received as is ({out:?})"));
            c.ok(out.contains("ping-jump"), "bidirectional client<->guest stream");
            c.ok(!out.contains("VM-serial-proxy"), "no proxy banner injected in the stream");
        }
        Err(e) => c.ok(false, format!("jump by uuid ({e})")),
    }
    let w = std::fs::read_to_string(&log).unwrap_or_default();
    c.ok(w.lines().any(|l| l == "10.0.0.5:22"), format!("ssh -W to the lease IP ({w:?})"));

    // 2. Jump by lease IP, other port (e.g. -L 8080:<vm>:80).
    c.ok(jump(&h, "10.0.0.5", 80, "x\n").await.is_ok(), "jump by lease IP, port 80");
    c.ok(std::fs::read_to_string(&log).unwrap_or_default().lines().any(|l| l == "10.0.0.5:80"), "ssh -W 10.0.0.5:80");

    // 3. Any other target is refused (other VM, other IP, hypervisor).
    c.ok(jump(&h, E2E_UUID_OTHER, 22, "x\n").await.is_err(), "other VM refused");
    c.ok(jump(&h, "10.0.0.6", 22, "x\n").await.is_err(), "other IP refused");
    c.ok(jump(&h, "127.0.0.1", 22, "x\n").await.is_err(), "loopback refused");
    c.ok(jump(&h, "localhost", 22, "x\n").await.is_err(), "localhost refused");
    let n = std::fs::read_to_string(&log).unwrap_or_default().lines().count();
    c.ok(n == 2, format!("no ssh -W for refused targets ({n} calls)"));

    // 4. VM without lease (stopped): open cleanly refused.
    let h2 = ssh_connect(port, E2E_UUID_OTHER, &other).await.expect("login proxy (other)");
    c.ok(jump(&h2, E2E_UUID_OTHER, 22, "x\n").await.is_err(), "VM without DHCP lease refused");

    // 5. The serial console stays available on the same connection (fallback).
    match ssh_shell(port, E2E_UUID, &client, "ping-serial\n").await {
        Ok(out) => c.ok(out.contains("ping-serial") && out.contains(&format!("ssh -J {E2E_UUID}@")), "serial console + -J help in the banner"),
        Err(e) => c.ok(false, format!("serial console ({e})")),
    }


    // 7. Unreachable guest port: refused cleanly (never accepted then closed).
    let t0 = std::time::Instant::now();
    let r = jump(&h, E2E_UUID, 9, "x\n").await;
    c.ok(r.is_err() && t0.elapsed() < Duration::from_secs(8), format!("closed guest port: channel refused quickly {r:?} in {:?}", t0.elapsed()));
    let w = std::fs::read_to_string(&log).unwrap_or_default();
    c.ok(w.lines().any(|l| l == "10.0.0.5:9"), "ssh -W tried the guest port");

    // 8. Graphical console of a remote node: the noVNC bridge goes through
    //    `ssh -W 127.0.0.1:5900 <node>` (the console stays off the network).
    let j = srv.k("POST", &format!("/api/vms/{E2E_UUID}/console"), None).await;
    let page = reqwest::Url::parse(j["url"].as_str().unwrap_or("http://invalid/")).expect("console url");
    let path_param = page.query_pairs().find(|(k, _)| k == "path").map(|(_, v)| v.into_owned()).unwrap_or_default();
    let ws_url = reqwest::Url::parse(&format!("ws://127.0.0.1:{}/", srv.port)).unwrap().join(&format!("./{path_param}")).unwrap();
    match ws_connect(ws_url.as_str(), Some("binary")).await {
        Ok(mut ws) => {
            use futures_util::SinkExt;
            let _ = ws.send(tokio_tungstenite::tungstenite::Message::Binary(b"PING-VNC\n".to_vec().into())).await;
            let got = ws_read_until(&mut ws, Duration::from_secs(5), |g| g.contains("FakeGuest") && g.contains("PING-VNC")).await;
            c.ok(got.contains("FakeGuest") && got.contains("PING-VNC"), format!("console bridged through the node, both ways {got:?}"));
            let _ = ws.close(None).await;
        }
        Err(e) => c.ok(false, format!("console websocket ({e})")),
    }
    let w = std::fs::read_to_string(&log).unwrap_or_default();
    c.ok(w.lines().any(|l| l == "127.0.0.1:5900"), format!("ssh -W to the console as seen from the node (wildcard listen = node loopback) {w:?}"));
    let _ = h.disconnect(russh::Disconnect::ByApplication, "", "").await;
    let _ = h2.disconnect(russh::Disconnect::ByApplication, "", "").await;
    c.finish("e2e ssh-jump");
}
