//! E2E uuid naming (port of `tests/e2e-uuid-naming.ts`): display in the API,
//! uuid on the libvirt side (fake `virsh`/`virt-install`: `tests/fakebin-uuid`).

mod common;
use common::*;
use futures_util::SinkExt as _;
use serde_json::{Value, json};
use std::time::Duration;

fn is_uuid_v4(s: &str) -> bool {
    let b = s.as_bytes();
    let hex = |c: &u8| c.is_ascii_digit() || (b'a'..=b'f').contains(c);
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            14 => *c == b'4',
            19 => b"89ab".contains(c),
            _ => hex(c),
        })
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_uuid_naming() {
    let t = tempdir("e2e-uuid-");
    let db = t.path().join("users.db");
    let state = t.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let client = gen_key();
    // User account + panel SSH key.
    let user_id = {
        let seed = Seed::create(&db);
        let u = seed.user("uuid-tester@example.com", PASSWORD);
        seed.add_key(&u, "e2e", &client);
        u
    };
    let srv = Server::start(t.path(), ServerOpts::new("c".repeat(40)).fakebin("fakebin-uuid").users_db(&db).env("FAKE_STATE", &state).env("CONSOLE_RECHECK_MS", "200").ssh()).await;
    let ssh_port = srv.ssh_port.unwrap();
    let mut c = Checks::new();
    c.ok(true, "server started");
    let vms = |v: &Value| v["vms"].as_array().cloned().unwrap_or_default();

    // 1. Creation: libvirt name = uuid, display kept.
    let created = srv.k("POST", "/api/vms", Some(json!({ "name": "web-prod", "iso": "/srv/isos/debian.iso", "diskSize": "20G", "memory": "2G", "cpu": 1 }))).await;
    let vm_id = created["id"].as_str().unwrap_or_default().to_string();
    c.ok(created["ok"] == true && is_uuid_v4(&vm_id), format!("creation -> uuidv4 id ({vm_id})"));

    // 2. List: name = display, uuid exposed.
    let list = srv.k("GET", "/api/vms", None).await;
    let item = vms(&list).into_iter().find(|v| v["uuid"] == vm_id.as_str()).unwrap_or(Value::Null);
    c.ok(item["name"] == "web-prod", "list → display as name + uuid");

    // 3. Duplicate display → 409.
    let dup = srv.k("POST", "/api/vms", Some(json!({ "name": "web-prod", "iso": "/srv/isos/debian.iso" }))).await;
    c.ok(dup["ok"] != true, "duplicate display refused");

    // 4. Assignment by display -> stored, read back as display.
    srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "uuid-tester@example.com", "password": PASSWORD })), "").await;
    let put = srv.k("PUT", &format!("/api/users/{user_id}/vms"), Some(json!({ "vms": [{ "vm": "web-prod" }] }))).await;
    c.ok(put["ok"] == true && put["vms"] == json!(["web-prod"]), "display assignment → read back as display");
    let users = srv.k("GET", "/api/users", None).await;
    c.ok(
        users["users"]
            .as_array()
            .and_then(|a| a.iter().find(|u| u["id"] == user_id.as_str()))
            .and_then(|u| u["vms"].as_array())
            .is_some_and(|v| v.iter().any(|x| x == "web-prod")),
        "GET users → display",
    );

    // 5. SSH proxy with the uuid: uuid banner, console OK. Display refused.
    match ssh_shell(ssh_port, &vm_id, &client, "ping-uuid\n").await {
        Ok(out) => {
            c.ok(out.contains(&format!("VM-serial-proxy {vm_id}")), "SSH banner = uuid");
            c.ok(out.contains("ping-uuid"), "SSH console bridge via uuid");
        }
        Err(e) => {
            c.ok(false, format!("SSH banner = uuid ({e})"));
            c.ok(false, "SSH console bridge via uuid");
        }
    }
    c.ok(ssh_connect(ssh_port, "web-prod", &client).await.is_err_and(|e| e == "auth refused"), "SSH display refused (uuid required)");

    // 5b. A numeric name is a libvirt domain ID for virsh: never sent to it.
    let n = srv.k("POST", "/api/vms/1/action", Some(json!({ "action": "destroy" }))).await;
    c.ok(n["ok"] != true && n["error"].as_str().is_some_and(|e| e.contains("domain ID")), format!("numeric VM name refused, never a domain ID ({n})"));
    // 6. Serial ticket via display, WS working.
    let tick = srv.k("POST", "/api/vms/web-prod/serial-ticket", Some(json!({}))).await;
    c.ok(tick["ok"] == true && tick["path"].is_string(), "serial ticket via display");
    let ws_ok = match ws_connect(&format!("{}{}", srv.ws_base(), tick["path"].as_str().unwrap_or_default()), None).await {
        Ok(mut ws) => {
            let _ = ws.send(tokio_tungstenite::tungstenite::Message::Text("hello-ws-uuid\n".into())).await;
            let got = ws_read_until(&mut ws, Duration::from_secs(5), |g| g.contains("hello-ws-uuid")).await;
            let _ = ws.close(None).await;
            got.contains("hello-ws-uuid")
        }
        Err(_) => false,
    };
    c.ok(ws_ok, "serial WS bridge");

    // 6b. A user's open serial console is cut once the VM is taken away.
    let ulog = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "uuid-tester@example.com", "password": PASSWORD })), "").await;
    let us = ulog["session"].as_str().unwrap_or_default().to_string();
    let utick = srv.j("POST", "/api/vms/web-prod/serial-ticket", Some(json!({})), &us).await;
    c.ok(utick["ok"] == true, format!("user: serial ticket of their VM ({utick})"));
    match ws_connect(&format!("{}{}", srv.ws_base(), utick["path"].as_str().unwrap_or_default()), None).await {
        Ok(mut ws) => {
            let _ = ws.send(tokio_tungstenite::tungstenite::Message::Text("still-mine\n".into())).await;
            let before = ws_read_until(&mut ws, Duration::from_secs(5), |g| g.contains("still-mine")).await;
            c.ok(before.contains("still-mine"), "user console works while assigned");
            let un = srv.k("PUT", &format!("/api/users/{user_id}/vms"), Some(json!({ "vms": [] }))).await;
            c.ok(un["ok"] == true, "VM unassigned while the console is open");
            let after = ws_read_until(&mut ws, Duration::from_secs(5), |g| g.contains("access revoked")).await;
            c.ok(after.contains("access revoked"), "open console closed after the VM was taken away");
        }
        Err(e) => c.ok(false, format!("user serial WS ({e})")),
    }
    let back = srv.k("PUT", &format!("/api/users/{user_id}/vms"), Some(json!({ "vms": [{ "vm": "web-prod" }] }))).await;
    c.ok(back["ok"] == true, "VM assigned back");

    // 7. DELETE by uuid -> mapping released, display reusable.
    let del = srv.k("DELETE", &format!("/api/vms/{vm_id}"), None).await;
    c.ok(del["ok"] == true, "DELETE by uuid");
    let list2 = srv.k("GET", "/api/vms", None).await;
    c.ok(vms(&list2).is_empty(), "empty list after delete");
    let recreated = srv.k("POST", "/api/vms", Some(json!({ "name": "web-prod", "iso": "/srv/isos/debian.iso" }))).await;
    let rid = recreated["id"].as_str().unwrap_or_default();
    c.ok(recreated["ok"] == true && is_uuid_v4(rid) && rid != vm_id, "display reusable after delete (new uuid)");

    // 8. Define: uuid = XML domain, display = optional `name`.
    let define = srv.k("POST", "/api/vms/define", Some(json!({ "xml": "<domain type='kvm'><name>ext-hv-vm</name><os/></domain>", "name": "legacy-ext" }))).await;
    c.ok(define["ok"] == true && define["id"] == "ext-hv-vm", "define → id = XML domain");
    let list3 = srv.k("GET", "/api/vms", None).await;
    let ext = vms(&list3).into_iter().find(|v| v["uuid"] == "ext-hv-vm").unwrap_or(Value::Null);
    c.ok(ext["name"] == "legacy-ext", "define → optional display");
    c.finish("e2e uuid-naming");
}
