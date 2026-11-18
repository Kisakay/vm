//! Public account routes - login, set-password, reset request (port of
//! `src/accounts-public.ts`) - plus the password hashing shared by every
//! account route.

use crate::auth::{self, SessRec};
use crate::config::cfg;
use crate::ctx::{Req, jstr};
use crate::db::{Db, UserRow, udb};
use crate::error::{ApiError, Handled, bad, done, json_status};
use crate::parse::{is_valid_email, password_policy};
use crate::tickets::now_ms;
use crate::types::Role;
use argon2::{Algorithm, Argon2, Params, PasswordHasher, PasswordVerifier, Version};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

// ------------------------------------------------------------ passwords

/// Same parameters as `Bun.password.hash` (argon2id, 64 MiB, t=2, p=1), so
/// new hashes cost the same as the existing ones and the decoy matches.
fn argon() -> Argon2<'static> {
    Argon2::new(Algorithm::Argon2id, Version::V0x13, Params::new(65536, 2, 1, None).expect("argon2 params"))
}

/// argon2id PHC string.
pub fn hash_password_sync(pw: &str) -> Result<String, String> {
    argon().hash_password(pw.as_bytes()).map(|h| h.to_string()).map_err(|e| e.to_string())
}

/// Verify against an existing hash: argon2 (id/i/d) PHC strings from Bun or
/// from us, and bcrypt `$2a/$2b/$2y`. Bun pre-hashes bcrypt passwords longer
/// than 72 bytes with SHA-512 (raw digest); both forms are tried.
pub fn verify_password_sync(pw: &str, hash: &str) -> bool {
    if hash.starts_with("$argon2") {
        return Argon2::default().verify_password(pw.as_bytes(), hash).is_ok();
    }
    if hash.starts_with("$2") {
        if pw.len() > 72 {
            use sha2::Digest;
            let pre = sha2::Sha512::digest(pw.as_bytes());
            if bcrypt::verify(pre.as_slice(), hash).unwrap_or(false) {
                return true;
            }
        }
        return bcrypt::verify(pw.as_bytes(), hash).unwrap_or(false);
    }
    false
}

/// Fixed hash verified when the account does not exist / has no password:
/// the response time no longer tells whether an email is registered.
static DECOY: LazyLock<String> = LazyLock::new(|| hash_password_sync("decoy-anti-enumeration").unwrap_or_default());

pub async fn hash_password(pw: String) -> Result<String, ApiError> {
    tokio::task::spawn_blocking(move || hash_password_sync(&pw))
        .await
        .map_err(|e| bad(format!("hash failed: {e}"), 500))?
        .map_err(|e| bad(format!("hash failed: {e}"), 500))
}

/// `hash = None` → decoy verification (always false, same cost).
pub async fn verify_password(pw: String, hash: Option<String>) -> bool {
    tokio::task::spawn_blocking(move || match hash {
        Some(h) => verify_password_sync(&pw, &h),
        None => {
            let _ = verify_password_sync(&pw, &DECOY);
            false
        }
    })
    .await
    .unwrap_or(false)
}

// ------------------------------------------------------------ shared helpers

/// 48-hex session token (24 random bytes, like `randomBytes(24)`).
pub fn new_session_token() -> String {
    hex::encode(rand::random::<[u8; 24]>())
}

/// Create a 12 h session for an account; returns the raw token.
pub fn open_user_session(r: &Req, u: &UserRow, role: Role) -> String {
    let tok = new_session_token();
    let now = now_ms();
    auth::sess_set_raw(
        &tok,
        SessRec {
            role,
            user_id: Some(u.id.clone()),
            email: Some(u.email.clone()),
            expires: now + auth::session_ttl_ms(),
            created_at: now,
            ip: r.ip.clone(),
            client: auth::client_of(&r.headers),
            label: String::new(),
        },
    );
    tok
}

/// DB role column → session role (anything but "admin" is a user).
pub fn db_role(u: &UserRow) -> Role {
    if u.role == "admin" { Role::Admin } else { Role::User }
}

pub fn audit_req(r: &Req, action: &str, target: &str, detail: &str) {
    crate::audit::audit(action, target, detail, Some(&r.ip));
}

pub fn norm_email(s: &str) -> String {
    s.trim().to_lowercase()
}

/// Email that may be STORED on an account: the format check plus what the
/// SMTP layer accepts as a recipient (no `<>,;:"()[]\` that would be
/// spliced into `RCPT TO:<…>` / `To:`). Lookups keep `is_valid_email`.
pub fn valid_account_email(e: &str) -> bool {
    is_valid_email(e) && crate::smtp::safe_rcpt(e).is_ok()
}

// ------------------------------------------------------------ routes

/// Last self-service reset mail per account (anti mail-bombing, 1/min).
static LAST_RESET: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub async fn public_route(r: &Req) -> Handled {
    let Some(d) = udb() else { return Err(bad("accounts disabled", 503)) };
    public_route_db(d, r).await
}

pub async fn public_route_db(d: &Db, r: &Req) -> Handled {
    let p = r.path.as_str();
    if !matches!(p, "/api/auth/user-login" | "/api/auth/set-password" | "/api/auth/reset-request") {
        return Ok(None);
    }
    let b = r.json().await?;
    match p {
        "/api/auth/user-login" => user_login(d, r, &b).await,
        "/api/auth/set-password" => set_password(d, r, &b).await,
        _ => reset_request(d, r, &b),
    }
}

async fn user_login(d: &Db, r: &Req, b: &serde_json::Value) -> Handled {
    let email = norm_email(&jstr(b, "email"));
    let u = if is_valid_email(&email) { d.get_user_by_email(&email)? } else { None };
    let hash = u.as_ref().and_then(|u| u.pass_hash.clone()).filter(|h| !h.is_empty());
    let hash_ok = verify_password(jstr(b, "password"), hash).await;
    let u = match u {
        Some(u) if u.is_active() && hash_ok => u,
        _ => {
            auth::note_fail(&r.ip);
            audit_req(r, "user-login", if email.is_empty() { "?" } else { &email }, "failed");
            return Err(bad("invalid email or password", 401));
        }
    };
    if let Some(secret) = u.totp_secret.as_deref().filter(|s| !s.is_empty()) {
        // one code = one login (the TS accepted the same code repeatedly).
        if !auth::totp_check(&u.id, secret, &jstr(b, "totp")) {
            auth::note_fail(&r.ip);
            audit_req(r, "user-login", &u.email, "invalid TOTP");
            return Err(bad("invalid TOTP code", 401));
        }
    }
    let role = db_role(&u);
    let sess = open_user_session(r, &u, role);
    audit_req(r, "user-login", &u.email, "12h session");
    done(&json!({
        "ok": true, "session": sess, "role": role.as_str(), "user_id": u.id, "email": u.email,
        "first_name": u.first_name, "last_name": u.last_name, "avatar": u.avatar,
        "expiresIn": auth::session_ttl_ms() / 1000,
    }))
}

async fn set_password(d: &Db, r: &Req, b: &serde_json::Value) -> Handled {
    let pw = jstr(b, "password");
    if let Some(pol) = password_policy(&pw) {
        return Err(bad(pol, 400));
    }
    let raw = jstr(b, "token");
    // Peek first: an invalid/inactive account must not burn the link.
    let Some(peek) = d.peek_token(&raw)? else {
        auth::note_fail(&r.ip);
        audit_req(r, "user-password", "?", "failed: unknown token");
        return Ok(Some(json_status(400, &json!({ "ok": false, "error": "invalid or expired link", "code": "invalid" }))));
    };
    if peek.expired {
        let _ = d.purge_tokens(now_ms());
        audit_req(r, "user-password", "?", "failed: expired link");
        return Ok(Some(json_status(400, &json!({ "ok": false, "error": "link expired", "code": "expired" }))));
    }
    let u = d.get_user_by_id(&peek.user_id)?;
    let Some(u) = u.filter(|u| u.is_active()) else {
        auth::note_fail(&r.ip);
        let who = d.get_user_by_id(&peek.user_id).ok().flatten().map(|u| u.email).unwrap_or_else(|| "?".into());
        audit_req(r, "user-password", &who, "failed: account disabled or deleted");
        return Err(bad("invalid or expired link", 400));
    };
    // Hash BEFORE burning the token: a hashing failure must not consume it.
    let hash = hash_password(pw).await?;
    let Some(c) = d.consume_token(&raw)? else {
        auth::note_fail(&r.ip);
        audit_req(r, "user-password", &u.email, "failed: token already used");
        return Err(bad("invalid or expired link", 400));
    };
    d.set_user_password(&u.id, &hash)?;
    d.delete_user_tokens(&u.id)?;
    // a reset must kick out whoever held a session (stolen token, shared
    // computer…). The TS kept every existing session alive.
    let n = auth::revoke_user_sessions(&u.id, None);
    crate::pat::revoke_all(d, &u.id);
    let kind = if c.kind.is_empty() { peek.kind.clone() } else { c.kind.clone() };
    let what = if kind == "invite" { "initial password set" } else { "password reset" };
    audit_req(r, "user-password", &u.email, &format!("{what}{}", if n > 0 { format!(", {n} session(s) revoked") } else { String::new() }));
    done(&json!({ "ok": true }))
}

fn reset_request(d: &Db, r: &Req, b: &serde_json::Value) -> Handled {
    let email = norm_email(&jstr(b, "email"));
    let u = if is_valid_email(&email) { d.get_user_by_email(&email)? } else { None };
    // Always OK (anti-enumeration). Every active account gets a mail,
    // including invited-but-not-activated ones.
    if let Some(u) = u.filter(|u| u.is_active()) {
        let now = now_ms();
        let send = {
            let mut m = LAST_RESET.lock().unwrap_or_else(|e| e.into_inner());
            m.retain(|_, t| now - *t < 60_000);
            if m.contains_key(&u.id) {
                false
            } else {
                m.insert(u.id.clone(), now);
                true
            }
        };
        if send {
            let raw = d.create_token(&u.id, "reset", cfg().reset_ttl_ms)?;
            tokio::spawn(crate::mailer::send_reset(u.email.clone(), raw));
            audit_req(r, "user-reset", &u.email, if u.pass_hash.is_some() { "link sent" } else { "link sent (not activated yet)" });
        }
    }
    done(&json!({ "ok": true }))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use axum::response::Response;

    // Produced by Bun 1.x: `await Bun.password.hash("CorrectHorse1x")` etc.
    const BUN_ARGON2ID: &str = "$argon2id$v=19$m=65536,t=2,p=1$MJpNnW2NImWPzIH6z0FAZmDb2vp/UmO8paAZpGiaq3o$cIk7Q3jY55bVzbLjJU4YYoq2Uf2nU/OXKmjewBPdeas";
    const BUN_ARGON2I: &str = "$argon2i$v=19$m=65536,t=2,p=1$M7uSHBDAB0Czoz9gtrIaWu66v7C8b/rbeFnNVKrSSUc$JB4ZGI8bBtWO/WIQ2LGq26gij+CZl7a0x/zwTWqjbkA";
    const BUN_BCRYPT: &str = "$2b$04$EKyMks9ZSHNfFSI2F5bi4.sUafXWKnIJKIhGZwMw/HRaL4C9vI3J.";
    /// `Bun.password.hash("A1b".repeat(34), {algorithm:"bcrypt", cost:4})` (102 bytes → SHA-512 pre-hash).
    const BUN_BCRYPT_LONG: &str = "$2b$04$uPvQZ2fX4HRjlKjHG0y21eXr/N1VTiSQdY25.J07VkW2rsqzAegbC";

    pub(crate) async fn body(r: Response) -> (u16, serde_json::Value) {
        let st = r.status().as_u16();
        let b = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        (st, serde_json::from_slice(&b).unwrap_or(serde_json::Value::Null))
    }

    pub(crate) async fn call(d: &Db, path: &str, b: serde_json::Value) -> (u16, serde_json::Value) {
        let r = Req::for_test("POST", path, &b.to_string());
        match public_route_db(d, &r).await {
            Ok(Some(resp)) => body(resp).await,
            Ok(None) => (404, serde_json::Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "ok": false, "error": e.msg })),
        }
    }

    /// Account with a known password (cheap bcrypt hash, verified like Bun's).
    pub(crate) fn user_with_pw(d: &Db, email: &str, role: &str) -> UserRow {
        let u = d.create_user(email, role).unwrap();
        d.set_user_password(&u.id, &bcrypt::hash("GoodPassword123", 4).unwrap()).unwrap();
        d.get_user_by_id(&u.id).unwrap().unwrap()
    }

    #[test]
    fn verifies_bun_hashes() {
        assert!(verify_password_sync("CorrectHorse1x", BUN_ARGON2ID));
        assert!(!verify_password_sync("CorrectHorse1y", BUN_ARGON2ID));
        assert!(verify_password_sync("CorrectHorse1x", BUN_ARGON2I));
        assert!(verify_password_sync("CorrectHorse1x", BUN_BCRYPT));
        assert!(!verify_password_sync("correcthorse1x", BUN_BCRYPT));
        let long = "A1b".repeat(34);
        assert!(verify_password_sync(&long, BUN_BCRYPT_LONG));
        assert!(!verify_password_sync(&long[..72], BUN_BCRYPT_LONG));
        assert!(!verify_password_sync("x", "garbage"));
        assert!(!verify_password_sync("x", ""));
    }

    #[test]
    fn account_email_rules() {
        assert!(valid_account_email("a.b+c@ex.com"));
        assert!(is_valid_email("a@b.co>,<x.yz"), "the format check alone lets it through");
        assert!(!valid_account_email("a@b.co>,<x.yz"));
        assert!(!valid_account_email("\"a\"@b.co"));
    }

    #[test]
    fn new_hashes_are_argon2id_like_bun() {
        let h = hash_password_sync("Secret-Pass-123").unwrap();
        assert!(h.starts_with("$argon2id$v=19$m=65536,t=2,p=1$"), "{h}");
        assert!(verify_password_sync("Secret-Pass-123", &h));
        assert!(!verify_password_sync("Secret-Pass-124", &h));
        assert_ne!(h, hash_password_sync("Secret-Pass-123").unwrap(), "salted");
    }

    #[tokio::test]
    async fn async_wrappers_and_decoy() {
        let h = hash_password("Abcdefghijk1".into()).await.unwrap();
        assert!(verify_password("Abcdefghijk1".into(), Some(h)).await);
        assert!(!verify_password("decoy-anti-enumeration".into(), None).await);
    }

    #[tokio::test]
    async fn login_flow_and_enumeration() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "a@ex.com", "admin");
        let (st, j) = call(&d, "/api/auth/user-login", json!({"email":" A@EX.com ","password":"GoodPassword123"})).await;
        assert_eq!(st, 200, "{j}");
        assert_eq!(j["role"], "admin");
        assert_eq!(j["user_id"], u.id.as_str());
        assert_eq!(j["expiresIn"], 7 * 24 * 3600); // SESSION_IDLE_HOURS default
        assert_eq!(j["session"].as_str().unwrap().len(), 48);
        assert!(auth::sess_get_raw(j["session"].as_str()).is_some());
        // Same answer for unknown email, wrong password, disabled account.
        let (s1, e1) = call(&d, "/api/auth/user-login", json!({"email":"nobody@ex.com","password":"x"})).await;
        let (s2, e2) = call(&d, "/api/auth/user-login", json!({"email":"a@ex.com","password":"nope"})).await;
        d.set_user_active(&u.id, false).unwrap();
        let (s3, e3) = call(&d, "/api/auth/user-login", json!({"email":"a@ex.com","password":"GoodPassword123"})).await;
        assert_eq!((s1, s2, s3), (401, 401, 401));
        assert_eq!(e1["error"], e2["error"]);
        assert_eq!(e2["error"], e3["error"]);
        // Invited account (no password yet) → same as unknown.
        d.create_user("inv@ex.com", "user").unwrap();
        assert_eq!(call(&d, "/api/auth/user-login", json!({"email":"inv@ex.com","password":""})).await.0, 401);
        auth::clear_fails("127.0.0.1");
    }

    #[tokio::test]
    async fn login_totp_is_single_use() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "t@ex.com", "user");
        let secret = crate::parse::new_totp_secret();
        d.set_user_totp(&u.id, Some(&secret)).unwrap();
        let step = now_ms() / 30_000;
        let code = crate::parse::hotp(&crate::parse::b32decode(&secret).unwrap(), step as u64, 6);
        let (st, j) = call(&d, "/api/auth/user-login", json!({"email":"t@ex.com","password":"GoodPassword123"})).await;
        assert_eq!((st, j["error"].as_str()), (401, Some("invalid TOTP code")));
        let (st, _) = call(&d, "/api/auth/user-login", json!({"email":"t@ex.com","password":"GoodPassword123","totp":code})).await;
        assert_eq!(st, 200);
        // replay of the same code refused.
        let (st, _) = call(&d, "/api/auth/user-login", json!({"email":"t@ex.com","password":"GoodPassword123","totp":code})).await;
        assert_eq!(st, 401);
        auth::clear_fails("127.0.0.1");
    }

    #[tokio::test]
    async fn set_password_flow_revokes_sessions() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "s@ex.com", "user");
        let r = Req::for_test("POST", "/x", "");
        let old = open_user_session(&r, &u, Role::User);
        let tok = d.create_token(&u.id, "reset", 60_000).unwrap();
        // Policy first.
        assert_eq!(call(&d, "/api/auth/set-password", json!({"token":tok,"password":"short"})).await.0, 400);
        let (st, j) = call(&d, "/api/auth/set-password", json!({"token":"deadbeef","password":"OtherPassword123"})).await;
        assert_eq!((st, j["code"].as_str()), (400, Some("invalid")));
        let (st, _) = call(&d, "/api/auth/set-password", json!({"token":tok,"password":"OtherPassword123"})).await;
        assert_eq!(st, 200);
        let nu = d.get_user_by_id(&u.id).unwrap().unwrap();
        assert!(nu.pass_hash.unwrap().starts_with("$argon2id$"));
        // the session opened before the reset is gone.
        assert!(auth::sess_get_raw(Some(&old)).is_none());
        // Single use.
        let (st, j) = call(&d, "/api/auth/set-password", json!({"token":tok,"password":"OtherPassword123"})).await;
        assert_eq!((st, j["code"].as_str()), (400, Some("invalid")));
        // Expired link.
        let t2 = d.create_token(&u.id, "invite", -1).unwrap();
        let (st, j) = call(&d, "/api/auth/set-password", json!({"token":t2,"password":"OtherPassword123"})).await;
        assert_eq!((st, j["code"].as_str()), (400, Some("expired")));
        // Disabled account: link not burnt.
        let t3 = d.create_token(&u.id, "reset", 60_000).unwrap();
        d.set_user_active(&u.id, false).unwrap();
        assert_eq!(call(&d, "/api/auth/set-password", json!({"token":t3,"password":"OtherPassword123"})).await.0, 400);
        assert!(d.peek_token(&t3).unwrap().is_some());
        auth::clear_fails("127.0.0.1");
    }

    #[tokio::test]
    async fn reset_request_is_uniform_and_throttled() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "r@ex.com", "user");
        for e in ["r@ex.com", "nobody@ex.com", "not-an-email"] {
            let (st, j) = call(&d, "/api/auth/reset-request", json!({"email":e})).await;
            assert_eq!((st, j["ok"].as_bool()), (200, Some(true)));
        }
        // One token for the real account, the second request within a minute is ignored.
        call(&d, "/api/auth/reset-request", json!({"email":"r@ex.com"})).await;
        let n: i64 = d.conn().query_row("SELECT COUNT(*) FROM acct_tokens WHERE user_id = ?", [&u.id], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    #[tokio::test]
    async fn other_paths_are_not_mine() {
        let d = Db::open_in_memory().unwrap();
        let r = Req::for_test("POST", "/api/auth/other", "{}");
        assert!(public_route_db(&d, &r).await.unwrap().is_none());
        let bad_json = Req::for_test("POST", "/api/auth/user-login", "{nope");
        assert_eq!(public_route_db(&d, &bad_json).await.unwrap_err().status.as_u16(), 400);
    }
}
