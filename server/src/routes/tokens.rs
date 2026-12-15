//! Personal access tokens: `/api/auth/scopes`, `/api/auth/tokens[/:id]`
//! (own tokens) and `/api/users/:id/tokens[/:tid]` (admin). Creating and
//! revoking need a real session: the gateway already refuses PATs there
//! (`scopes::ROUTES`), checked again here.

use crate::ctx::{Ctx, jnum, jstr, seg};
use crate::db::{ApiTokenRow, Db, is_unique_violation, sha_token, udb};
use crate::error::{ApiError, Handled, bad, done};
use crate::pat;
use crate::scopes;
use crate::tickets::now_ms;
use axum::http::Method;
use serde_json::{Value, json};

pub async fn handle(c: &Ctx) -> Handled {
    handle_db(c, udb()).await
}

fn need_db(d: Option<&Db>) -> Result<&Db, ApiError> {
    d.ok_or_else(|| bad("accounts disabled", 503))
}

fn account(c: &Ctx) -> Result<String, ApiError> {
    c.user_id().map(String::from).ok_or_else(|| bad("account session required", 403))
}

/// Token management is never done with a token.
fn session_only(c: &Ctx) -> Result<(), ApiError> {
    if c.bearer.as_deref().is_some_and(pat::is_pat) {
        return Err(bad("not available with an API token: sign in to the panel", 403));
    }
    Ok(())
}

fn is_id(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn list_json(d: &Db, user_id: &str) -> Result<Value, ApiError> {
    let now = now_ms();
    let items: Vec<Value> = d.list_api_tokens(user_id)?.iter().map(|t| t.public_json(now)).collect();
    Ok(json!({ "ok": true, "tokens": items, "max": pat::MAX_ACTIVE }))
}

/// Validated creation body: (name, scopes, expires_at).
pub fn check_create(b: &Value, role: crate::types::Role, now: i64) -> Result<(String, Vec<String>, Option<i64>), ApiError> {
    let name = jstr(b, "name").trim().to_string();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(bad("invalid name (1-64 characters)", 400));
    }
    let scopes: Vec<String> = match b.get("scopes") {
        Some(Value::Array(a)) => a.iter().map(|v| v.as_str().map(String::from).ok_or_else(|| bad("scopes must be an array of strings", 400))).collect::<Result<_, _>>()?,
        _ => return Err(bad("scopes must be an array of strings", 400)),
    };
    let scopes = scopes::check_requested(&scopes, role).map_err(|e| bad(e, 400))?;
    let has = |k: &str| b.get(k).is_some_and(|v| !v.is_null());
    let expires_at = match (has("expiresInDays"), has("expiresAt")) {
        (true, true) => return Err(bad("give expiresInDays or expiresAt, not both", 400)),
        (true, false) => match jnum(b, "expiresInDays") {
            Some(n) if n.fract() == 0.0 && (1.0..=3650.0).contains(&n) => Some(now + n as i64 * 86_400_000),
            _ => return Err(bad("invalid expiresInDays (1-3650)", 400)),
        },
        (false, true) => match jnum(b, "expiresAt") {
            Some(t) if t.fract() == 0.0 && (t as i64) > now && (t as i64) <= now + pat::MAX_LIFETIME_MS => Some(t as i64),
            _ => return Err(bad("invalid expiresAt (future date, at most 10 years, ms since epoch)", 400)),
        },
        (false, false) => None,
    };
    Ok((name, scopes, expires_at))
}

pub async fn handle_db(c: &Ctx, d: Option<&Db>) -> Handled {
    let p = c.path.as_str();
    let m = &c.method;

    if p == "/api/auth/scopes" && m == Method::GET {
        let list: Vec<Value> = scopes::allowed_for(c.role).into_iter().map(scopes::scope_json).collect();
        return done(&json!({ "ok": true, "role": c.role.as_str(), "scopes": list }));
    }

    if p == "/api/auth/tokens" && m == Method::GET {
        let uid = account(c)?;
        return done(&list_json(need_db(d)?, &uid)?);
    }

    if p == "/api/auth/tokens" && m == Method::POST {
        session_only(c)?;
        let uid = account(c)?;
        let d = need_db(d)?;
        let now = now_ms();
        let (name, scopes, expires_at) = check_create(&c.json().await?, c.role, now)?;
        let email = d.get_user_by_id(&uid)?.map(|u| u.email).unwrap_or_default();
        // The 32-bit id may collide with another token: draw again.
        for _ in 0..5 {
            let (id, raw) = pat::generate();
            let row = ApiTokenRow {
                id,
                user_id: uid.clone(),
                name: name.clone(),
                token_hash: sha_token(&raw),
                prefix: pat::display_prefix(&raw),
                scopes: scopes.clone(),
                created_at: now,
                last_used_at: None,
                last_used_ip: String::new(),
                expires_at,
                revoked_at: None,
            };
            match d.insert_api_token(&row, pat::MAX_ACTIVE, now) {
                Ok(true) => {
                    let exp = expires_at.map(crate::audit::iso_of_ms).unwrap_or_else(|| "never".into());
                    c.audit("token-create", &email, &format!("{} '{name}' scopes={} expires={exp}", row.prefix, scopes.join(",")));
                    return done(&json!({ "ok": true, "token": raw, "item": row.public_json(now) }));
                }
                Ok(false) => return Err(bad(format!("token limit reached ({} active tokens): revoke one first", pat::MAX_ACTIVE), 409)),
                Err(e) if is_unique_violation(&e) => continue,
                Err(e) => return Err(e.into()),
            }
        }
        return Err(bad("could not allocate a token id, try again", 500));
    }

    if let Some(id) = seg("/api/auth/tokens/:id", p).and_then(|mut v| v.pop())
        && m == Method::DELETE
    {
        session_only(c)?;
        let uid = account(c)?;
        let d = need_db(d)?;
        if !is_id(&id, 8) {
            return Err(bad("token not found", 404));
        }
        let row = d.get_api_token(&id)?.filter(|t| t.user_id == uid);
        let Some(row) = row.filter(|_| d.revoke_api_token(&uid, &id, now_ms()).unwrap_or(false)) else {
            return Err(bad("token not found", 404));
        };
        let email = d.get_user_by_id(&uid)?.map(|u| u.email).unwrap_or_default();
        c.audit("token-revoke", &email, &format!("{} '{}'", row.prefix, row.name));
        return done(&json!({ "ok": true }));
    }

    // ---- admin: someone's tokens
    if let Some(uid) = seg("/api/users/:id/tokens", p).and_then(|mut v| v.pop())
        && m == Method::GET
    {
        c.require_admin()?;
        let d = need_db(d)?;
        if !is_id(&uid, uid.len()) || d.get_user_by_id(&uid)?.is_none() {
            return Err(bad("account not found", 404));
        }
        return done(&list_json(d, &uid)?);
    }

    if let Some(v) = seg("/api/users/:id/tokens/:tid", p)
        && m == Method::DELETE
    {
        c.require_admin()?;
        session_only(c)?;
        let d = need_db(d)?;
        let (uid, tid) = (&v[0], &v[1]);
        let Some(u) = (if is_id(uid, uid.len()) { d.get_user_by_id(uid)? } else { None }) else { return Err(bad("account not found", 404)) };
        let row = if is_id(tid, 8) { d.get_api_token(tid)?.filter(|t| &t.user_id == uid) } else { None };
        let Some(row) = row.filter(|_| d.revoke_api_token(uid, tid, now_ms()).unwrap_or(false)) else {
            return Err(bad("token not found", 404));
        };
        c.audit("token-revoke", &u.email, &format!("{} '{}' (by admin)", row.prefix, row.name));
        return done(&json!({ "ok": true }));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routes::auth::tests::{ctx_key, ctx_user};
    use crate::types::Role;

    async fn run(c: &Ctx, d: &Db) -> (u16, Value) {
        match handle_db(c, Some(d)).await {
            Ok(Some(r)) => crate::accounts::tests::body(r).await,
            Ok(None) => (404, Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "ok": false, "error": e.msg })),
        }
    }

    #[test]
    fn creation_body_validation() {
        let now = 1_000_000;
        let ok = check_create(&json!({"name":" ci ","scopes":["vms:power","vms:read"]}), Role::User, now).unwrap();
        assert_eq!(ok, ("ci".into(), vec!["vms:read".into(), "vms:power".into()], None));
        let days = check_create(&json!({"name":"x","scopes":["vms:read"],"expiresInDays":30}), Role::User, now).unwrap();
        assert_eq!(days.2, Some(now + 30 * 86_400_000));
        let at = check_create(&json!({"name":"x","scopes":["vms:read"],"expiresAt": now + 5}), Role::User, now).unwrap();
        assert_eq!(at.2, Some(now + 5));
        for b in [
            json!({"name":"","scopes":["vms:read"]}),
            json!({"name":"x".repeat(65),"scopes":["vms:read"]}),
            json!({"name":"a\nb","scopes":["vms:read"]}),
            json!({"name":"x","scopes":[]}),
            json!({"name":"x","scopes":"vms:read"}),
            json!({"name":"x","scopes":[1]}),
            json!({"name":"x","scopes":["admin:vms"]}),
            json!({"name":"x","scopes":["vms:read"],"expiresInDays":0}),
            json!({"name":"x","scopes":["vms:read"],"expiresInDays":1.5}),
            json!({"name":"x","scopes":["vms:read"],"expiresInDays":4000}),
            json!({"name":"x","scopes":["vms:read"],"expiresAt": now}),
            json!({"name":"x","scopes":["vms:read"],"expiresAt": now + pat::MAX_LIFETIME_MS + 1}),
            json!({"name":"x","scopes":["vms:read"],"expiresAt": now + 5, "expiresInDays": 3}),
        ] {
            assert_eq!(check_create(&b, Role::User, now).unwrap_err().status.as_u16(), 400, "{b}");
        }
        assert!(check_create(&json!({"name":"x","scopes":["admin:vms"]}), Role::Admin, now).is_ok());
    }

    #[tokio::test]
    async fn own_tokens_lifecycle() {
        let d = Db::open_in_memory().unwrap();
        let u = d.create_user("tok-user@ex.com", "user").unwrap();
        let (st, j) = run(&ctx_user(&u, "GET", "/api/auth/scopes", ""), &d).await;
        assert_eq!(st, 200);
        assert!(j["scopes"].as_array().unwrap().iter().all(|s| s["level"] == "user"));
        assert!(j["scopes"][0]["label"]["en"].is_string());

        let (st, j) = run(&ctx_user(&u, "POST", "/api/auth/tokens", r#"{"name":"ci","scopes":["vms:read"],"expiresInDays":7}"#), &d).await;
        assert_eq!(st, 200, "{j}");
        let raw = j["token"].as_str().unwrap().to_string();
        assert!(pat::parse(&raw).is_some());
        let id = j["item"]["id"].as_str().unwrap().to_string();
        assert!(j["item"].get("token_hash").is_none());

        let (_, l) = run(&ctx_user(&u, "GET", "/api/auth/tokens", ""), &d).await;
        assert_eq!(l["tokens"].as_array().unwrap().len(), 1);
        assert_eq!(l["tokens"][0]["prefix"], pat::display_prefix(&raw));
        assert_eq!(l["max"], pat::MAX_ACTIVE);

        // A user cannot ask for admin scopes; an API key has no account.
        assert_eq!(run(&ctx_user(&u, "POST", "/api/auth/tokens", r#"{"name":"x","scopes":["admin:vms"]}"#), &d).await.0, 400);
        assert_eq!(run(&ctx_key(Role::Admin, "POST", "/api/auth/tokens", r#"{"name":"x","scopes":["vms:read"]}"#), &d).await.0, 403);
        // A PAT can never create or revoke tokens.
        let mut c = ctx_user(&u, "POST", "/api/auth/tokens", r#"{"name":"x","scopes":["vms:read"]}"#);
        c.bearer = Some(raw.clone());
        assert_eq!(run(&c, &d).await.0, 403);

        // Someone else's token is invisible.
        let v = d.create_user("tok-other@ex.com", "user").unwrap();
        assert_eq!(run(&ctx_user(&v, "DELETE", &format!("/api/auth/tokens/{id}"), ""), &d).await.0, 404);
        assert_eq!(run(&ctx_user(&u, "DELETE", "/api/auth/tokens/nothex!", ""), &d).await.0, 404);
        assert_eq!(run(&ctx_user(&u, "DELETE", &format!("/api/auth/tokens/{id}"), ""), &d).await.0, 200);
        assert_eq!(run(&ctx_user(&u, "DELETE", &format!("/api/auth/tokens/{id}"), ""), &d).await.0, 404, "already revoked");
        assert!(pat::authenticate_with(&d, &raw, now_ms()).is_none());
    }

    #[tokio::test]
    async fn cap_of_active_tokens() {
        let d = Db::open_in_memory().unwrap();
        let u = d.create_user("tok-cap@ex.com", "user").unwrap();
        for i in 0..pat::MAX_ACTIVE {
            let (st, _) = run(&ctx_user(&u, "POST", "/api/auth/tokens", &json!({"name": format!("t{i}"), "scopes":["vms:read"]}).to_string()), &d).await;
            assert_eq!(st, 200);
        }
        let (st, j) = run(&ctx_user(&u, "POST", "/api/auth/tokens", r#"{"name":"one too many","scopes":["vms:read"]}"#), &d).await;
        assert_eq!(st, 409, "{j}");
    }

    #[tokio::test]
    async fn admin_lists_and_revokes_someone_elses() {
        let d = Db::open_in_memory().unwrap();
        let root = d.create_user("tok-root@ex.com", "admin").unwrap();
        let u = d.create_user("tok-lent@ex.com", "user").unwrap();
        let (_, j) = run(&ctx_user(&u, "POST", "/api/auth/tokens", r#"{"name":"ci","scopes":["vms:read"]}"#), &d).await;
        let id = j["item"]["id"].as_str().unwrap().to_string();
        let path = format!("/api/users/{}/tokens", u.id);
        let (st, l) = run(&ctx_user(&root, "GET", &path, ""), &d).await;
        assert_eq!((st, l["tokens"][0]["id"].as_str()), (200, Some(id.as_str())));
        assert_eq!(run(&ctx_user(&u, "GET", &path, ""), &d).await.0, 403, "admin only");
        assert_eq!(run(&ctx_user(&root, "GET", "/api/users/abcdef/tokens", ""), &d).await.0, 404);
        assert_eq!(run(&ctx_user(&u, "DELETE", &format!("{path}/{id}"), ""), &d).await.0, 403);
        assert_eq!(run(&ctx_user(&root, "DELETE", &format!("/api/users/{}/tokens/{id}", root.id), ""), &d).await.0, 404, "wrong owner");
        assert_eq!(run(&ctx_user(&root, "DELETE", &format!("{path}/{id}"), ""), &d).await.0, 200);
        assert!(run(&ctx_user(&root, "GET", &path, ""), &d).await.1["tokens"].as_array().unwrap().is_empty());
    }
}
