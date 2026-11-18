//! E2E personal access tokens (PAT): creation by session, calls
//! allowed / denied by scope, VM ownership, demotion of an
//! admin, revocation, session-only routes, no X-TOTP.
//! Fake `virsh`: `tests/fakebin` (`dumpxml testvm`).

mod common;
use common::*;
use serde_json::{Value, json};

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn err(v: &Value) -> String {
    s(&v["error"])
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_api_tokens() {
    let t = tempdir("e2e-pat-");
    let dir = t.path();
    let db = dir.join("users.db");
    let (alice, bob, ops, root) = {
        let seed = Seed::create(&db);
        let a = seed.user("alice@ex.com", PASSWORD);
        let b = seed.user("bob@ex.com", PASSWORD);
        let o = seed.user("ops@ex.com", PASSWORD);
        let r = seed.user("root@ex.com", PASSWORD);
        seed.assign_vm("testvm", &a);
        seed.assign_vm("offvm", &b);
        (a, b, o, r)
    };
    let key = "p".repeat(40);
    let srv = Server::start(dir, ServerOpts::new(&key).fakebin("fakebin").users_db(&db)).await;
    let mut c = Checks::new();

    // root and ops become admins (API key); one session per account.
    c.ok(srv.k("PUT", &format!("/api/users/{root}"), Some(json!({ "role": "admin" }))).await["ok"] == true, "root promu admin");
    c.ok(srv.k("PUT", &format!("/api/users/{ops}"), Some(json!({ "role": "admin" }))).await["ok"] == true, "ops promu admin");
    let login = |email: &'static str| {
        let srv = &srv;
        async move { s(&srv.j("POST", "/api/auth/user-login", Some(json!({ "email": email, "password": PASSWORD })), "").await["session"]) }
    };
    let sa = login("alice@ex.com").await;
    let so = login("ops@ex.com").await;
    c.ok(!sa.is_empty() && !so.is_empty(), "open sessions");

    // ---- Catalog filtered by role
    let sc = srv.j("GET", "/api/auth/scopes", None, &sa).await;
    let ids: Vec<String> = sc["scopes"].as_array().map(|a| a.iter().map(|x| s(&x["id"])).collect()).unwrap_or_default();
    c.ok(ids.contains(&"vms:read".to_string()) && !ids.iter().any(|i| i.starts_with("admin:")), "user catalog without admin:*");
    let sc = srv.j("GET", "/api/auth/scopes", None, &so).await;
    c.ok(sc["scopes"].as_array().is_some_and(|a| a.iter().any(|x| x["id"] == "admin:users")), "admin catalog with admin:*");

    // ---- Creation (session): a user cannot request admin:*
    let bad = srv.j("POST", "/api/auth/tokens", Some(json!({ "name": "x", "scopes": ["admin:vms"] })), &sa).await;
    c.ok(bad["ok"] != true && err(&bad).contains("admin role"), "user → admin scope denied");
    let created = srv.j("POST", "/api/auth/tokens", Some(json!({ "name": "ci", "scopes": ["account:read", "vms:read"], "expiresInDays": 30 })), &sa).await;
    let ta = s(&created["token"]);
    c.ok(created["ok"] == true && ta.starts_with("kvm_pat_") && ta.len() == 81, "user token created, shown once");
    let list = srv.j("GET", "/api/auth/tokens", None, &sa).await;
    c.ok(list["tokens"].as_array().is_some_and(|a| a.len() == 1 && a[0].get("token").is_none() && a[0]["prefix"].as_str().is_some_and(|p| ta.starts_with(p))), "list: prefix, never the secret");

    // ---- Calls allowed / denied
    let v = srv.j("GET", "/api/auth/verify", None, &ta).await;
    c.ok(v["ok"] == true && v["role"] == "user" && v["user_id"] == alice.as_str() && v["token"]["scopes"] == json!(["account:read", "vms:read"]), "verify: account + effective scopes");
    let x = srv.j("GET", "/api/vms/testvm/xml", None, &ta).await;
    c.ok(x["ok"] == true, "vms:read on own VM → 200");
    let x = srv.j("GET", "/api/vms/offvm/xml", None, &ta).await;
    c.ok(x["ok"] != true && err(&x).contains("not assigned"), "VM of another account → 403 (ownership unchanged)");
    let x = srv.j("POST", "/api/vms/testvm/action", Some(json!({ "action": "start" })), &ta).await;
    c.ok(err(&x) == "token scope required: vms:power", "missing scope → explicit 403");
    let x = srv.j("POST", "/api/auth/tokens", Some(json!({ "name": "y", "scopes": ["vms:read"] })), &ta).await;
    c.ok(x["ok"] != true && err(&x).contains("sign in"), "a PAT does not create a token");
    let x = srv.j("POST", "/api/auth/password", Some(json!({ "current": PASSWORD, "new": "OtherPassword123" })), &ta).await;
    c.ok(x["ok"] != true && err(&x).contains("sign in"), "a PAT does not change the password");
    let x = srv.j("GET", "/api/isos", None, &ta).await;
    c.ok(x["ok"] != true, "admin route denied to a user token");

    // ---- Admin: admin scopes, then demotion
    let created = srv.j("POST", "/api/auth/tokens", Some(json!({ "name": "ops", "scopes": ["admin:users", "admin:audit", "account:read", "vms:read"] })), &so).await;
    let to = s(&created["token"]);
    c.ok(created["ok"] == true && created["item"]["expires_at"].is_null(), "admin token without expiration");
    c.ok(srv.j("GET", "/api/users", None, &to).await["ok"] == true, "admin:users → GET /api/users");
    c.ok(srv.j("GET", "/api/audit", None, &to).await["ok"] == true, "admin:audit → GET /api/audit");
    let x = srv.j("GET", &format!("/api/users/{alice}/tokens"), None, &to).await;
    c.ok(x["tokens"].as_array().is_some_and(|a| a.len() == 1), "admin:users → tokens of an account");
    let x = srv.j("DELETE", &format!("/api/users/{alice}/tokens/abcd0123"), None, &to).await;
    c.ok(err(&x).contains("sign in"), "revoking someone else's token: session only");
    c.ok(srv.k("PUT", &format!("/api/users/{ops}"), Some(json!({ "role": "user" }))).await["ok"] == true, "ops demoted");
    let x = srv.j("GET", "/api/users", None, &to).await;
    c.ok(x["ok"] != true, "after demotion: admin:users lost");
    let x = srv.j("GET", "/api/audit", None, &to).await;
    c.ok(err(&x) == "token scope required: admin:audit", "after demotion: admin:audit lost");
    let v = srv.j("GET", "/api/auth/verify", None, &to).await;
    c.ok(v["role"] == "user" && v["token"]["scopes"] == json!(["account:read", "vms:read"]), "verify: current role, scopes ∩ role");

    // ---- Revocation, unknown token, account deactivation
    let id = s(&list["tokens"][0]["id"]);
    let sa2 = login("alice@ex.com").await;
    c.ok(srv.j("DELETE", &format!("/api/auth/tokens/{id}"), None, &sa2).await["ok"] == true, "revocation by session");
    let st = srv.http.status("/api/auth/verify", Some(&ta)).await;
    c.ok(st == 401, format!("revoked token → 401 (got {st})"));
    let forged = format!("kvm_pat_{}_{}", &id, "0".repeat(64));
    c.ok(srv.http.status("/api/auth/verify", Some(&forged)).await == 401, "forged secret → 401");
    let cb = login("bob@ex.com").await;
    let tb = s(&srv.j("POST", "/api/auth/tokens", Some(json!({ "name": "b", "scopes": ["vms:read"] })), &cb).await["token"]);
    c.ok(srv.http.status("/api/vms/offvm/xml", Some(&tb)).await == 200, "bob token valid");
    c.ok(srv.k("DELETE", &format!("/api/users/{bob}"), None).await["ok"] == true, "bob deactivated");
    c.ok(srv.http.status("/api/vms/offvm/xml", Some(&tb)).await == 401, "deactivated account → token 401");
    c.ok(srv.k("POST", &format!("/api/users/{bob}/enable"), None).await["ok"] == true, "bob reactivated");
    c.ok(srv.http.status("/api/vms/offvm/xml", Some(&tb)).await == 401, "reactivation: the token stays revoked");

    // ---- Documentation
    let doc = srv.j("GET", "/api/openapi.json", None, "").await;
    c.ok(doc["paths"]["/api/vms/{name}/action"]["post"]["x-kisavm-scopes"] == json!(["vms:power"]), "OpenAPI : x-kisavm-scopes");
    c.ok(doc["components"]["securitySchemes"]["patAuth"].is_object(), "OpenAPI : patAuth");

    c.finish("e2e-api-tokens");
}
