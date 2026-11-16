//! E2E claim-admin (port of `tests/e2e-claim-admin.ts`): the API key creates the
//! first admin account, only once, never from a user session.

mod common;
use common::*;
use serde_json::json;

#[tokio::test(flavor = "multi_thread")]
async fn e2e_claim_admin() {
    let t = tempdir("e2e-claim-");
    let key = "e".repeat(40);
    let srv = Server::start(
        t.path(),
        ServerOpts::new(&key).env("SSH_KEY_FILE", t.path().join("id_hv")).env("SSH_KNOWN_HOSTS_FILE", t.path().join("kh")),
    )
    .await;
    let mut c = Checks::new();

    c.ok(srv.k("GET", "/api/auth/verify", None).await["needAdminAccount"] == true, "verify key: needAdminAccount true");
    c.ok(
        srv.k("POST", "/api/auth/claim-admin", Some(json!({ "first_name": "A", "last_name": "B", "email": "not-an-email", "password": PASSWORD }))).await["ok"] != true,
        "claim with invalid email refused",
    );
    c.ok(
        srv.k("POST", "/api/auth/claim-admin", Some(json!({ "first_name": "", "last_name": "B", "email": "a@ex.com", "password": PASSWORD }))).await["ok"] != true,
        "claim with empty first name refused",
    );
    c.ok(
        srv.k("POST", "/api/auth/claim-admin", Some(json!({ "first_name": "A", "last_name": "B", "email": "a@ex.com", "password": "short" }))).await["ok"] != true,
        "claim with weak password refused",
    );
    let cl = srv.k("POST", "/api/auth/claim-admin", Some(json!({ "first_name": "Ada", "last_name": "Min", "email": "admin@ex.com", "password": PASSWORD }))).await;
    c.ok(
        cl["ok"] == true && cl["role"] == "admin" && cl["session"].as_str().is_some_and(|s| s.len() >= 32) && cl["needAdminAccount"] == false,
        "claim ok + direct admin session",
    );
    let s = cl["session"].as_str().unwrap_or_default().to_string();
    let v = srv.j("GET", "/api/auth/verify", None, &s).await;
    c.ok(v["ok"] == true && v["email"] == "admin@ex.com" && v["needAdminAccount"] == false, "verify session admin : email + flag false");
    c.ok(
        srv.k("POST", "/api/auth/claim-admin", Some(json!({ "first_name": "X", "last_name": "Y", "email": "x@ex.com", "password": PASSWORD }))).await["ok"] != true,
        "2nd claim refused (409)",
    );
    // A non-admin account cannot claim.
    let cu = srv.j("POST", "/api/users", Some(json!({ "email": "u@ex.com" })), &s).await;
    let uid = cu["user"]["id"].as_str().unwrap_or_default().to_string();
    let rst = srv.j("POST", &format!("/api/users/{uid}/reset"), None, &s).await;
    let token = rst["inviteUrl"].as_str().unwrap_or_default().split("token=").nth(1).unwrap_or_default().to_string();
    srv.j("POST", "/api/auth/set-password", Some(json!({ "token": token, "password": "OtherPassword123" })), "").await;
    let lu = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "u@ex.com", "password": "OtherPassword123" })), "").await;
    c.ok(
        srv.j(
            "POST",
            "/api/auth/claim-admin",
            Some(json!({ "first_name": "Z", "last_name": "Z", "email": "z@ex.com", "password": PASSWORD })),
            lu["session"].as_str().unwrap_or_default(),
        )
        .await["ok"]
            != true,
        "claim by user session refused (403)",
    );
    c.finish("e2e claim-admin");
}
