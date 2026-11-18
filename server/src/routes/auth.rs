//! `/api/auth/*` (session, own credentials, email change) + `/api/smtp-test`
//! - port of `src/routes/auth.ts`.

use crate::accounts::{hash_password, new_session_token, norm_email, open_user_session, verify_password};
use crate::auth::{self, SessRec};
use crate::ctx::{Ctx, jstr};
use crate::db::{Db, is_unique_violation, udb};
use crate::error::{ApiError, Handled, bad, done};
use crate::onboarding::{ADMIN_CREATION, need_admin_db};
use crate::parse::{new_totp_secret, password_policy, totp_account_url, validate_profile_name};
use crate::smtp::{email_change_mail, send_mail, smtp_config_from_env};
use crate::tickets::now_ms;
use crate::types::Role;
use axum::http::Method;
use serde_json::json;

pub async fn handle(c: &Ctx) -> Handled {
    handle_db(c, udb()).await
}

fn need_db(d: Option<&Db>) -> Result<&Db, ApiError> {
    d.ok_or_else(|| bad("accounts disabled", 503))
}

/// Account session (`me.user_id`), else 403.
pub fn user_id(c: &Ctx) -> Result<String, ApiError> {
    c.user_id().map(String::from).ok_or_else(|| bad("user session required", 403))
}

fn me_label(c: &Ctx) -> String {
    c.me.as_ref().and_then(|m| m.email.clone().or_else(|| m.user_id.clone())).unwrap_or_default()
}

/// Revoke every session of the account except the caller's own.
fn revoke_others(c: &Ctx, uid: &str) -> usize {
    let keep = if c.me.as_ref().and_then(|m| m.user_id.as_deref()) == Some(uid) { c.bearer.as_deref() } else { None };
    auth::revoke_user_sessions(uid, keep)
}

pub async fn handle_db(c: &Ctx, d: Option<&Db>) -> Handled {
    let p = c.path.as_str();
    let m = &c.method;

    if p == "/api/auth/verify" && m == Method::GET {
        let mut out = json!({
            "ok": true, "role": c.role.as_str(),
            "user_id": c.user_id(),
            "email": c.me.as_ref().and_then(|m| m.email.clone()),
            "totp": false,
            "needAdminAccount": c.user_id().is_none() && d.is_some_and(need_admin_db),
        });
        if let (Some(uid), Some(d)) = (c.user_id(), d)
            && let Some(u) = d.get_user_by_id(uid)?
        {
            out["totp"] = json!(u.totp_secret.as_deref().is_some_and(|s| !s.is_empty()));
            out["first_name"] = json!(u.first_name);
            out["last_name"] = json!(u.last_name);
            out["avatar"] = json!(u.avatar);
            // Fresh email (an admin may have changed it since login).
            out["email"] = json!(u.email);
        }
        // Personal access token: its effective scopes.
        if let Some(tok) = d.and_then(|d| crate::pat::verify_info(c.bearer.as_deref(), c.role, d)) {
            out["token"] = tok;
        }
        return done(&out);
    }

    if p == "/api/auth/login" && m == Method::POST {
        // an ACCOUNT session could mint an account-less session here,
        // which no account disable / deletion / role change ever revokes.
        if c.user_id().is_some() {
            return Err(bad("API key required", 403));
        }
        let b = c.json().await?;
        let k = auth::keys();
        // API-key requests already passed the gateway's X-TOTP check (a code
        // is single-use now, so the same code cannot be checked twice);
        // an account-less session must provide a fresh code in the body.
        if k.totp_on() && c.me.is_some() && !auth::totp_check("api", &k.totp_secret, &jstr(&b, "totp")) {
            auth::note_fail(&c.ip);
            c.audit("login", c.role.as_str(), "invalid TOTP");
            return Err(bad("invalid TOTP code", 403));
        }
        let sess = new_session_token();
        let now = now_ms();
        auth::sess_set_raw(
            &sess,
            SessRec {
                role: c.role,
                user_id: None,
                email: None,
                expires: now + auth::session_ttl_ms(),
                created_at: now,
                ip: c.ip.clone(),
                client: auth::client_of(&c.headers),
                label: String::new(),
            },
        );
        c.audit("login", c.role.as_str(), "12h session");
        return done(&json!({ "ok": true, "session": sess, "role": c.role.as_str(), "needAdminAccount": d.is_some_and(need_admin_db), "expiresIn": auth::session_ttl_ms() / 1000 }));
    }

    // First admin account: API key (account-less) only.
    if p == "/api/auth/claim-admin" && m == Method::POST {
        if c.role != Role::Admin {
            return Err(bad("admin required", 403));
        }
        if c.user_id().is_some() {
            return Err(bad("API key only (no account)", 403));
        }
        let d = need_db(d)?;
        if !need_admin_db(d) {
            return Err(bad("an admin account already exists", 409));
        }
        let b = c.json().await?;
        let first = jstr(&b, "first_name");
        let last = jstr(&b, "last_name");
        let email = norm_email(&jstr(&b, "email"));
        if validate_profile_name(&first).is_some() || validate_profile_name(&last).is_some() {
            return Err(bad("invalid first/last name (1-64 chars)", 400));
        }
        if !crate::accounts::valid_account_email(&email) {
            return Err(bad("invalid email", 400));
        }
        let pw = jstr(&b, "password");
        if let Some(pol) = password_policy(&pw) {
            return Err(bad(pol, 400));
        }
        let hash = hash_password(pw).await?;
        let _g = ADMIN_CREATION.lock().await;
        if !need_admin_db(d) {
            return Err(bad("an admin account already exists", 409));
        }
        if d.get_user_by_email(&email)?.is_some() {
            return Err(bad("account already exists", 409));
        }
        let u = match d.create_user(&email, "admin") {
            Ok(u) => u,
            Err(e) if is_unique_violation(&e) => return Err(bad("account already exists", 409)),
            Err(e) => return Err(e.into()),
        };
        d.set_user_profile(&u.id, &first, &last)?;
        d.set_user_password(&u.id, &hash)?;
        d.set_meta("onboarded", "1")?;
        let sess = open_user_session(c, &u, Role::Admin);
        c.audit("admin-claim", &u.email, "first admin account (API key)");
        return done(&json!({
            "ok": true, "session": sess, "role": "admin", "user_id": u.id, "email": u.email,
            "first_name": first.trim(), "last_name": last.trim(), "avatar": "",
            "needAdminAccount": false, "expiresIn": auth::session_ttl_ms() / 1000,
        }));
    }

    if p == "/api/auth/session" && m == Method::DELETE {
        let revoked = auth::sess_del_raw(c.bearer.as_deref());
        return done(&json!({ "ok": true, "revoked": revoked }));
    }

    // ---------- own settings (account session) ----------
    if p == "/api/auth/totp-setup" && m == Method::GET {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let secret = new_totp_secret();
        // Pending ONLY: nothing changes at login until a code is validated.
        d.set_user_totp_pending(&uid, Some(&secret))?;
        let email = d.get_user_by_id(&uid)?.map(|u| u.email).or_else(|| c.me.as_ref().and_then(|m| m.email.clone())).unwrap_or_default();
        c.audit("user-totp", &me_label(c), "secret generated (pending validation)");
        return done(&json!({ "ok": true, "secret": secret, "url": totp_account_url(&email, &secret) }));
    }

    if p == "/api/auth/totp-enable" && m == Method::POST {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let b = c.json().await?;
        let u = d.get_user_by_id(&uid)?;
        let pending = match &u {
            Some(u) => d.get_user_totp_pending(&u.id)?,
            None => None,
        };
        // Enrollment proof uses its own replay slot: the same code may then
        // open the first TOTP login of this step.
        let ok = match (&u, &pending) {
            (Some(u), Some(sec)) => auth::totp_check(&format!("enroll:{}", u.id), sec, &jstr(&b, "code")),
            _ => false,
        };
        let Some(u) = u.filter(|_| ok) else {
            if d.get_user_by_id(&uid)?.is_some() {
                d.set_user_totp_pending(&uid, None)?;
            }
            auth::note_fail(&c.ip);
            return Err(bad("invalid code, secret discarded - try again", 400));
        };
        d.set_user_totp(&u.id, pending.as_deref())?;
        d.set_user_totp_pending(&u.id, None)?;
        c.audit("user-totp", &u.email, "TOTP enabled");
        return done(&json!({ "ok": true }));
    }

    if p == "/api/auth/totp-disable" && m == Method::POST {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let b = c.json().await?;
        let u = d.get_user_by_id(&uid)?;
        let hash = u.as_ref().and_then(|u| u.pass_hash.clone()).filter(|h| !h.is_empty());
        let ok = hash.is_some() && verify_password(jstr(&b, "password"), hash).await;
        let Some(u) = u.filter(|_| ok) else {
            auth::note_fail(&c.ip);
            return Err(bad("invalid password", 403));
        };
        d.set_user_totp(&u.id, None)?;
        d.set_user_totp_pending(&u.id, None)?;
        let n = revoke_others(c, &u.id);
        c.audit("user-totp", &u.email, &format!("TOTP disabled, {n} other session(s) revoked"));
        return done(&json!({ "ok": true }));
    }

    if p == "/api/auth/password" && m == Method::POST {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let b = c.json().await?;
        let u = d.get_user_by_id(&uid)?;
        let hash = u.as_ref().and_then(|u| u.pass_hash.clone()).filter(|h| !h.is_empty());
        let ok = hash.is_some() && verify_password(jstr(&b, "current"), hash).await;
        let Some(u) = u.filter(|_| ok) else {
            auth::note_fail(&c.ip);
            return Err(bad("invalid current password", 403));
        };
        let new = jstr(&b, "new");
        if let Some(pol) = password_policy(&new) {
            return Err(bad(pol, 400));
        }
        d.set_user_password(&u.id, &hash_password(new).await?)?;
        d.delete_user_tokens(&u.id)?;
        // other sessions (possibly the reason for the change) are revoked.
        let n = revoke_others(c, &u.id);
        c.audit("user-password", &u.email, &format!("password changed, {n} other session(s) revoked"));
        return done(&json!({ "ok": true }));
    }

    // Email change: 6-digit code sent to the NEW email.
    if p == "/api/auth/email-request" && m == Method::POST {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let Some(u) = d.get_user_by_id(&uid)? else { return Err(bad("account not found", 404)) };
        let b = c.json().await?;
        let email = norm_email(&jstr(&b, "email"));
        if !crate::accounts::valid_account_email(&email) {
            return Err(bad("invalid email", 400));
        }
        if email == u.email {
            return Err(bad("already your email", 400));
        }
        if d.get_user_by_email(&email)?.is_some_and(|t| t.id != u.id) {
            return Err(bad("email already in use", 409));
        }
        if d.get_email_change(&u.id)?.is_some_and(|prev| now_ms() - prev.created < 60_000) {
            return Err(bad("wait a minute before resending a code", 429));
        }
        let code = (100_000 + rand::random::<u32>() % 900_000).to_string();
        d.create_email_change(&u.id, &email, &crate::auth::sha256_hex(&code), 15 * 60_000)?;
        let Some(sc) = smtp_config_from_env() else {
            // No SMTP at all: the code is shown in the UI (documented mode).
            c.audit("user-email", &u.email, &format!("code generated for {email} (SMTP not configured)"));
            return done(&json!({ "ok": true, "mailed": false, "code": code }));
        };
        let mail = email_change_mail(&email, &code);
        if let Err(e) = send_mail(&sc, &email, &mail.subject, &mail.text, &mail.html).await {
            // never hand the code to the requester when SMTP is set up:
            // a failed delivery would otherwise skip the ownership proof.
            d.delete_email_change(&u.id)?;
            c.audit("user-email", &u.email, &format!("cannot send code to {email}: {e}"));
            return Err(bad("cannot send the confirmation code, try again later", 502));
        }
        c.audit("user-email", &u.email, &format!("code sent to {email}"));
        return done(&json!({ "ok": true, "mailed": true }));
    }

    if p == "/api/auth/email-confirm" && m == Method::POST {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let Some(u) = d.get_user_by_id(&uid)? else { return Err(bad("account not found", 404)) };
        let b = c.json().await?;
        let code = jstr(&b, "code").trim().to_string();
        let pend = d.get_email_change(&u.id)?;
        let Some(pend) = pend.filter(|p| p.expires >= now_ms()) else {
            d.delete_email_change(&u.id)?;
            return Err(bad("no pending request (resend a code)", 400));
        };
        if pend.attempts >= 5 {
            d.delete_email_change(&u.id)?;
            auth::note_fail(&c.ip);
            return Err(bad("too many attempts, resend a code", 400));
        }
        let want = hex::decode(&pend.code_hash).unwrap_or_default();
        if !auth::ct_eq(&want, &auth::sha256(code.as_bytes())) {
            d.bump_email_change_attempts(&u.id)?;
            auth::note_fail(&c.ip);
            return Err(bad("invalid code", 400));
        }
        if d.get_user_by_email(&pend.new_email)?.is_some_and(|t| t.id != u.id) {
            return Err(bad("email already in use", 409));
        }
        match d.set_user_email(&u.id, &pend.new_email) {
            Ok(()) => {}
            Err(e) if is_unique_violation(&e) => return Err(bad("email already in use", 409)),
            Err(e) => return Err(e.into()),
        }
        d.delete_email_change(&u.id)?;
        apply_email_change(d, &u.id, &pend.new_email);
        c.audit("user-email", &u.email, &format!("email changed → {}", pend.new_email));
        return done(&json!({ "ok": true, "email": pend.new_email }));
    }

    // SMTP test (admin): sends a fixed mail, the error is returned.
    if p == "/api/smtp-test" && m == Method::POST {
        c.require_admin()?;
        let b = c.json().await?;
        let to = norm_email(&jstr(&b, "to"));
        if !crate::accounts::valid_account_email(&to) {
            return Err(bad("invalid email", 400));
        }
        let Some(sc) = smtp_config_from_env() else { return Err(bad("SMTP not configured (empty SMTP_HOST)", 400)) };
        let text = "Hello,\n\nThis is a test mail sent from the KisaVM panel.\nIf you can read it, the invitation and the reset will work.\n";
        return match send_mail(&sc, &to, "Test SMTP KisaVM", text, "").await {
            Ok(()) => {
                c.audit("smtp-test", &to, "ok");
                done(&json!({ "ok": true }))
            }
            Err(e) => {
                c.audit("smtp-test", &to, &format!("failed: {e}"));
                Err(bad(format!("send failed: {e}"), 500))
            }
        };
    }

    Ok(None)
}

/// After an account's email changed (self-service or admin): sessions show
/// the new address, and invite/reset links mailed to the OLD address die
/// - whoever still reads the old mailbox must not be able to set the
/// password.
pub fn apply_email_change(d: &Db, uid: &str, new_email: &str) {
    for (h, _) in auth::sessions_of_user(uid) {
        auth::sess_update(&h, |s| s.email = Some(new_email.to_string()));
    }
    let _ = d.update_session_email(uid, new_email);
    let _ = d.delete_user_tokens(uid);
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::accounts::tests::{body, user_with_pw};
    use crate::ctx::Req;
    use crate::types::Hv;

    pub(crate) fn hv() -> Hv {
        Hv { id: "legacy".into(), name: "default".into(), uri: String::new(), ssh: String::new(), pool: "default".into(), remote: false }
    }

    /// Context for an account session (session registered in memory).
    pub(crate) fn ctx_user(u: &crate::db::UserRow, method: &str, path: &str, b: &str) -> Ctx {
        let req = Req::for_test(method, path, b);
        let role = crate::accounts::db_role(u);
        let tok = open_user_session(&req, u, role);
        let me = auth::sess_get_raw(Some(&tok));
        Ctx { req, role, me, bearer: Some(tok), is_user_session: role == Role::User, hv: hv(), t: String::new() }
    }

    /// Same session, new request.
    pub(crate) fn again(c: &Ctx, method: &str, path: &str, b: &str) -> Ctx {
        Ctx { req: Req::for_test(method, path, b), role: c.role, me: auth::sess_get_raw(c.bearer.as_deref()), bearer: c.bearer.clone(), is_user_session: c.is_user_session, hv: hv(), t: String::new() }
    }

    /// API-key context (no session).
    pub(crate) fn ctx_key(role: Role, method: &str, path: &str, b: &str) -> Ctx {
        Ctx { req: Req::for_test(method, path, b), role, me: None, bearer: Some("k".repeat(40)), is_user_session: false, hv: hv(), t: String::new() }
    }

    pub(crate) async fn run(c: &Ctx, d: &Db) -> (u16, serde_json::Value) {
        match handle_db(c, Some(d)).await {
            Ok(Some(r)) => body(r).await,
            Ok(None) => (404, serde_json::Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "ok": false, "error": e.msg })),
        }
    }

    #[tokio::test]
    async fn verify_reports_profile_and_claim_flag() {
        let d = Db::open_in_memory().unwrap();
        let k = ctx_key(Role::Admin, "GET", "/api/auth/verify", "");
        let (_, j) = run(&k, &d).await;
        assert_eq!((j["role"].as_str(), j["needAdminAccount"].as_bool()), (Some("admin"), Some(true)));
        let u = user_with_pw(&d, "v@ex.com", "admin");
        d.set_user_profile(&u.id, "Ada", "Love").unwrap();
        let c = ctx_user(&u, "GET", "/api/auth/verify", "");
        let (_, j) = run(&c, &d).await;
        assert_eq!(j["user_id"], u.id.as_str());
        assert_eq!(j["last_name"], "Love");
        assert_eq!(j["needAdminAccount"], false);
        assert_eq!(j["totp"], false);
    }

    #[tokio::test]
    async fn claim_admin_rules() {
        let d = Db::open_in_memory().unwrap();
        let body_ok = json!({"first_name":"Ada","last_name":"Min","email":"admin@ex.com","password":"GoodPassword123"}).to_string();
        assert_eq!(run(&ctx_key(Role::Reader, "POST", "/api/auth/claim-admin", &body_ok), &d).await.0, 403);
        let bad_mail = json!({"first_name":"A","last_name":"B","email":"not-an-email","password":"GoodPassword123"}).to_string();
        assert_eq!(run(&ctx_key(Role::Admin, "POST", "/api/auth/claim-admin", &bad_mail), &d).await.0, 400);
        let (st, j) = run(&ctx_key(Role::Admin, "POST", "/api/auth/claim-admin", &body_ok), &d).await;
        assert_eq!(st, 200, "{j}");
        assert_eq!((j["role"].as_str(), j["needAdminAccount"].as_bool()), (Some("admin"), Some(false)));
        assert!(j["session"].as_str().unwrap().len() >= 32);
        assert_eq!(run(&ctx_key(Role::Admin, "POST", "/api/auth/claim-admin", &body_ok), &d).await.0, 409);
        let u = user_with_pw(&d, "u@ex.com", "user");
        assert_eq!(run(&ctx_user(&u, "POST", "/api/auth/claim-admin", &body_ok), &d).await.0, 403);
    }

    #[tokio::test]
    async fn account_session_cannot_mint_keyless_session() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "l@ex.com", "user");
        assert_eq!(run(&ctx_user(&u, "POST", "/api/auth/login", "{}"), &d).await.0, 403);
    }

    #[tokio::test]
    async fn logout_revokes_current() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "o@ex.com", "user");
        let c = ctx_user(&u, "DELETE", "/api/auth/session", "");
        let (_, j) = run(&c, &d).await;
        assert_eq!(j["revoked"], true);
        assert!(auth::sess_get_raw(c.bearer.as_deref()).is_none());
    }

    #[tokio::test]
    async fn password_change_revokes_other_sessions() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "p@ex.com", "user");
        let other = ctx_user(&u, "GET", "/x", "");
        let c = ctx_user(&u, "POST", "/api/auth/password", &json!({"current":"wrong","new":"NewPassword1"}).to_string());
        assert_eq!(run(&c, &d).await.0, 403);
        let c = again(&c, "POST", "/api/auth/password", &json!({"current":"GoodPassword123","new":"short"}).to_string());
        assert_eq!(run(&c, &d).await.0, 400);
        let c = again(&c, "POST", "/api/auth/password", &json!({"current":"GoodPassword123","new":"NewPassword1"}).to_string());
        assert_eq!(run(&c, &d).await.0, 200);
        // A-1
        assert!(auth::sess_get_raw(other.bearer.as_deref()).is_none());
        assert!(auth::sess_get_raw(c.bearer.as_deref()).is_some());
        let h = d.get_user_by_id(&u.id).unwrap().unwrap().pass_hash.unwrap();
        assert!(crate::accounts::verify_password_sync("NewPassword1", &h));
        auth::clear_fails("127.0.0.1");
    }

    #[tokio::test]
    async fn totp_enrollment() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "totp@ex.com", "user");
        let c = ctx_user(&u, "GET", "/api/auth/totp-setup", "");
        let (_, j) = run(&c, &d).await;
        let secret = j["secret"].as_str().unwrap().to_string();
        assert!(j["url"].as_str().unwrap().starts_with("otpauth://totp/kisavm:totp%40ex.com?"));
        // Setup alone changes nothing.
        assert!(d.get_user_by_id(&u.id).unwrap().unwrap().totp_secret.is_none());
        let bad = again(&c, "POST", "/api/auth/totp-enable", r#"{"code":"000000"}"#);
        assert_eq!(run(&bad, &d).await.0, 400);
        assert!(d.get_user_totp_pending(&u.id).unwrap().is_none(), "secret discarded");
        let (_, j) = run(&again(&c, "GET", "/api/auth/totp-setup", ""), &d).await;
        let secret2 = j["secret"].as_str().unwrap().to_string();
        assert_ne!(secret, secret2);
        let code = crate::parse::hotp(&crate::parse::b32decode(&secret2).unwrap(), (now_ms() / 30_000) as u64, 6);
        let en = again(&c, "POST", "/api/auth/totp-enable", &json!({"code":code}).to_string());
        assert_eq!(run(&en, &d).await.0, 200);
        assert_eq!(d.get_user_by_id(&u.id).unwrap().unwrap().totp_secret.as_deref(), Some(secret2.as_str()));
        let dis = again(&c, "POST", "/api/auth/totp-disable", r#"{"password":"wrong-pass"}"#);
        assert_eq!(run(&dis, &d).await.0, 403);
        let dis = again(&c, "POST", "/api/auth/totp-disable", r#"{"password":"GoodPassword123"}"#);
        assert_eq!(run(&dis, &d).await.0, 200);
        assert!(d.get_user_by_id(&u.id).unwrap().unwrap().totp_secret.is_none());
        auth::clear_fails("127.0.0.1");
    }

    #[tokio::test]
    async fn email_change_flow_kills_old_links() {
        // SMTP_HOST is not set in the test environment: code returned.
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "root@ex.com", "admin");
        let c = ctx_user(&u, "POST", "/api/auth/email-request", r#"{"email":"root@ex.com"}"#);
        assert_eq!(run(&c, &d).await.0, 400);
        assert_eq!(run(&again(&c, "POST", "/api/auth/email-request", r#"{"email":"nope"}"#), &d).await.0, 400);
        user_with_pw(&d, "taken@ex.com", "user");
        assert_eq!(run(&again(&c, "POST", "/api/auth/email-request", r#"{"email":"taken@ex.com"}"#), &d).await.0, 409);
        let (st, j) = run(&again(&c, "POST", "/api/auth/email-request", r#"{"email":"NewRoot@ex.com"}"#), &d).await;
        assert_eq!(st, 200, "{j}");
        assert_eq!(j["mailed"], false);
        let code = j["code"].as_str().unwrap().to_string();
        assert_eq!(code.len(), 6);
        assert_eq!(run(&again(&c, "POST", "/api/auth/email-request", r#"{"email":"other@ex.com"}"#), &d).await.0, 429);
        let reset_link = d.create_token(&u.id, "reset", 60_000).unwrap();
        assert_eq!(run(&again(&c, "POST", "/api/auth/email-confirm", r#"{"code":"000000"}"#), &d).await.0, 400);
        let (st, j) = run(&again(&c, "POST", "/api/auth/email-confirm", &json!({"code":code}).to_string()), &d).await;
        assert_eq!((st, j["email"].as_str()), (200, Some("newroot@ex.com")));
        assert_eq!(auth::sess_get_raw(c.bearer.as_deref()).unwrap().email.as_deref(), Some("newroot@ex.com"));
        // the reset link mailed to the old address is dead.
        assert!(d.peek_token(&reset_link).unwrap().is_none());
        assert_eq!(run(&again(&c, "POST", "/api/auth/email-confirm", &json!({"code":code}).to_string()), &d).await.0, 400);
        auth::clear_fails("127.0.0.1");
    }

    #[tokio::test]
    async fn email_confirm_attempts_are_capped() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "cap@ex.com", "user");
        let c = ctx_user(&u, "POST", "/api/auth/email-request", r#"{"email":"cap2@ex.com"}"#);
        let (_, j) = run(&c, &d).await;
        let code = j["code"].as_str().unwrap().to_string();
        for _ in 0..5 {
            run(&again(&c, "POST", "/api/auth/email-confirm", r#"{"code":"999999x"}"#), &d).await;
        }
        let (st, j) = run(&again(&c, "POST", "/api/auth/email-confirm", &json!({"code":code}).to_string()), &d).await;
        assert_eq!((st, j["error"].as_str()), (400, Some("too many attempts, resend a code")));
        auth::clear_fails("127.0.0.1");
    }

    #[tokio::test]
    async fn self_routes_require_account_session() {
        let d = Db::open_in_memory().unwrap();
        for (m, p) in [("GET", "/api/auth/totp-setup"), ("POST", "/api/auth/password"), ("POST", "/api/auth/email-request")] {
            assert_eq!(run(&ctx_key(Role::Admin, m, p, "{}"), &d).await.0, 403, "{p}");
        }
        assert_eq!(run(&ctx_key(Role::Reader, "POST", "/api/smtp-test", r#"{"to":"a@b.co"}"#), &d).await.0, 403);
        assert_eq!(run(&ctx_key(Role::Admin, "POST", "/api/smtp-test", r#"{"to":"a@b.co"}"#), &d).await.0, 400);
        assert_eq!(run(&ctx_key(Role::Admin, "GET", "/api/vms", ""), &d).await.0, 404);
    }
}
