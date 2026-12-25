//! E2E consoles over WebSocket, standalone (the TS versions assumed a
//! server already running on a fixed port):
//! - `e2e_console` (port of `tests/e2e-console.ts`): fake VNC server + token
//!   real via the API + WS client that replays exactly the noVNC handshake
//!   (`/websockify?token=…`). Fake `virsh`: `tests/fakebin` (VNC port read from
//!   `FAKE_VNC_PORT`).
//! - `e2e_serial` (port of `tests/e2e-serial.ts`): fake `virsh console` (= cat)
//!   + real ticket + WS client.
//! - `e2e_serial_err` (port de `tests/e2e-serial-err.ts`) : `virsh console`
//!   fails with a message on stderr (`tests/fakebin-serial-err`).
//!   Difference with the TS version, which expected `[virsh console: …]`:
//!   server runs `script -qec 'virsh console --force <vm>' /dev/null`, so
//!   virsh's stderr goes into the `script` pty and reaches the client as
//!   console OUTPUT (plain text), then `script -e` propagates exit code 1. The
//!   stderr of `script` stays empty: the server sends
//!   `[console closed (exit 1) - Ctrl+] to detach]` and not `[virsh console: …]`
//!   (that message only appears if `script` itself writes to stderr).
//!   So we check what the client actually receives: the error message
//!   from virsh + the end notice with the exit code.

mod common;
use common::*;
use futures_util::SinkExt as _;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio_tungstenite::tungstenite::Message;

/// Minimal fake VNC server: RFB banner on connect, `SRV-ECHO:<data>` echo.
/// Returns its port and everything it received.
async fn fake_vnc() -> (u16, Arc<Mutex<String>>, tokio::task::JoinHandle<()>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let got = Arc::new(Mutex::new(String::new()));
    let g = got.clone();
    let task = tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let g = g.clone();
            tokio::spawn(async move {
                let _ = s.write_all(b"RFB 003.008\n").await;
                let mut buf = [0u8; 4096];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let d = String::from_utf8_lossy(&buf[..n]).into_owned();
                    g.lock().unwrap().push_str(&d);
                    if s.write_all(format!("SRV-ECHO:{d}").as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    (port, got, task)
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_console() {
    let t = tempdir("e2e-console-");
    let novnc = t.path().join("novnc");
    std::fs::create_dir_all(&novnc).unwrap();
    // 1. minimal fake VNC server (RFB banner + echo)
    let (vnc_port, srv_got, vnc) = fake_vnc().await;
    let srv = Server::start(
        t.path(),
        ServerOpts::new("f".repeat(40)).fakebin("fakebin").env("NOVNC_DIR", &novnc).env("FAKE_VNC_PORT", vnc_port.to_string()).env("FAKE_STATE", t.path()),
    )
    .await;
    let mut c = Checks::new();

    // 2. token via the real endpoint (Bearer auth)
    let j = srv.k("POST", "/api/vms/testvm/console", None).await;
    c.ok(j["ok"] == true && j["url"].is_string(), format!("POST /console → url (client={})", j["client"]));
    // Replays noVNC identically: path= passed as is in new URL("./"+path, base).
    // The token travels IN path (noVNC does not forward the page's query).
    let page = reqwest::Url::parse(j["url"].as_str().unwrap_or("http://invalid/")).expect("url console");
    let path_param = page.query_pairs().find(|(k, _)| k == "path").map(|(_, v)| v.into_owned()).unwrap_or_default();
    let ws_scheme = if page.scheme() == "https" { "wss" } else { "ws" };
    let ws_base = format!("{ws_scheme}://{}:{}/", page.host_str().unwrap_or_default(), page.port_or_known_default().unwrap_or(80));
    let ws_url = reqwest::Url::parse(&ws_base).unwrap().join(&format!("./{path_param}")).unwrap();
    let token = ws_url.query_pairs().find(|(k, _)| k == "token").map(|(_, v)| v.into_owned()).unwrap_or_default();
    c.ok(token.len() >= 32, format!("token present in the WS handshake ({})", ws_url.as_str().split('?').next().unwrap_or_default()));
    // The token designates the test server (CONSOLE_URL_BASE empty → HOST:PORT).
    c.ok(ws_url.port() == Some(srv.port), "console URL → test server");

    // 3. handshake + bidirectional exchange
    match ws_connect(ws_url.as_str(), Some("binary")).await {
        Ok(mut ws) => {
            let _ = ws.send(Message::Binary(b"RFB 003.008\n".to_vec().into())).await;
            let got = ws_read_until(&mut ws, Duration::from_secs(5), |g| g.contains("RFB 003.008") && g.contains("SRV-ECHO:RFB")).await;
            let complete = got.contains("RFB 003.008") && got.contains("SRV-ECHO:RFB");
            c.ok(complete, "full exchange < 5s");
            c.ok(complete && srv_got.lock().unwrap().contains("RFB 003.008"), "bidirectional WS↔TCP bridge");
            let _ = ws.close(None).await;
        }
        Err(e) => c.ok(false, format!("no WS error ({e})")),
    }
    // 4. The token is single use: replayed (history, Referer, logs) → refused.
    c.ok(ws_connect(ws_url.as_str(), Some("binary")).await.is_err(), "console token single use (replay refused)");

    // 5. View-only is enforced by the bridge: clipboard/keys never reach the VM.
    let jv = srv.k("POST", "/api/vms/testvm/console", Some(serde_json::json!({ "viewOnly": true }))).await;
    let pv = reqwest::Url::parse(jv["url"].as_str().unwrap_or("http://invalid/")).expect("url console");
    let pathv = pv.query_pairs().find(|(k, _)| k == "path").map(|(_, v)| v.into_owned()).unwrap_or_default();
    let wsv = reqwest::Url::parse(&ws_base).unwrap().join(&format!("./{pathv}")).unwrap();
    srv_got.lock().unwrap().clear();
    match ws_connect(wsv.as_str(), Some("binary")).await {
        Ok(mut ws) => {
            let mut hs = b"RFB 003.008\n".to_vec();
            hs.extend_from_slice(&[1, 1]); // security None, ClientInit
            let mut cut = vec![6u8, 0, 0, 0, 0, 0, 0, 11];
            cut.extend_from_slice(b"SECRETPASTE");
            hs.extend_from_slice(&cut);
            hs.extend_from_slice(&[4, 1, 0, 0, 0, 0, 0, b'x']); // key
            hs.extend_from_slice(&[3, 0, 0, 0, 0, 0, 4, 0, 3, 0]); // framebuffer request
            let _ = ws.send(Message::Binary(hs.into())).await;
            let _ = ws_read_until(&mut ws, Duration::from_secs(3), |g| g.contains("SRV-ECHO:RFB")).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            let got = srv_got.lock().unwrap().clone();
            c.ok(got.contains("RFB 003.008"), "view-only: handshake forwarded");
            c.ok(!got.contains("SECRETPASTE") && !got.contains("\u{4}\u{1}"), format!("view-only: clipboard and keys dropped by the server ({:?})", got));
            let _ = ws.close(None).await;
        }
        Err(e) => c.ok(false, format!("view-only WS ({e})")),
    }
    vnc.abort();
    c.finish("e2e console");
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_serial() {
    let t = tempdir("e2e-serial-");
    let srv = Server::start(t.path(), ServerOpts::new("f".repeat(40)).fakebin("fakebin-serial")).await;
    let mut c = Checks::new();
    let j = srv.k("POST", "/api/vms/testvm/serial-ticket", None).await;
    c.ok(j["ok"] == true && j["path"].as_str().is_some_and(|p| p.starts_with("/ws/serial")), "POST /serial-ticket → path");
    match ws_connect(&format!("{}{}", srv.ws_base(), j["path"].as_str().unwrap_or_default()), None).await {
        Ok(mut ws) => {
            let _ = ws.send(Message::Text("hello-serial\n".into())).await;
            let got = ws_read_until(&mut ws, Duration::from_secs(5), |g| g.contains("hello-serial")).await;
            c.ok(got.contains("hello-serial"), "bidirectional WS↔virsh console bridge");
            let _ = ws.close(None).await;
        }
        Err(e) => c.ok(false, format!("no WS error ({e})")),
    }
    c.finish("e2e serial");
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_serial_err() {
    let t = tempdir("e2e-serial-err-");
    let srv = Server::start(t.path(), ServerOpts::new("f".repeat(40)).fakebin("fakebin-serial-err")).await;
    let mut c = Checks::new();
    let j = srv.k("POST", "/api/vms/testvm/serial-ticket", None).await;
    c.ok(j["ok"] == true && j["path"].is_string(), "POST /serial-ticket → path");
    let got = match ws_connect(&format!("{}{}", srv.ws_base(), j["path"].as_str().unwrap_or_default()), None).await {
        Ok(mut ws) => ws_read_until(&mut ws, Duration::from_secs(5), |_| false).await,
        Err(e) => panic!("WS: {e}"),
    };
    println!("client received: {got:?}");
    c.ok(got.contains("error: failed to get domain 'testvm'"), "virsh error (stderr via the script pty) relayed to the client");
    c.ok(got.contains("[console closed (exit 1)"), "console end reported with the exit code");
    c.finish("e2e serial-err");
}
