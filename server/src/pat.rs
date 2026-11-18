//! Personal access tokens: format, verification and the gateway checks.
//!
//! Format: `kvm_pat_<id>_<secret>` - `id` = 8 hex chars (row key, shown in
//! lists), `secret` = 64 hex chars (256 random bits). Only the sha256 of the
//! whole token is stored; verification looks the row up by `id` and
//! compares the digests in constant time.
//!
//! A PAT authenticates as its owner's account with the owner's CURRENT role
//! (read from the DB on every request) and the token's scopes ∩ that role
//! (see `scopes.rs`). It needs no `X-TOTP` (it was created from a session
//! that passed TOTP), shares the IP rate limit / ban of other bearers, and
//! can never create or revoke tokens (those routes are session-only).

use crate::auth::{self, SessRec, ct_eq};
use crate::db::{ApiTokenRow, Db, UserRow, sha_token, udb};
use crate::error::{ApiError, bad};
use crate::scopes::{self, Access};
use crate::tickets::now_ms;
use crate::types::Role;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

pub const PREFIX: &str = "kvm_pat_";
/// Live (not revoked, not expired) tokens per account.
pub const MAX_ACTIVE: usize = 20;
/// `last_used_*` is written at most once per minute per token.
pub const TOUCH_EVERY_MS: i64 = 60_000;
/// Longest expiry accepted at creation (10 years).
pub const MAX_LIFETIME_MS: i64 = 3650 * 86_400_000;
/// One `token-denied` audit line per token and missing permission per window.
const DENIED_AUDIT_EVERY_MS: i64 = 10 * 60_000;

pub fn is_pat(bearer: &str) -> bool {
    bearer.starts_with(PREFIX)
}

fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `(id, secret)` of a well-formed token.
pub fn parse(raw: &str) -> Option<(&str, &str)> {
    let rest = raw.strip_prefix(PREFIX)?;
    let (id, secret) = rest.split_once('_')?;
    (is_lower_hex(id, 8) && is_lower_hex(secret, 64)).then_some((id, secret))
}

/// New token: (id, raw token). 32 bits of id + 256 bits of secret.
pub fn generate() -> (String, String) {
    let id: [u8; 4] = rand::random();
    let secret: [u8; 32] = rand::random();
    let id = hex::encode(id);
    let raw = format!("{PREFIX}{id}_{}", hex::encode(secret));
    (id, raw)
}

/// What lists show: `kvm_pat_<id>_<first 4 chars of the secret>`.
pub fn display_prefix(raw: &str) -> String {
    match parse(raw) {
        Some((id, secret)) => format!("{PREFIX}{id}_{}", &secret[..4]),
        None => String::new(),
    }
}

/// A verified token and the account behind it.
#[derive(Debug, Clone)]
pub struct PatAuth {
    pub token: ApiTokenRow,
    pub user: UserRow,
    /// The owner's current role.
    pub role: Role,
    /// Token scopes ∩ what `role` allows.
    pub scopes: Vec<&'static str>,
}

impl PatAuth {
    /// Session-like record handed to the routes: they see the owner's
    /// account (`user_id`), so every ownership rule applies unchanged.
    pub fn session(&self, ip: &str) -> SessRec {
        SessRec {
            role: self.role,
            user_id: Some(self.user.id.clone()),
            email: Some(self.user.email.clone()),
            expires: self.token.expires_at.unwrap_or(i64::MAX),
            created_at: self.token.created_at,
            ip: ip.to_string(),
            client: Default::default(),
            label: format!("token {}", self.token.name),
        }
    }
}

/// Verify `raw` at `now`: well-formed, known, digest equal (constant
/// time), not revoked, not expired, owner account active. Any DB error
/// denies.
pub fn authenticate_with(d: &Db, raw: &str, now: i64) -> Option<PatAuth> {
    let (id, _) = parse(raw)?;
    let token = d.get_api_token(id).ok()??;
    if !ct_eq(sha_token(raw).as_bytes(), token.token_hash.as_bytes()) || !token.is_live(now) {
        return None;
    }
    let user = d.get_user_by_id(&token.user_id).ok()??;
    if !user.is_active() {
        return None;
    }
    let role = if user.role == "admin" { Role::Admin } else { Role::User };
    let scopes = scopes::effective(&token.scopes, role);
    Some(PatAuth { token, user, role, scopes })
}

/// Gateway authentication of a `kvm_pat_…` bearer: same IP ban / failure
/// counting as API keys and sessions; records the use (throttled).
pub fn gate(bearer: &str, ip: &str) -> Result<PatAuth, ApiError> {
    if auth::is_banned(ip) {
        return Err(bad("too many attempts, try again later", 429));
    }
    let now = now_ms();
    let Some(p) = udb().and_then(|d| authenticate_with(d, bearer, now)) else {
        auth::note_fail_for(ip, Some(bearer));
        return Err(bad("unauthorized", 401));
    };
    auth::clear_fails(ip);
    if p.token.last_used_at.is_none_or(|t| now - t >= TOUCH_EVERY_MS)
        && let Some(d) = udb()
    {
        let _ = d.touch_api_token(&p.token.id, now, ip);
    }
    Ok(p)
}

/// Why a PAT may not call `method path` (None = allowed).
pub fn denial(p: &PatAuth, method: &str, path: &str) -> Option<String> {
    match scopes::rule_for(method, path).map(|r| r.access) {
        Some(Access::Scope(s)) if p.scopes.contains(&s) => None,
        Some(Access::Scope(s)) => Some(format!("token scope required: {s}")),
        Some(Access::Session) => Some("not available with an API token: sign in to the panel".into()),
        Some(Access::Public) | None => Some("route not available with an API token".into()),
    }
}

static DENIED: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// True when this (token, reason) was not audited during the window.
fn should_audit_denial(key: &str, now: i64) -> bool {
    let mut m = DENIED.lock().unwrap_or_else(|e| e.into_inner());
    if m.len() > 10_000 {
        m.retain(|_, t| now - *t < DENIED_AUDIT_EVERY_MS);
    }
    match m.get(key) {
        Some(t) if now - *t < DENIED_AUDIT_EVERY_MS => false,
        _ => {
            m.insert(key.to_string(), now);
            true
        }
    }
}

/// Gateway scope check (after the role / ownership-independent checks of
/// `http.rs`). A denial is a 403 and is audited (rate-limited).
pub fn check_scope(p: &PatAuth, method: &str, path: &str, ip: &str) -> Result<(), ApiError> {
    let Some(why) = denial(p, method, path) else { return Ok(()) };
    if should_audit_denial(&format!("{}|{why}", p.token.id), now_ms()) {
        crate::audit::audit("token-denied", &p.user.email, &format!("{} {method} {path}: {why}", p.token.prefix), Some(ip));
    }
    Err(bad(why, 403))
}

/// Revoke every token of an account (disabled, password reset).
pub fn revoke_all(d: &Db, user_id: &str) -> usize {
    d.revoke_user_api_tokens(user_id, now_ms()).unwrap_or(0)
}

/// `token` block of `GET /api/auth/verify` when the caller is a PAT.
pub fn verify_info(bearer: Option<&str>, role: Role, d: &Db) -> Option<serde_json::Value> {
    let (id, _) = parse(bearer?)?;
    let t = d.get_api_token(id).ok()??;
    Some(serde_json::json!({
        "id": t.id,
        "name": t.name,
        "prefix": t.prefix,
        "scopes": scopes::effective(&t.scopes, role),
        "expires_at": t.expires_at,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(d: &Db, user: &UserRow, scopes: &[&str], expires: Option<i64>) -> String {
        let (id, raw) = generate();
        let row = ApiTokenRow {
            id,
            user_id: user.id.clone(),
            name: "ci".into(),
            token_hash: sha_token(&raw),
            prefix: display_prefix(&raw),
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
            created_at: 1,
            last_used_at: None,
            last_used_ip: String::new(),
            expires_at: expires,
            revoked_at: None,
        };
        assert!(d.insert_api_token(&row, MAX_ACTIVE, 1).unwrap());
        raw
    }

    #[test]
    fn format_and_entropy() {
        let (id, raw) = generate();
        assert!(raw.starts_with("kvm_pat_"));
        assert_eq!(raw.len(), 8 + 8 + 1 + 64);
        assert_eq!(parse(&raw), Some((id.as_str(), &raw[17..])));
        assert_eq!(display_prefix(&raw), raw[..21].to_string());
        assert_ne!(generate().1, raw);
        for bad in [
            "kvm_pat_",
            "vm_0123456789",
            "kvm_pat_0123abcd",
            "kvm_pat_0123abcd_short",
            &format!("kvm_pat_0123ABCD_{}", "a".repeat(64)),
            &format!("kvm_pat_0123abc_{}", "a".repeat(64)),
            &format!("kvm_pat_0123abcd_{}", "g".repeat(64)),
            &format!("kvm_pat_0123abcd_{}x", "a".repeat(64)),
        ] {
            assert!(parse(bad).is_none(), "{bad}");
        }
        assert!(is_pat(&raw) && !is_pat("vm_abc"));
    }

    #[test]
    fn verify_expiry_revocation_and_owner_state() {
        let d = Db::open_in_memory().unwrap();
        let u = d.create_user("dev@ex.com", "admin").unwrap();
        let raw = store(&d, &u, &["vms:read", "admin:vms"], Some(1_000));
        let p = authenticate_with(&d, &raw, 500).expect("valid");
        assert_eq!(p.role, Role::Admin);
        assert_eq!(p.scopes, vec!["vms:read", "admin:vms"]);
        assert_eq!(p.session("1.2.3.4").user_id.as_deref(), Some(u.id.as_str()));
        // Wrong secret with the right id.
        let (id, _) = parse(&raw).unwrap();
        assert!(authenticate_with(&d, &format!("kvm_pat_{id}_{}", "0".repeat(64)), 500).is_none());
        // Expired.
        assert!(authenticate_with(&d, &raw, 1_000).is_none());
        // Demotion: admin scopes gone on the next request.
        d.set_user_role(&u.id, "user").unwrap();
        let p = authenticate_with(&d, &raw, 500).unwrap();
        assert_eq!((p.role, p.scopes.clone()), (Role::User, vec!["vms:read"]));
        // Disabled owner.
        d.set_user_active(&u.id, false).unwrap();
        assert!(authenticate_with(&d, &raw, 500).is_none());
        d.set_user_active(&u.id, true).unwrap();
        // Revoked.
        assert_eq!(revoke_all(&d, &u.id), 1);
        assert!(authenticate_with(&d, &raw, 500).is_none());
        // Never-expiring token, deleted owner.
        let v = d.create_user("v@ex.com", "user").unwrap();
        let raw = store(&d, &v, &["vms:read"], None);
        assert!(authenticate_with(&d, &raw, i64::MAX - 1).is_some());
        d.delete_user_account(&v.id).unwrap();
        assert!(authenticate_with(&d, &raw, 2).is_none());
    }

    #[test]
    fn scope_denials() {
        let d = Db::open_in_memory().unwrap();
        let u = d.create_user("u@ex.com", "user").unwrap();
        let raw = store(&d, &u, &["vms:read", "admin:audit"], None);
        let p = authenticate_with(&d, &raw, 2).unwrap();
        assert_eq!(p.scopes, vec!["vms:read"], "a user cannot hold admin scopes");
        assert!(denial(&p, "GET", "/api/vms").is_none());
        assert!(denial(&p, "GET", "/api/vms/web/stats").is_none());
        assert_eq!(denial(&p, "POST", "/api/vms/web/action").unwrap(), "token scope required: vms:power");
        assert_eq!(denial(&p, "GET", "/api/audit").unwrap(), "token scope required: admin:audit");
        assert!(denial(&p, "POST", "/api/auth/tokens").unwrap().contains("sign in"));
        assert!(denial(&p, "POST", "/api/auth/password").unwrap().contains("sign in"));
        assert!(denial(&p, "GET", "/api/not-a-route").unwrap().contains("not available"));
        assert!(check_scope(&p, "GET", "/api/vms", "127.0.0.1").is_ok());
        assert_eq!(check_scope(&p, "GET", "/api/audit", "127.0.0.1").unwrap_err().status.as_u16(), 403);
    }

    #[test]
    fn denial_audit_is_rate_limited() {
        assert!(should_audit_denial("t1|x", 0));
        assert!(!should_audit_denial("t1|x", 1_000));
        assert!(should_audit_denial("t1|y", 1_000), "other reason");
        assert!(should_audit_denial("t1|x", DENIED_AUDIT_EVERY_MS + 1));
    }

    #[test]
    fn verify_block() {
        let d = Db::open_in_memory().unwrap();
        let u = d.create_user("w@ex.com", "user").unwrap();
        let raw = store(&d, &u, &["vms:read", "vms:power"], None);
        let v = verify_info(Some(&raw), Role::User, &d).unwrap();
        assert_eq!(v["scopes"], serde_json::json!(["vms:read", "vms:power"]));
        assert_eq!(v["prefix"], display_prefix(&raw));
        assert!(verify_info(Some("session-token"), Role::User, &d).is_none());
    }
}
