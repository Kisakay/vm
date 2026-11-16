//! E2E account SSH keys API (port of `tests/e2e-ssh-keys-api.ts`),
//! on a users.db written with the 1.x schema.

mod common;
use common::*;
use serde_json::json;

#[tokio::test(flavor = "multi_thread")]
async fn e2e_ssh_keys_api() {
    let t = tempdir("e2e-sshkeys-");
    let db = t.path().join("users.db");
    {
        let seed = Seed::create(&db);
        seed.user("keys-api@example.com", PASSWORD);
    }
    let srv = Server::start(t.path(), ServerOpts::new("b".repeat(40)).users_db(&db)).await;
    let mut c = Checks::new();

    let login = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "keys-api@example.com", "password": PASSWORD })), "").await;
    c.ok(login["ok"] == true && login["session"].is_string(), "login user");
    let s = login["session"].as_str().unwrap_or_default().to_string();
    const PUB: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";
    let add = srv.j("POST", "/api/auth/ssh-keys", Some(json!({ "key": PUB, "label": "test" })), &s).await;
    c.ok(add["ok"] == true && add["key"]["fingerprint"].as_str().is_some_and(|f| f.starts_with("SHA256:")), "POST ssh-keys → fingerprint");
    let dup = srv.j("POST", "/api/auth/ssh-keys", Some(json!({ "key": PUB })), &s).await;
    c.ok(dup["ok"] != true, "duplicate add refused");
    let bad = srv.j("POST", "/api/auth/ssh-keys", Some(json!({ "key": "whatever" })), &s).await;
    c.ok(bad["ok"] != true, "invalid key refused");
    let list = srv.j("GET", "/api/auth/ssh-keys", None, &s).await;
    c.ok(list["ok"] == true && list["keys"].as_array().is_some_and(|k| k.len() == 1), "GET ssh-keys -> 1 key");
    let id = add["key"]["id"].as_str().unwrap_or_default();
    let del = srv.j("DELETE", &format!("/api/auth/ssh-keys/{id}"), None, &s).await;
    c.ok(del["ok"] == true, "DELETE ssh-keys");
    let list2 = srv.j("GET", "/api/auth/ssh-keys", None, &s).await;
    c.ok(list2["ok"] == true && list2["keys"].as_array().is_some_and(|k| k.is_empty()), "GET after delete -> 0 keys");
    c.finish("e2e ssh-keys API");
}
