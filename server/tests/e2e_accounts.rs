//! E2E accounts (port of `tests/e2e-accounts.ts`): onboarding, profile,
//! avatar, sessions, admin management, hypervisors, TOTP, email change.
//! Fake `virsh`/`ssh`/`ssh-keyscan`: `tests/fakebin-hv`.

mod common;
use common::*;
use hmac::{KeyInit as _, Mac as _};
use serde_json::{Value, json};

fn b32dec(s: &str) -> Vec<u8> {
    const ABC: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let (mut acc, mut bits, mut out) = (0u32, 0u32, Vec::new());
    for ch in s.trim_end_matches('=').to_ascii_uppercase().chars() {
        let v = ABC.find(ch).expect("base32") as u32;
        acc = (acc << 5) | v;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

fn totp_now(secret: &str) -> String {
    let ctr = (now_ms() / 30_000) as u64;
    let mut mac = hmac::Hmac::<sha1::Sha1>::new_from_slice(&b32dec(secret)).unwrap();
    mac.update(&ctr.to_be_bytes());
    let h = mac.finalize().into_bytes();
    let o = (h[h.len() - 1] & 0xf) as usize;
    let v = u32::from_be_bytes([h[o], h[o + 1], h[o + 2], h[o + 3]]) & 0x7fff_ffff;
    format!("{:06}", v % 1_000_000)
}

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_accounts() {
    let t = tempdir("e2e-acct-");
    let dir = t.path();
    let ssh_dir = dir.join("ssh");
    let state = dir.join("hvstate");
    std::fs::create_dir_all(&ssh_dir).unwrap();
    std::fs::create_dir_all(&state).unwrap();
    // Throwaway host key for the fake keyscan (real key => real fingerprint).
    let host = gen_key();
    let pubk = pub_line(&host, "fake");
    let mut parts = pubk.split_whitespace();
    std::fs::write(dir.join("publine"), format!("fakehv {} {}\n", parts.next().unwrap(), parts.next().unwrap())).unwrap();
    let key = "d".repeat(40);
    let srv = Server::start(
        dir,
        ServerOpts::new(&key)
            .fakebin("fakebin-hv")
            .env("SSH_KEY_FILE", ssh_dir.join("id_hv"))
            .env("SSH_KNOWN_HOSTS_FILE", dir.join("known_hosts"))
            .env("FAKE_STATE", &state)
            .env("FAKE_PUBLINE", dir.join("publine")),
    )
    .await;
    let mut c = Checks::new();
    let api = srv.base.clone();

    // ---- Onboarding ----
    c.ok(srv.j("GET", "/api/onboarding", None, "").await["needed"] == true, "onboarding required on empty database");
    c.ok(
        srv.j("POST", "/api/onboarding/admin", Some(json!({ "first_name": "A", "last_name": "Root", "email": "root@ex.com", "password": "x" })), "").await["ok"] != true,
        "onboarding weak password rejected",
    );
    let adm = srv.j("POST", "/api/onboarding/admin", Some(json!({ "first_name": "Ada", "last_name": "Root", "email": "root@ex.com", "password": PASSWORD })), "").await;
    c.ok(adm["ok"] == true && adm["setupToken"].as_str().is_some_and(|t| t.len() >= 32), "onboarding admin created + setupToken");
    let st = s(&adm["setupToken"]);
    c.ok(
        srv.j("POST", "/api/onboarding/admin", Some(json!({ "first_name": "X", "last_name": "Y", "email": "x@ex.com", "password": PASSWORD })), "").await["ok"] != true,
        "2nd admin onboarding rejected (409)",
    );
    // Incident 2026-10-10: a dead hypervisor must never overwrite legacy.
    let dead = srv
        .j(
            "POST",
            "/api/onboarding/hypervisor",
            Some(json!({ "setupToken": st, "name": "default", "uri": "qemu+ssh://root@dead.invalid/system", "ssh": "root@dead.invalid", "pool": "default" })),
            "",
        )
        .await;
    c.ok(dead["ok"] != true, "onboarding dead hv rejected (no write)");
    {
        let db = Seed::open(&dir.join("users.db"));
        let uri: Option<String> = db.conn.query_row("SELECT uri FROM hypervisors WHERE id = 'legacy'", [], |r| r.get(0)).ok();
        c.ok(uri.as_deref() == Some(""), "legacy intact after rejection (still local)");
    }
    c.ok(srv.j("POST", "/api/onboarding/hypervisor", Some(json!({ "setupToken": "nope" })), "").await["ok"] != true, "invalid setupToken rejected");
    let oh = srv
        .j("POST", "/api/onboarding/hypervisor", Some(json!({ "setupToken": st, "name": "default", "uri": "", "ssh": "", "pool": "default" })), "")
        .await;
    c.ok(oh["ok"] == true && oh["test"]["virshOk"] == true, "onboarding local hv tested");
    c.ok(srv.j("POST", "/api/onboarding/finish", Some(json!({ "setupToken": "nope" })), "").await["ok"] != true, "finish wrong token rejected");
    c.ok(srv.j("POST", "/api/onboarding/finish", Some(json!({ "setupToken": st })), "").await["ok"] == true, "onboarding finished");
    c.ok(srv.j("GET", "/api/onboarding", None, "").await["needed"] == false, "onboarding not required afterwards");

    // ---- Admin login + profile ----
    let root_login = json!({ "email": "root@ex.com", "password": PASSWORD });
    let login = srv.j("POST", "/api/auth/user-login", Some(root_login.clone()), "").await;
    c.ok(login["ok"] == true && login["role"] == "admin" && login["first_name"] == "Ada", "admin login (role + profile)");
    let ss = s(&login["session"]);
    c.ok(srv.j("PUT", "/api/auth/profile", Some(json!({ "first_name": "", "last_name": "X" })), &ss).await["ok"] != true, "empty profile rejected");
    c.ok(srv.j("PUT", "/api/auth/profile", Some(json!({ "first_name": "Ada", "last_name": "Lovelace" })), &ss).await["ok"] == true, "profile updated");
    c.ok(srv.j("GET", "/api/auth/verify", None, &ss).await["last_name"] == "Lovelace", "verify returns the profile");
    c.ok(srv.j("GET", "/api/auth/verify", None, &ss).await["user_id"].as_str().is_some_and(|i| i.len() == 16), "verify returns user_id");

    // ---- Avatar ----
    let upload = |name: &'static str, ctype: &'static str, data: Vec<u8>| {
        let (ct, body) = multipart_file("avatar", name, ctype, &data);
        let rb = srv.http.client.post(format!("{api}/api/auth/avatar")).header("Authorization", format!("Bearer {ss}")).header("Content-Type", ct).body(body);
        async move { rb.send().await.expect("avatar").json::<Value>().await.expect("avatar json") }
    };
    let bad_r = upload("x.svg", "image/svg+xml", b"<svg></svg>".to_vec()).await;
    c.ok(bad_r["ok"] != true, "svg avatar rejected");
    let png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
    let good_r = upload("a.png", "image/png", png).await;
    c.ok(good_r["ok"] == true, "png avatar accepted");
    let av_id = s(&srv.j("GET", "/api/auth/verify", None, &ss).await["user_id"]);
    c.ok(srv.http.status("/api/avatar/me", Some(&ss)).await == 200, "GET avatar/me 200");
    c.ok(!av_id.is_empty() && srv.http.status(&format!("/api/avatar/{av_id}"), None).await == 200, "GET avatar public by id (img without auth)");
    c.ok(srv.http.status("/api/avatar/zzz", None).await == 401, "GET avatar without auth rejected");
    c.ok(srv.http.status("/api/avatar/0000000000000000", Some(&ss)).await == 404, "GET avatar unknown id 404");
    c.ok(srv.j("DELETE", "/api/auth/avatar", None, &ss).await["ok"] == true, "avatar deleted");
    c.ok(srv.http.status("/api/avatar/me", Some(&ss)).await == 404, "avatar 404 after deletion");

    // ---- Sessions ----
    let s1 = srv.j("GET", "/api/auth/sessions", None, &ss).await;
    c.ok(
        s1["ok"] == true && s1["sessions"].as_array().is_some_and(|a| a.len() == 1) && s1["sessions"][0]["current"] == true,
        "sessions: 1 current",
    );
    let login2 = srv.j("POST", "/api/auth/user-login", Some(root_login.clone()), "").await;
    let s2 = s(&login2["session"]);
    let sessions = srv.j("GET", "/api/auth/sessions", None, &ss).await;
    let other = sessions["sessions"].as_array().and_then(|a| a.iter().find(|x| x["current"] != true).cloned()).unwrap_or(Value::Null);
    c.ok(other["id"].as_str().is_some_and(|i| i.len() == 16), "sessions: 2nd listed with id");
    c.ok(srv.j("DELETE", &format!("/api/auth/sessions/{}", s(&other["id"])), None, &ss).await["ok"] == true, "other session revoked");
    c.ok(srv.j("GET", "/api/auth/verify", None, &s2).await["ok"] != true, "revoked session → 401");
    let cur_id = s(&srv.j("GET", "/api/auth/sessions", None, &ss).await["sessions"][0]["id"]);
    c.ok(srv.j("DELETE", &format!("/api/auth/sessions/{cur_id}"), None, &ss).await["ok"] != true, "current session cannot be revoked (400)");
    // ---- Sessions: rename ----
    let sid = s(&srv.j("GET", "/api/auth/sessions", None, &ss).await["sessions"][0]["id"]);
    let rn1 = srv.j("PUT", &format!("/api/auth/sessions/{sid}"), Some(json!({ "label": "MacBook living room" })), &ss).await;
    c.ok(rn1["ok"] == true && rn1["label"] == "MacBook living room", "rename session");
    let rn_list = srv.j("GET", "/api/auth/sessions", None, &ss).await;
    c.ok(rn_list["sessions"][0]["label"] == "MacBook living room", "label read back in list");
    c.ok(
        srv.j("PUT", &format!("/api/auth/sessions/{}", s(&rn_list["sessions"][0]["id"])), Some(json!({ "label": "x".repeat(70) })), &ss).await["label"]
            .as_str()
            .is_some_and(|l| l.chars().count() == 64),
        "label truncated to 64",
    );
    c.ok(
        srv.j("PUT", "/api/auth/sessions/ffffffffffffffff", Some(json!({ "label": "nope" })), &ss).await["ok"] != true,
        "rename unknown session → 404",
    );
    // ---- Sessions: client (browser/OS/device/language from the headers) ----
    const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    let lg_chrome: Value = srv
        .http
        .client
        .post(format!("{api}/api/auth/user-login"))
        .header("Content-Type", "application/json")
        .header("User-Agent", CHROME_UA)
        .header("Accept-Language", "fr-FR,fr;q=0.9")
        .body(root_login.to_string())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    c.ok(lg_chrome["ok"] == true && lg_chrome["session"].as_str().is_some_and(|s| !s.is_empty()), "login with custom UA");
    let mine_list = srv.j("GET", "/api/auth/sessions", None, &s(&lg_chrome["session"])).await;
    let mine = mine_list["sessions"].as_array().and_then(|a| a.iter().find(|x| x["current"] == true).cloned()).unwrap_or(Value::Null);
    c.ok(
        mine["client"]["browser"] == "Chrome 131" && mine["client"]["os"] == "Windows" && mine["client"]["device"] == "desktop" && mine["client"]["lang"] == "fr-FR",
        "session exposes the parsed client",
    );

    // ---- Admin management ----
    let cu = srv.k("POST", "/api/users", Some(json!({ "email": "u2@ex.com", "first_name": "U", "last_name": "Two", "role": "user" }))).await;
    c.ok(cu["ok"] == true && cu["user"]["role"] == "user", "user creation with profile");
    let u2 = s(&cu["user"]["id"]);
    c.ok(srv.k("POST", "/api/users", Some(json!({ "email": "u2@ex.com" }))).await["ok"] != true, "duplicate email rejected");
    c.ok(srv.k("PUT", &format!("/api/users/{u2}"), Some(json!({ "role": "super" }))).await["ok"] != true, "invalid role rejected");
    c.ok(srv.k("PUT", &format!("/api/users/{u2}"), Some(json!({ "role": "admin" }))).await["ok"] == true, "promotion admin");
    c.ok(srv.k("PUT", &format!("/api/users/{u2}"), Some(json!({ "email": "root@ex.com" }))).await["ok"] != true, "duplicate email rejected");
    // self-demotion forbidden (root admin session)
    let users = srv.k("GET", "/api/users", None).await;
    let me_id = users["users"].as_array().and_then(|a| a.iter().find(|u| u["email"] == "root@ex.com")).map(|u| s(&u["id"])).unwrap_or_default();
    c.ok(srv.j("PUT", &format!("/api/users/{me_id}"), Some(json!({ "role": "user" })), &ss).await["ok"] != true, "self-demotion rejected");
    // last admin: demote U2 (2 admins) ok, then root becomes last -> rejected
    c.ok(srv.k("PUT", &format!("/api/users/{u2}"), Some(json!({ "role": "user" }))).await["ok"] == true, "demotion of 2nd admin ok");
    c.ok(srv.j("PUT", &format!("/api/users/{me_id}"), Some(json!({ "role": "user" })), &ss).await["ok"] != true, "last admin protected");
    // reset + login user2
    let rst = srv.k("POST", &format!("/api/users/{u2}/reset"), None).await;
    c.ok(rst["ok"] == true && rst["inviteUrl"].as_str().is_some_and(|u| u.contains("#/set-password?token=")), "admin reset → link");
    let token = s(&rst["inviteUrl"]).split("token=").nth(1).unwrap_or_default().to_string();
    c.ok(
        srv.j("POST", "/api/auth/set-password", Some(json!({ "token": token, "password": "OtherPassword123" })), "").await["ok"] == true,
        "set-password via reset",
    );
    // Short mail link (/r/<token>) → redirect to the SPA page.
    let short_r = srv.http.client.get(format!("{api}/r/{token}")).send().await.unwrap();
    let loc = short_r.headers().get("location").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    c.ok(short_r.status().as_u16() == 302 && loc == format!("/#/set-password?token={token}"), "short link /r/<token> → redirect");
    // A link already served must not stay valid; the code lets the UI
    // offer "resend a link" instead of a dead end.
    let reused = srv.j("POST", "/api/auth/set-password", Some(json!({ "token": token, "password": "OtherPassword123" })), "").await;
    c.ok(reused["ok"] != true && reused["code"] == "invalid", "token already used → code invalid");
    let lu2 = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "u2@ex.com", "password": "OtherPassword123" })), "").await;
    c.ok(lu2["ok"] == true && lu2["role"] == "user", "user2 login after reset");
    // assignment + hard delete with transfer
    c.ok(srv.k("PUT", &format!("/api/users/{u2}/vms"), Some(json!({ "vms": [{ "vm": "testvm" }] }))).await["ok"] == true, "vm assignment to user2");
    c.ok(srv.k("DELETE", &format!("/api/users/{u2}?hard=true"), None).await["ok"] != true, "hard delete without transfer rejected");
    c.ok(srv.k("DELETE", &format!("/api/users/{u2}?hard=true&transfer={me_id}"), None).await["ok"] == true, "hard delete with transfer");
    let users_after = srv.k("GET", "/api/users", None).await;
    let ua = users_after["users"].as_array().cloned().unwrap_or_default();
    c.ok(!ua.iter().any(|u| u["id"] == u2.as_str()), "user2 deleted");
    c.ok(
        ua.iter().find(|u| u["id"] == me_id.as_str()).and_then(|u| u["vms"].as_array()).is_some_and(|v| v.iter().any(|x| x == "testvm")),
        "vm transferred to root",
    );
    c.ok(srv.j("GET", "/api/auth/verify", None, &s(&lu2["session"])).await["ok"] != true, "sessions of the deleted user revoked");

    // ---- Hypervisors ----
    let hvs = |v: &Value| v["hypervisors"].as_array().cloned().unwrap_or_default();
    let hvs0 = srv.k("GET", "/api/hypervisors", None).await;
    c.ok(hvs0["ok"] == true && hvs(&hvs0).iter().any(|h| h["id"] == "legacy"), "legacy imported from Nix/env");
    c.ok(
        srv.k("POST", "/api/hypervisors", Some(json!({ "name": "bad name!", "uri": "", "ssh": "", "pool": "default" }))).await["ok"] != true,
        "invalid node name rejected",
    );
    let hc = srv
        .k("POST", "/api/hypervisors", Some(json!({ "name": "hv2", "uri": "qemu+ssh://root@fakehv/system", "ssh": "root@fakehv", "pool": "default" })))
        .await;
    c.ok(hc["ok"] == true && hc["hypervisor"]["id"].as_str().is_some_and(|i| !i.is_empty()), "node creation (inactive)");
    let hid = s(&hc["hypervisor"]["id"]);
    c.ok(ssh_dir.join(format!("hv-{hid}")).exists() && ssh_dir.join(format!("hv-{hid}.pub")).exists(), "dedicated key generated");
    let ht = srv.k("POST", &format!("/api/hypervisors/{hid}/test"), None).await;
    c.ok(
        ht["ok"] == true
            && ht["test"]["fingerprint"].as_str().is_some_and(|f| f.starts_with("SHA256:"))
            && ht["test"]["virshOk"] == true
            && ht["test"]["sshOk"] == true
            && ht["test"]["trusted"] == false,
        "node test (fingerprint + reachable, not trusted)",
    );
    c.ok(
        srv.k("POST", &format!("/api/hypervisors/{hid}/trust"), Some(json!({ "fingerprint": "SHA256:FAKE" }))).await["ok"] != true,
        "trust wrong fingerprint rejected",
    );
    c.ok(
        srv.k("POST", &format!("/api/hypervisors/{hid}/trust"), Some(json!({ "fingerprint": ht["test"]["fingerprint"] }))).await["ok"] == true,
        "trust correct fingerprint",
    );
    let hvs1 = srv.k("GET", "/api/hypervisors", None).await;
    c.ok(hvs(&hvs1).iter().find(|h| h["id"] == hid.as_str()).is_some_and(|h| h["active"] == 1), "node activated after trust");
    // Nix fallback: disabling a node never cuts the panel.
    c.ok(srv.k("PUT", &format!("/api/hypervisors/{hid}"), Some(json!({ "active": false }))).await["ok"] == true, "toggle off");
    let hvs_off = srv.k("GET", "/api/hypervisors", None).await;
    c.ok(hvs(&hvs_off).iter().any(|h| h["id"] == hid.as_str() && h["active"] == 0), "inactive node listed");
    c.ok(hvs(&hvs_off).iter().any(|h| h["id"] == "legacy"), "fallback: legacy still served");
    c.ok(srv.k("POST", "/api/hypervisors/reload", None).await["ok"] == true, "reload with inactive");
    c.ok(srv.k("PUT", &format!("/api/hypervisors/{hid}"), Some(json!({ "active": true }))).await["ok"] == true, "toggle on");
    // Regression: the "legacy" id (non-hex) must match the :id routes (404 "unknown route" otherwise).
    c.ok(srv.k("PUT", "/api/hypervisors/legacy", Some(json!({ "active": true }))).await["ok"] == true, "toggle on legacy (id non-hex)");
    let hvs_leg = srv.k("GET", "/api/hypervisors", None).await;
    c.ok(hvs(&hvs_leg).iter().find(|h| h["id"] == "legacy").is_some_and(|h| h["active"] == 1), "active legacy listed");
    c.ok(
        srv.k("PUT", &format!("/api/hypervisors/{hid}"), Some(json!({ "name": "hv2b", "uri": "qemu+ssh://root@fakehv/system", "ssh": "root@fakehv", "pool": "default" })))
            .await["ok"]
            == true,
        "node rename",
    );
    c.ok(srv.k("POST", "/api/hypervisors/reload", None).await["ok"] == true, "reload HV");
    std::fs::write(state.join("vms"), "somevm\n").unwrap();
    c.ok(srv.k("DELETE", &format!("/api/hypervisors/{hid}"), None).await["ok"] != true, "node deletion with VMs rejected");
    let _ = std::fs::remove_file(state.join("vms"));
    c.ok(srv.k("DELETE", &format!("/api/hypervisors/{hid}"), None).await["ok"] == true, "empty node deletion");
    c.ok(!ssh_dir.join(format!("hv-{hid}")).exists(), "node key deleted");
    c.ok(hvs(&srv.k("GET", "/api/hypervisors", None).await).iter().all(|h| h["id"] != hid.as_str()), "node gone from the list");

    // ---- TOTP: setup alone enables nothing (lockout non-regression) ----
    let ts0 = srv.j("GET", "/api/auth/totp-setup", None, &ss).await;
    c.ok(
        ts0["ok"] == true && ts0["secret"].as_str().is_some_and(|x| !x.is_empty()) && ts0["url"].as_str().is_some_and(|u| u.starts_with("otpauth://")),
        "totp setup → secret + url",
    );
    let lplain = srv.j("POST", "/api/auth/user-login", Some(root_login.clone()), "").await;
    c.ok(lplain["ok"] == true && lplain["session"].as_str().is_some_and(|x| !x.is_empty()), "setup only: login without code OK");
    c.ok(srv.j("POST", "/api/auth/totp-enable", Some(json!({ "code": "000000" })), &ss).await["ok"] != true, "enable wrong code rejected");
    let lplain2 = srv.j("POST", "/api/auth/user-login", Some(root_login.clone()), "").await;
    c.ok(lplain2["ok"] == true, "after failure: still without code");
    let ts1 = srv.j("GET", "/api/auth/totp-setup", None, &ss).await;
    let secret = s(&ts1["secret"]);
    c.ok(srv.j("POST", "/api/auth/totp-enable", Some(json!({ "code": totp_now(&secret) })), &ss).await["ok"] == true, "enable bon code");
    let lnototp = srv.j("POST", "/api/auth/user-login", Some(root_login.clone()), "").await;
    c.ok(lnototp["ok"] != true, "TOTP active: login without code rejected");
    let ltotp = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "root@ex.com", "password": PASSWORD, "totp": totp_now(&secret) })), &ss).await;
    c.ok(ltotp["ok"] == true && ltotp["session"].as_str().is_some_and(|x| !x.is_empty()), "login with code OK");
    c.ok(srv.j("POST", "/api/auth/totp-disable", Some(json!({ "password": "wrong-pass" })), &ss).await["ok"] != true, "disable with wrong password rejected");
    c.ok(srv.j("POST", "/api/auth/totp-disable", Some(json!({ "password": PASSWORD })), &ss).await["ok"] == true, "TOTP disabled");
    let lplain3 = srv.j("POST", "/api/auth/user-login", Some(root_login.clone()), "").await;
    c.ok(lplain3["ok"] == true, "after disable: no code OK");

    // ---- Email: change with a code sent to the new email (SMTP off → code in the response) ----
    c.ok(srv.j("POST", "/api/auth/email-request", Some(json!({ "email": "root@ex.com" })), &ss).await["ok"] != true, "identical email rejected");
    c.ok(srv.j("POST", "/api/auth/email-request", Some(json!({ "email": "pas-un-email" })), &ss).await["ok"] != true, "invalid email rejected");
    let erq = srv.j("POST", "/api/auth/email-request", Some(json!({ "email": "newroot@ex.com" })), &ss).await;
    let code = s(&erq["code"]);
    c.ok(
        erq["ok"] == true && erq["mailed"] == false && code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()),
        "code generated (SMTP off)",
    );
    c.ok(srv.j("POST", "/api/auth/email-confirm", Some(json!({ "code": "000000" })), &ss).await["ok"] != true, "wrong code rejected");
    let ecf = srv.j("POST", "/api/auth/email-confirm", Some(json!({ "code": code })), &ss).await;
    c.ok(ecf["ok"] == true && ecf["email"] == "newroot@ex.com", "email changed");
    c.ok(srv.j("POST", "/api/auth/email-confirm", Some(json!({ "code": code })), &ss).await["ok"] != true, "single-use code");
    c.ok(srv.j("GET", "/api/auth/verify", None, &ss).await["email"] == "newroot@ex.com", "verify returns the new email");
    let lnew = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "newroot@ex.com", "password": PASSWORD })), "").await;
    c.ok(lnew["ok"] == true, "login with new email");
    c.finish("e2e accounts");
}
