//! E2E LXC containers (Incus).
//!
//! Fake `incus`: `tests/fakebin-incus/incus` (state in `$FAKE_STATE/incus`,
//! `exec` = `cat`), fake `virsh` without domains. The node without Incus uses
//! `tests/fakebin-noincus` (`incus info` fails).
//!
//! Flow: capacity → catalog → creation (+ cloud-init SSH keys) →
//! list (HTTP + `/api/vms`) → actions → limits → snapshots → WS shell →
//! owner + user view → meta → deletion; 503 without Incus.

mod common;
use common::*;
use futures_util::SinkExt as _;
use serde_json::{Value, json};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

fn arr(v: &Value, k: &str) -> Vec<Value> {
    v[k].as_array().cloned().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_containers() {
    let t = tempdir("e2e-ct-");
    let db = t.path().join("users.db");
    let state = t.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let email = "ct-user@example.com";
    let user_id = {
        let seed = Seed::create(&db);
        seed.user(email, PASSWORD)
    };
    let srv = Server::start(t.path(), ServerOpts::new("d".repeat(40)).fakebin("fakebin-incus").users_db(&db).env("FAKE_STATE", &state).env("INCUS_REAP_MS", "200")).await;
    let mut c = Checks::new();

    // 1. Node capacity.
    let hvs = srv.k("GET", "/api/hypervisors", None).await;
    c.ok(arr(&hvs, "hypervisors").first().is_some_and(|h| h["incus"] == true), "GET /api/hypervisors → incus:true");
    let health: Value = srv.http.client.get(format!("{}/health", srv.base)).send().await.unwrap().json().await.unwrap();
    c.ok(health["incus"] == true, "/health → incus:true");

    // 2. Catalogue.
    let imgs = srv.k("GET", "/api/containers/images", None).await;
    c.ok(arr(&imgs, "images").len() == 8 && arr(&imgs, "images").iter().any(|i| i["id"] == "debian/13"), "catalogue d'images (8)");

    // 3. Creation with SSH key (/cloud variant + cloud-init).
    let key = pub_line(&gen_key(), "e2e@ct");
    let cr = srv
        .k(
            "POST",
            "/api/containers",
            Some(json!({ "name": "web-ct", "image": "debian/13", "cpu": 2, "memory": "2G", "disk": "10G", "description": "front", "sshKeys": [key] })),
        )
        .await;
    let ct = &cr["container"];
    let id = ct["id"].as_str().unwrap_or_default().to_string();
    c.ok(cr["ok"] == true && id.len() == 15 && id.starts_with("ct-"), format!("creation → id {id}"));
    c.ok(ct["kind"] == "container" && ct["name"] == "web-ct" && ct["state"] == "running", "creation → container running");
    c.ok(ct["cpu"] == 2 && ct["memMiB"] == 2048 && ct["diskGiB"] == 10, "creation → limits 2c/2048MiB/10GiB");
    c.ok(ct["description"] == "front" && ct.get("owner").is_some_and(|o| o.is_null()), "creation → description + owner null");
    c.ok(arr(&cr, "warnings").is_empty(), "creation → no warning");
    let ud = std::fs::read_to_string(state.join("incus").join(&id).join("user-data")).unwrap_or_default();
    c.ok(ud.starts_with("#cloud-config") && ud.contains(key.split_whitespace().nth(1).unwrap_or("?")), "cloud-init.user-data contains the key");
    let log = std::fs::read_to_string(state.join("incus.log")).unwrap_or_default();
    c.ok(log.contains(&format!("launch images:debian/13/cloud {id} -c limits.cpu=2 -c limits.memory=2048MiB -d root,size=10GiB -c security.idmap.isolated=true")), "argv incus launch (own idmap)");

    let dup = srv.k("POST", "/api/containers", Some(json!({ "name": "web-ct", "image": "debian/13" }))).await;
    c.ok(dup["ok"] != true && dup["error"].as_str().is_some_and(|e| e.contains("already")), "duplicate name → 409");
    let badimg = srv.k("POST", "/api/containers", Some(json!({ "name": "x1", "image": "debian/99" }))).await;
    c.ok(badimg["ok"] != true, "image outside catalog → 400");
    let nix = srv.k("POST", "/api/containers", Some(json!({ "name": "nix-ct", "image": "nixos/26.05", "cpu": 1, "memory": "512M", "disk": "4G", "sshKeys": [key] }))).await;
    let nix_id = nix["container"]["id"].as_str().unwrap_or_default().to_string();
    c.ok(nix["ok"] == true && !arr(&nix, "warnings").is_empty(), "image without /cloud → keys ignored + warning");
    c.ok(!state.join("incus").join(&nix_id).join("user-data").exists(), "image without /cloud → no user-data");

    // 4. List (HTTP + VMs channel).
    let l = srv.k("GET", "/api/containers", None).await;
    let web = arr(&l, "containers").into_iter().find(|x| x["id"] == id.as_str()).unwrap_or(Value::Null);
    c.ok(arr(&l, "containers").len() == 2, "GET /api/containers → 2");
    c.ok(web["name"] == "web-ct" && web["ipv4"] == json!(["10.42.0.17"]) && web["usage"]["procs"] == 12, "list → display, ipv4, usage");
    c.ok(web["usage"]["memBytes"] == 31_457_280, format!("RAM used = usage − disk cache (50 − 20 MiB): {}", web["usage"]["memBytes"]));
    let vms = srv.k("GET", "/api/vms", None).await;
    c.ok(arr(&vms, "containers").len() == 2 && vms["vms"].is_array(), "GET /api/vms → containers[] next to vms[]");
    let det = srv.k("GET", "/api/containers/web-ct", None).await;
    c.ok(det["ok"] == true && det["container"]["id"] == id.as_str() && det["config"]["limits.memory"] == "2048MiB", "detail by display + config");
    c.ok(det["config"].get("volatile.uuid").is_none(), "detail → no volatile.* keys");
    let by_id = srv.k("GET", &format!("/api/containers/{id}"), None).await;
    c.ok(by_id["container"]["name"] == "web-ct", "detail by Incus name");
    c.ok(srv.k("GET", "/api/containers/nope", None).await["ok"] != true, "unknown container → 404");

    // 5. Actions.
    let state_of = |v: &Value| v["container"]["state"].as_str().unwrap_or_default().to_string();
    for (action, want) in [("stop", "stopped"), ("start", "running"), ("freeze", "frozen"), ("unfreeze", "running"), ("restart", "running"), ("kill", "stopped"), ("start", "running")] {
        let r = srv.k("POST", "/api/containers/web-ct/action", Some(json!({ "action": action }))).await;
        let got = state_of(&srv.k("GET", "/api/containers/web-ct", None).await);
        c.ok(r["ok"] == true && got == want, format!("action {action} → {got}"));
    }
    c.ok(srv.k("POST", "/api/containers/web-ct/action", Some(json!({ "action": "destroy" }))).await["ok"] != true, "unknown action → 400");

    // 6. Limits.
    let lim = srv.k("PUT", "/api/containers/web-ct/limits", Some(json!({ "cpu": 4, "memory": "4G" }))).await;
    c.ok(lim["ok"] == true && lim["container"]["cpu"] == 4 && lim["container"]["memMiB"] == 4096, "live cpu/mem limits");
    c.ok(srv.k("PUT", "/api/containers/web-ct/limits", Some(json!({ "disk": "5G" }))).await["ok"] != true, "disk shrink → 400");
    let grow = srv.k("PUT", "/api/containers/web-ct/limits", Some(json!({ "disk": "20G" }))).await;
    c.ok(grow["ok"] == true && grow["container"]["diskGiB"] == 20, "disk grown → 20 GiB");
    c.ok(srv.k("PUT", "/api/containers/web-ct/limits", Some(json!({}))).await["ok"] != true, "empty limits → 400");

    // 7. Snapshots.
    c.ok(srv.k("POST", "/api/containers/web-ct/snapshots", Some(json!({ "name": "snap1" }))).await["ok"] == true, "snapshot create");
    let sl = srv.k("GET", "/api/containers/web-ct/snapshots", None).await;
    c.ok(sl["snapshots"] == json!([{ "name": "snap1", "createdAt": "2026-11-17T09:00:00Z", "stateful": false }]), format!("snapshot list ({})", sl["snapshots"]));
    c.ok(srv.k("POST", "/api/containers/web-ct/snapshots", Some(json!({ "name": "a b" }))).await["ok"] != true, "invalid snapshot name → 400");
    c.ok(srv.k("POST", "/api/containers/web-ct/snapshots", Some(json!({ "name": "-x" }))).await["ok"] != true, "snapshot name as option → 400");
    let rs = srv.k("POST", "/api/containers/web-ct/snapshots/snap1/restore", None).await;
    c.ok(rs["ok"] == true && std::fs::read_to_string(state.join("incus").join(&id).join("restored-from-snap1")).unwrap_or_default().trim() == "restored --diskonly", "snapshot restore: disk only (limits kept)");
    c.ok(srv.k("DELETE", "/api/containers/web-ct/snapshots/snap1", None).await["ok"] == true, "snapshot delete");
    c.ok(arr(&srv.k("GET", "/api/containers/web-ct/snapshots", None).await, "snapshots").is_empty(), "snapshot list empty");

    // 8. Shell WebSocket.
    let tk = srv.k("POST", "/api/containers/web-ct/shell-ticket", None).await;
    let path = tk["path"].as_str().unwrap_or_default().to_string();
    c.ok(tk["ok"] == true && path.starts_with(&format!("/ws/ct-shell?name={id}&ticket=")), "shell-ticket → path");
    match ws_connect(&format!("{}{path}", srv.ws_base()), None).await {
        Ok(mut ws) => {
            let _ = ws.send(Message::Text("hello-ct\n".into())).await;
            let got = ws_read_until(&mut ws, Duration::from_secs(5), |g| g.contains("hello-ct")).await;
            c.ok(got.contains("shell of container web-ct"), "shell → banner");
            c.ok(got.contains("hello-ct"), "bidirectional WS↔incus exec bridge");
            let _ = ws.close(None).await;
        }
        Err(e) => c.ok(false, format!("no WS error ({e})")),
    }
    c.ok(ws_connect(&format!("{}{path}", srv.ws_base()), None).await.is_err(), "single-use shell ticket");

    // 9. Owner + user view.
    let ow = srv.k("PUT", "/api/containers/web-ct/owner", Some(json!({ "owner": user_id }))).await;
    c.ok(ow["ok"] == true && ow["owner"] == email, "owner assigned (id → email)");
    let l2 = srv.k("GET", "/api/containers", None).await;
    c.ok(arr(&l2, "containers").iter().any(|x| x["id"] == id.as_str() && x["owner"] == email), "admin sees the owner");
    let login = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": email, "password": PASSWORD })), "").await;
    let us = login["session"].as_str().unwrap_or_default().to_string();
    c.ok(!us.is_empty(), "user login");
    let ul = srv.j("GET", "/api/containers", None, &us).await;
    let mine = arr(&ul, "containers");
    c.ok(mine.len() == 1 && mine[0]["id"] == id.as_str() && mine[0].get("owner").is_none(), "user only sees their container (without owner)");
    let uv = srv.j("GET", "/api/vms", None, &us).await;
    c.ok(arr(&uv, "containers").len() == 1, "user: /api/vms containers filtered");
    c.ok(srv.j("GET", "/api/containers/nix-ct", None, &us).await["ok"] != true, "user: container of another user → 403");
    c.ok(srv.j("POST", "/api/containers/nix-ct/action", Some(json!({ "action": "stop" })), &us).await["ok"] != true, "user: action on container of another user → 403");
    c.ok(srv.j("POST", "/api/containers/web-ct/action", Some(json!({ "action": "restart" })), &us).await["ok"] == true, "user: action on their container");
    c.ok(srv.j("POST", "/api/containers/web-ct/snapshots", Some(json!({ "name": "u1" })), &us).await["ok"] == true, "user: snapshot of their container");
    c.ok(srv.j("POST", "/api/containers/web-ct/shell-ticket", None, &us).await["ok"] == true, "user: shell of their container");
    for (m, p, b) in [
        ("POST", "/api/containers", Some(json!({ "name": "u-ct", "image": "debian/13" }))),
        ("GET", "/api/containers/images", None),
        ("PUT", "/api/containers/web-ct/limits", Some(json!({ "cpu": 8 }))),
        ("PUT", "/api/containers/web-ct/owner", Some(json!({ "owner": null }))),
        ("PUT", "/api/containers/web-ct/meta", Some(json!({ "description": "x" }))),
        ("DELETE", "/api/containers/web-ct", None),
    ] {
        let r = srv.j(m, p, b, &us).await;
        c.ok(r["ok"] != true && r["error"].as_str().is_some_and(|e| e.contains("admin")), format!("user : {m} {p} → 403"));
    }
    // Snapshot quota (vm_quota, default 3) for user accounts.
    for n in ["u2", "u3"] {
        srv.j("POST", "/api/containers/web-ct/snapshots", Some(json!({ "name": n })), &us).await;
    }
    let over = srv.j("POST", "/api/containers/web-ct/snapshots", Some(json!({ "name": "u4" })), &us).await;
    c.ok(over["ok"] != true && over["error"].as_str().is_some_and(|e| e.contains("quota")), "user : quota de snapshots");

    // 10. Meta.
    let meta = srv.k("PUT", "/api/containers/web-ct/meta", Some(json!({ "description": "edge", "expiresAt": "2099-01-01" }))).await;
    c.ok(meta["ok"] == true, "PUT meta");
    let d2 = srv.k("GET", "/api/containers/web-ct", None).await;
    c.ok(d2["container"]["description"] == "edge" && d2["container"]["expiresAt"] == "2099-01-01", "meta read back");
    c.ok(srv.k("PUT", "/api/containers/web-ct/meta", Some(json!({ "expiresAt": "2000-01-01" }))).await["ok"] != true, "past expiration → 400");

    // 11. Owner removal then deletion.
    c.ok(srv.k("PUT", "/api/containers/web-ct/owner", Some(json!({ "owner": null }))).await["owner"].is_null(), "owner removed");
    c.ok(arr(&srv.j("GET", "/api/containers", None, &us).await, "containers").is_empty(), "user: no container left");
    c.ok(srv.k("DELETE", "/api/containers/web-ct", None).await["ok"] == true, "DELETE container");
    c.ok(!state.join("incus").join(&id).exists(), "instance deleted on the incus side");
    c.ok(srv.k("GET", "/api/containers/web-ct", None).await["ok"] != true, "display released → 404");
    let l3 = srv.k("GET", "/api/containers", None).await;
    c.ok(arr(&l3, "containers").len() == 1, "list → 1 remaining");
    // The display is reusable after deletion.
    let again = srv.k("POST", "/api/containers", Some(json!({ "name": "web-ct", "image": "alpine/3.22", "cpu": 1, "memory": "256M", "disk": "2G" }))).await;
    c.ok(again["ok"] == true && again["container"]["id"] != id.as_str(), "display reusable, new id");
    // 12. Pool capacity: a disk larger than the free space is refused (pool 5 GiB, 1 used).
    std::fs::write(state.join("pool-total"), (5u64 << 30).to_string()).unwrap();
    let big = srv.k("POST", "/api/containers", Some(json!({ "name": "big-ct", "image": "alpine/3.22", "cpu": 1, "memory": "256M", "disk": "10G" }))).await;
    c.ok(big["ok"] != true && big["error"].as_str().is_some_and(|e| e.contains("4 GiB free")), format!("disk over the pool's free space → 409 ({big})"));
    c.ok(!std::fs::read_to_string(state.join("incus.log")).unwrap_or_default().contains("big-ct"), "nothing launched");
    let grow = srv.k("PUT", "/api/containers/web-ct/limits", Some(json!({ "disk": "20G" }))).await;
    c.ok(grow["ok"] != true && grow["error"].as_str().is_some_and(|e| e.contains("free")), format!("resize over the pool's free space → 409 ({grow})"));
    std::fs::remove_file(state.join("pool-total")).unwrap();
    // 13. A launch that times out client-side while the daemon goes on: the
    // instance appearing later is reaped, the name released afterwards.
    std::fs::write(state.join("launch-late"), "").unwrap();
    let log_at = std::fs::read_to_string(state.join("incus.log")).unwrap_or_default().len();
    let late = srv.k("POST", "/api/containers", Some(json!({ "name": "late-ct", "image": "alpine/3.22", "cpu": 1, "memory": "256M", "disk": "2G" }))).await;
    c.ok(late["ok"] != true, "launch failure reported");
    std::fs::remove_file(state.join("launch-late")).unwrap();
    let new_log = || std::fs::read_to_string(state.join("incus.log")).unwrap_or_default()[log_at..].to_string();
    let late_id = new_log().lines().find(|l| l.starts_with("launch ")).and_then(|l| l.split_whitespace().nth(2)).unwrap_or_default().to_string();
    let mut appeared = false;
    let mut reaped = false;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let exists = state.join("incus").join(&late_id).exists();
        let log = new_log();
        // Deleted AFTER it appeared (the delete right after the failure found nothing).
        let after = log.split(&format!("late-created {late_id}")).nth(1);
        appeared |= after.is_some();
        let deleted_after = after.is_some_and(|a| a.lines().any(|l| l.trim() == format!("delete --force {late_id}")));
        if !late_id.is_empty() && !exists && !state.join(format!("op-{late_id}")).exists() && deleted_after {
            reaped = true;
            break;
        }
    }
    c.ok(!late_id.is_empty(), format!("late launch seen ({late_id})"));
    c.ok(appeared && reaped, format!("late instance of a timed-out launch deleted once it appeared (appeared={appeared})"));
    let mut reuse = Value::Null;
    for _ in 0..20 {
        reuse = srv.k("POST", "/api/containers", Some(json!({ "name": "late-ct", "image": "alpine/3.22", "cpu": 1, "memory": "256M", "disk": "2G" }))).await;
        if reuse["ok"] == true {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    c.ok(reuse["ok"] == true, format!("name released once the instance is gone ({reuse})"));
    c.finish("e2e containers");
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_containers_without_incus() {
    let t = tempdir("e2e-noct-");
    let srv = Server::start(t.path(), ServerOpts::new("e".repeat(40)).fakebin("fakebin-noincus")).await;
    let mut c = Checks::new();
    let key = srv.api_key.clone();
    c.ok(srv.http.status("/api/containers", Some(&key)).await == 503, "GET /api/containers → 503");
    let r = srv.k("GET", "/api/containers", None).await;
    c.ok(r["error"] == "Incus is not available on this node", "503 message from the contract");
    c.ok(srv.k("POST", "/api/containers", Some(json!({ "name": "x", "image": "debian/13" }))).await["ok"] != true, "POST → 503");
    c.ok(srv.http.status("/api/containers/x/snapshots", Some(&key)).await == 503, "sub-route → 503");
    let hvs = srv.k("GET", "/api/hypervisors", None).await;
    c.ok(arr(&hvs, "hypervisors").first().is_some_and(|h| h["incus"] == false), "GET /api/hypervisors → incus:false");
    let health: Value = srv.http.client.get(format!("{}/health", srv.base)).send().await.unwrap().json().await.unwrap();
    c.ok(health["incus"] == false, "/health → incus:false");
    let vms = srv.k("GET", "/api/vms", None).await;
    c.ok(vms["ok"] == true && vms["containers"] == json!([]), "GET /api/vms → containers: []");
    c.finish("e2e containers without incus");
}
