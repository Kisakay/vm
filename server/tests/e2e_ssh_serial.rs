//! E2E SSH -> serial console proxy (port of `tests/e2e-ssh-serial.ts`):
//! real server + fake `virsh console` (= cat, `tests/fakebin-serial`) +
//! russh SSH client. The proxy login requires the uuidv4 (never the display).

mod common;
use common::*;
use std::time::Duration;

const E2E_UUID: &str = "123e4567-e89b-42d3-a456-426614174000";
const E2E_UUID_UNUSED: &str = "123e4567-e89b-42d3-a456-426614174001";

#[tokio::test(flavor = "multi_thread")]
async fn e2e_ssh_serial() {
    let t = tempdir("e2e-sshserial-");
    let db = t.path().join("users.db");
    // Throwaway keys: no static fixture.
    let client = gen_key();
    // users.db: active account + assigned VM + SSH key.
    {
        let seed = Seed::create(&db);
        let u = seed.user("ssh-tester@example.com", PASSWORD);
        seed.assign_vm(E2E_UUID, &u);
        seed.add_key(&u, "e2e", &client);
    }
    let srv = Server::start(t.path(), ServerOpts::new("a".repeat(40)).fakebin("fakebin-serial").users_db(&db).ssh()).await;
    let port = srv.ssh_port.unwrap();
    let mut c = Checks::new();
    c.ok(true, "server started with SSH proxy");

    // 1. Local loop OK: SSH user = assigned uuid, account key.
    match ssh_shell(port, E2E_UUID, &client, "ping-e2e-ssh\n").await {
        Ok(out) => {
            c.ok(out.contains(&format!("VM-serial-proxy {E2E_UUID}")), "serial proxy banner");
            c.ok(out.contains("ping-e2e-ssh"), "bidirectional SSH↔virsh console bridge (fake cat)");
        }
        Err(e) => c.ok(false, format!("local loop OK ({e})")),
    }

    // 2. Display name refused (uuid required, even if assigned).
    c.ok(ssh_shell(port, "testvm", &client, "ping-e2e-ssh\n").await.is_err_and(|e| e == "auth refused"), "display refused (uuid required)");

    // 2b. Unassigned UUID -> auth refused.
    c.ok(ssh_shell(port, E2E_UUID_UNUSED, &client, "ping-e2e-ssh\n").await.is_err_and(|e| e == "auth refused"), "unassigned UUID refused");

    // 3. Wrong key -> auth refused (throwaway key).
    let bad = gen_key();
    c.ok(ssh_shell(port, E2E_UUID, &bad, "ping-e2e-ssh\n").await.is_err_and(|e| e == "auth refused"), "wrong key refused");

    // 4. exec cleanly refused (no shell, channel rejected).
    match ssh_exec_refused(port, E2E_UUID, &client, "id").await {
        Ok(true) => c.ok(true, "exec cleanly refused"),
        Ok(false) => c.ok(false, "exec cleanly refused (exec accepted, expected: refusal)"),
        Err(e) => c.ok(false, format!("exec cleanly refused ({e})")),
    }

    // 5. At most 4 session channels per connection, consoles running or not.
    match ssh_connect(port, E2E_UUID, &client).await {
        Ok(h) => {
            let mut open = Vec::new();
            for _ in 0..4 {
                match h.channel_open_session().await {
                    Ok(ch) => {
                        let _ = ch.request_shell(true).await;
                        open.push(ch);
                    }
                    Err(e) => c.ok(false, format!("session channel refused too early: {e}")),
                }
            }
            c.ok(open.len() == 4 && h.channel_open_session().await.is_err(), "5th session channel refused (consoles counted too)");
            let _ = h.disconnect(russh::Disconnect::ByApplication, "", "").await;
        }
        Err(e) => c.ok(false, format!("login for the channel limit ({e})")),
    }

    // 6. Per-address cap: 10 silent connections hold, the 11th is dropped at once,
    //    and the proxy answers again once they are gone.
    {
        use tokio::io::AsyncReadExt;
        let mut held = Vec::new();
        for _ in 0..10 {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
            let mut b = [0u8; 8];
            let n = tokio::time::timeout(Duration::from_secs(3), s.read(&mut b)).await.ok().and_then(Result::ok).unwrap_or(0);
            c.ok(n > 0 && b.starts_with(b"SSH-2.0"), "silent connection gets the banner");
            held.push(s);
        }
        let mut extra = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        let mut b = [0u8; 8];
        let r = tokio::time::timeout(Duration::from_secs(3), extra.read(&mut b)).await;
        c.ok(matches!(r, Ok(Ok(0)) | Ok(Err(_))), format!("11th connection from the same address dropped without a banner {r:?}"));
        drop(held);
        tokio::time::sleep(Duration::from_millis(300)).await;
        c.ok(ssh_shell(port, E2E_UUID, &client, "back\n").await.is_ok_and(|o| o.contains("back")), "slots released: the proxy answers again");
    }
    c.finish("e2e ssh-serial");
}
