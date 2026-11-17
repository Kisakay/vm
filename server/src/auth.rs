//! Authentication & authorization: API keys, TOTP, sessions, rate limiting.
//!
//! Port of `src/apikey.ts`, `src/sessions.ts`, `src/ratelimit.ts`.

use crate::config::cfg;
use crate::db::{self, udb};
use crate::parse::ClientInfo;
use crate::tickets::now_ms;
use crate::types::Role;
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};

/// Idle lifetime of a session (`SESSION_IDLE_HOURS`, default 7 days): every
/// use pushes the expiry forward ([`touch_session`]). 1.x used a fixed 12 h
/// that was never renewed, so an active admin was logged out twice a day.
pub fn session_ttl_ms() -> i64 {
    cfg().session_idle_hours as i64 * 3_600_000
}

/// Hard cap after login, whatever the activity (`SESSION_MAX_DAYS`, 30).
pub fn session_max_ms() -> i64 {
    cfg().session_max_days as i64 * 86_400_000
}

/// New expiry for a session in use: now + idle TTL, capped at
/// `created_at + max`. Returns None when no write is needed (less than a
/// minute gained - avoids a DB write on every request).
pub fn slide_expiry(s: &SessRec, now: i64, ttl: i64, max: i64) -> Option<i64> {
    let target = (now + ttl).min(s.created_at + max);
    (target > s.expires + 60_000).then_some(target)
}

/// Extend the idle timeout of the session behind `bearer` (sliding expiry).
pub fn touch_session(bearer: &str) {
    let h = sess_hash(bearer);
    let Some(s) = sess_get_hash(&h) else { return };
    if let Some(exp) = slide_expiry(&s, now_ms(), session_ttl_ms(), session_max_ms()) {
        sess_update(&h, |r| r.expires = exp);
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn sha256(b: &[u8]) -> [u8; 32] {
    let d = Sha256::digest(b);
    let mut out = [0u8; 32];
    out.copy_from_slice(&d);
    out
}

pub fn sha256_hex(s: &str) -> String {
    hex::encode(sha256(s.as_bytes()))
}

/// Constant-time equality of two digests.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ---------------------------------------------------------------- API keys

pub struct Keys {
    pub admin_hash: [u8; 32],
    pub extra: Vec<(Role, [u8; 32])>,
    pub totp_secret: String,
    pub source: &'static str,
    pub key_len: usize,
}

impl Keys {
    pub fn totp_on(&self) -> bool {
        self.totp_secret.len() >= 16
    }
}

static KEYS: OnceLock<Keys> = OnceLock::new();

pub fn first_line(text: &str) -> String {
    text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("").to_string()
}

/// `role:key` lines (admin|reader, key ≥ 32 chars). Comments/blank ignored.
pub fn parse_extra_keys(text: &str) -> Vec<(Role, [u8; 32])> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((role, key)) = line.split_once(':') else { continue };
        let role = match role.trim() {
            "admin" => Role::Admin,
            "reader" => Role::Reader,
            _ => continue,
        };
        let key = key.trim();
        if key.len() >= 32 && !key.contains(char::is_whitespace) {
            out.push((role, sha256(key.as_bytes())));
        }
    }
    out
}

/// Load keys once at boot. Err = fatal configuration error (message for stderr).
pub fn load_keys() -> Result<&'static Keys, String> {
    if let Some(k) = KEYS.get() {
        return Ok(k);
    }
    let c = cfg();
    let (key, source) = if !c.api_key_env.is_empty() {
        (c.api_key_env.clone(), "env")
    } else {
        (std::fs::read_to_string(&c.api_key_file).map(|t| first_line(&t)).unwrap_or_default(), "file")
    };
    if key.is_empty() {
        return Err(format!(
            "no API key configured.\n  Generate one: kisavm genkey (or bun run genkey)\n  Then export VM_API_KEY or VM_API_KEY_FILE (current: {}) and restart.",
            c.api_key_file
        ));
    }
    if key.len() < 32 {
        return Err("VM_API_KEY too short (min 32 chars).".into());
    }
    let extra = if c.api_keys_file.is_empty() {
        vec![]
    } else {
        std::fs::read_to_string(&c.api_keys_file).map(|t| parse_extra_keys(&t)).unwrap_or_default()
    };
    let totp_secret = if c.totp_file.is_empty() {
        String::new()
    } else {
        std::fs::read_to_string(&c.totp_file).map(|t| first_line(&t)).unwrap_or_default()
    };
    let k = Keys { admin_hash: sha256(key.as_bytes()), extra, totp_secret, source, key_len: key.len() };
    let _ = KEYS.set(k);
    Ok(KEYS.get().expect("keys"))
}

pub fn keys() -> &'static Keys {
    load_keys().unwrap_or_else(|e| {
        eprintln!("ERROR: {e}");
        std::process::exit(1)
    })
}

pub fn bearer_of(h: &HeaderMap) -> Option<String> {
    let v = h.get("authorization")?.to_str().ok()?.trim();
    let (scheme, tok) = v.split_once(char::is_whitespace)?;
    let tok = tok.trim();
    if !scheme.eq_ignore_ascii_case("bearer") || tok.is_empty() || tok.contains(char::is_whitespace) {
        return None;
    }
    Some(tok.to_string())
}

// -------------------------------------------------------------------- TOTP

/// Last accepted time step per secret owner ("api" or a user id): a code can
/// only be used once (RFC 6238 §5.2). The TS accepted the same 6 digits as
/// many times as wanted during the ±30 s window.
static TOTP_LAST: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Verify a TOTP code for `owner`, rejecting replays.
pub fn totp_check(owner: &str, secret: &str, code: &str) -> bool {
    let Some(step) = crate::parse::totp_match(secret, code.trim(), now_ms(), 1) else { return false };
    let mut m = lock(&TOTP_LAST);
    if m.get(owner).is_some_and(|last| step <= *last) {
        return false;
    }
    m.insert(owner.to_string(), step);
    true
}

// ---------------------------------------------------------------- sessions

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessRec {
    pub role: Role,
    pub user_id: Option<String>,
    pub email: Option<String>,
    pub expires: i64,
    pub created_at: i64,
    pub ip: String,
    pub client: ClientInfo,
    pub label: String,
}

/// In-memory sessions indexed by the token's sha256 fingerprint.
static SESSIONS: LazyLock<Mutex<HashMap<String, SessRec>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn sess_hash(tok: &str) -> String {
    sha256_hex(tok)
}

/// Write a session: memory + sqlite (when it belongs to an account).
pub fn sess_set_raw(tok: &str, rec: SessRec) {
    let h = sess_hash(tok);
    sess_set_hash(&h, rec);
}

pub fn sess_set_hash(h: &str, rec: SessRec) {
    lock(&SESSIONS).insert(h.to_string(), rec.clone());
    let (Some(uid), Some(d)) = (rec.user_id.as_deref(), udb()) else { return };
    let row = db::SessionRow {
        token_hash: h.to_string(),
        user_id: uid.to_string(),
        role: rec.role.as_str().to_string(),
        email: rec.email.clone().unwrap_or_default(),
        created_at: rec.created_at,
        expires: rec.expires,
        ip: rec.ip.clone(),
        client: serde_json::to_string(&rec.client).unwrap_or_else(|_| "{}".into()),
        label: rec.label.clone(),
    };
    if let Err(e) = d.upsert_session(&row) {
        tracing::error!("[sessions] persistence failed: {e}");
    }
}

pub fn sess_get_raw(bearer: Option<&str>) -> Option<SessRec> {
    let b = bearer?;
    lock(&SESSIONS).get(&sess_hash(b)).cloned()
}


pub fn sess_get_hash(h: &str) -> Option<SessRec> {
    lock(&SESSIONS).get(h).cloned()
}

pub fn sess_del_hash(h: &str) -> bool {
    let had = lock(&SESSIONS).remove(h).is_some();
    if let Some(d) = udb() {
        let _ = d.delete_session_by_hash(h);
    }
    had
}

pub fn sess_del_raw(bearer: Option<&str>) -> bool {
    bearer.map(|b| sess_del_hash(&sess_hash(b))).unwrap_or(false)
}

/// All live sessions of an account: (hash, record).
pub fn sessions_of_user(user_id: &str) -> Vec<(String, SessRec)> {
    let now = now_ms();
    lock(&SESSIONS)
        .iter()
        .filter(|(_, s)| s.user_id.as_deref() == Some(user_id) && s.expires >= now)
        .map(|(h, s)| (h.clone(), s.clone()))
        .collect()
}

/// Update one session in place (label/email), memory + DB.
pub fn sess_update(h: &str, f: impl FnOnce(&mut SessRec)) -> bool {
    let rec = {
        let mut m = lock(&SESSIONS);
        let Some(s) = m.get_mut(h) else { return false };
        f(s);
        s.clone()
    };
    sess_set_hash(h, rec);
    true
}

/// Reload memory from sqlite at boot (expired ones purged).
pub fn hydrate_sessions() {
    let Some(d) = udb() else { return };
    let now = now_ms();
    let _ = d.delete_expired_sessions(now);
    match d.list_all_sessions() {
        Ok(rows) => {
            let mut n = 0;
            let mut m = lock(&SESSIONS);
            for r in rows {
                if r.expires < now {
                    continue;
                }
                let client: ClientInfo = serde_json::from_str(&r.client).unwrap_or_default();
                m.insert(
                    r.token_hash.clone(),
                    SessRec {
                        role: Role::parse_lenient(&r.role),
                        user_id: Some(r.user_id.clone()),
                        email: Some(r.email.clone()),
                        expires: r.expires,
                        created_at: r.created_at,
                        ip: r.ip.clone(),
                        client,
                        label: r.label.clone(),
                    },
                );
                n += 1;
            }
            if n > 0 {
                tracing::info!("[sessions] {n} session(s) restored from sqlite");
            }
        }
        Err(e) => tracing::error!("[sessions] hydration failed: {e}"),
    }
}

/// Revoke an account's sessions (except `except_token`). Returns the count.
pub fn revoke_user_sessions(user_id: &str, except_token: Option<&str>) -> usize {
    let except = except_token.map(sess_hash);
    let hashes: Vec<String> = lock(&SESSIONS)
        .iter()
        .filter(|(h, s)| s.user_id.as_deref() == Some(user_id) && Some(h.as_str()) != except.as_deref())
        .map(|(h, _)| h.clone())
        .collect();
    for h in &hashes {
        sess_del_hash(h);
    }
    // Also rows that only live in sqlite (e.g. memory lost): same scope.
    if let Some(d) = udb() {
        let _ = d.delete_user_sessions(user_id, except.as_deref());
    }
    hashes.len()
}

/// Valid session for this bearer (expired → deleted, None).
pub fn session_of(bearer: Option<&str>) -> Option<SessRec> {
    let s = sess_get_raw(bearer)?;
    if s.expires < now_ms() {
        sess_del_raw(bearer);
        return None;
    }
    Some(s)
}

/// Purge expired sessions (memory + DB). Housekeeping, every minute.
pub fn purge_sessions() {
    let now = now_ms();
    let expired: Vec<String> = lock(&SESSIONS).iter().filter(|(_, s)| s.expires < now).map(|(h, _)| h.clone()).collect();
    for h in expired {
        sess_del_hash(&h);
    }
    if let Some(d) = udb() {
        let _ = d.delete_expired_sessions(now);
    }
}

/// Role for a bearer: admin key, extra keys, then sessions (fresh DB role).
pub fn role_of(bearer: Option<&str>) -> Option<Role> {
    let b = bearer?;
    let h = sha256(b.as_bytes());
    let k = keys();
    if ct_eq(&h, &k.admin_hash) {
        return Some(Role::Admin);
    }
    for (role, kh) in &k.extra {
        if ct_eq(&h, kh) {
            return Some(*role);
        }
    }
    let s = sess_get_raw(Some(b))?;
    if s.expires < now_ms() {
        sess_del_raw(Some(b));
        return None;
    }
    if let (Some(uid), Some(d)) = (s.user_id.as_deref(), udb()) {
        return match d.get_user_by_id(uid) {
            Ok(Some(u)) if u.active != 0 => Some(if u.role == "admin" { Role::Admin } else { Role::User }),
            Ok(_) => {
                sess_del_raw(Some(b));
                None
            }
            // DB error: fall back to the stored role, never escalate.
            Err(_) => Some(if s.role == Role::Admin { Role::Admin } else { Role::User }),
        };
    }
    Some(s.role)
}

// ------------------------------------------------------------ rate limiting

#[derive(Debug, Clone)]
struct FailState {
    n: u32,
    reset_at: i64,
    ban_until: i64,
    /// Fingerprints of the bearers already counted in this window: the same
    /// stale session sent by several tabs (each firing parallel requests)
    /// counts once. 1.x counted each request, so 2–3 tabs left open on an
    /// expired session banned the IP for 5 min and blocked the next login.
    seen: Vec<u64>,
}

static FAILS: LazyLock<Mutex<HashMap<String, FailState>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const FAILS_CAP: usize = 50_000;
pub const FAIL_LIMIT: u32 = 10;
pub const FAIL_WINDOW_MS: i64 = 60_000;
pub const BAN_MS: i64 = 5 * 60_000;

/// Client IP. `X-Forwarded-For` is only trusted through `TRUSTED_PROXIES`
/// hops AND when the socket peer is a loopback/private address (the reverse
/// proxy). The TS trusted the first XFF entry from anyone: a client could
/// rotate a fake IP per request and never be banned.
pub fn client_ip(h: &HeaderMap, peer: Option<IpAddr>) -> String {
    client_ip_with(h, peer, cfg().trusted_proxies)
}

pub fn client_ip_with(h: &HeaderMap, peer: Option<IpAddr>, trusted: usize) -> String {
    let peer_s = peer.map(|p| p.to_string()).unwrap_or_else(|| "unknown".into());
    let peer_is_proxy = peer.map(|p| p.is_loopback() || is_private(&p)).unwrap_or(false);
    if trusted == 0 || !peer_is_proxy {
        return peer_s;
    }
    let Some(xff) = h.get("x-forwarded-for").and_then(|v| v.to_str().ok()) else {
        return h.get("x-real-ip").and_then(|v| v.to_str().ok()).map(|s| s.trim().to_string()).filter(|s| s.parse::<IpAddr>().is_ok()).unwrap_or(peer_s);
    };
    let hops: Vec<&str> = xff.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    // Right-most entries were appended by our trusted proxies.
    let idx = hops.len().saturating_sub(trusted);
    hops.get(idx).filter(|s| s.parse::<IpAddr>().is_ok()).map(|s| s.to_string()).unwrap_or(peer_s)
}

fn is_private(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => v.is_private() || v.is_link_local(),
        IpAddr::V6(v) => (v.segments()[0] & 0xfe00) == 0xfc00 || v.to_ipv4_mapped().is_some_and(|m| m.is_private() || m.is_loopback()),
    }
}

pub fn is_banned(ip: &str) -> bool {
    lock(&FAILS).get(ip).is_some_and(|s| s.ban_until > now_ms())
}

pub fn note_fail(ip: &str) {
    note_fail_for(ip, None);
}

/// Record a failed attempt; `bearer` (when present) is counted once per
/// rate-limit window.
pub fn note_fail_for(ip: &str, bearer: Option<&str>) {
    let now = now_ms();
    let key = bearer.map(|b| {
        let d = sha256(b.as_bytes());
        u64::from_le_bytes(d[..8].try_into().expect("8 bytes"))
    });
    let mut m = lock(&FAILS);
    if m.len() >= FAILS_CAP {
        m.retain(|_, s| s.reset_at > now || s.ban_until > now);
    }
    let cur = m.get(ip).cloned().filter(|s| s.reset_at > now || s.ban_until > now);
    let mut s = match cur {
        Some(s) if s.reset_at > now => s,
        Some(s) => FailState { n: 0, reset_at: now + FAIL_WINDOW_MS, ban_until: s.ban_until, seen: vec![] },
        None => FailState { n: 0, reset_at: now + FAIL_WINDOW_MS, ban_until: 0, seen: vec![] },
    };
    if let Some(k) = key {
        if s.seen.contains(&k) {
            m.insert(ip.to_string(), s);
            return;
        }
        if s.seen.len() < 64 {
            s.seen.push(k);
        }
    }
    s.n += 1;
    if s.n >= FAIL_LIMIT {
        s.ban_until = now + BAN_MS;
    }
    m.insert(ip.to_string(), s);
}

pub fn clear_fails(ip: &str) {
    lock(&FAILS).remove(ip);
}

pub fn purge_fails() {
    let now = now_ms();
    lock(&FAILS).retain(|_, s| s.reset_at > now || s.ban_until > now);
    lock(&ONBOARD_FAILS).retain(|_, (_, reset)| *reset > now);
    lock(&SETUP_TOKENS).retain(|_, exp| *exp > now);
}

/// Authorized bearer? Banned IPs are rejected even with a valid key.
pub fn is_authorized(h: &HeaderMap, ip: &str) -> bool {
    if is_banned(ip) {
        return false;
    }
    let bearer = bearer_of(h);
    if role_of(bearer.as_deref()).is_some() {
        clear_fails(ip);
        return true;
    }
    note_fail_for(ip, bearer.as_deref());
    false
}

pub fn client_of(h: &HeaderMap) -> ClientInfo {
    let g = |k: &str| h.get(k).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    crate::parse::parse_client(&g("user-agent"), &g("accept-language"))
}

// ------------------------------------------------- onboarding rate limit

static ONBOARD_FAILS: LazyLock<Mutex<HashMap<String, (u32, i64)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static SETUP_TOKENS: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn onboard_limited(ip: &str) -> bool {
    lock(&ONBOARD_FAILS).get(ip).is_some_and(|(n, reset)| *reset > now_ms() && *n >= 5)
}

pub fn onboard_note_fail(ip: &str) {
    let now = now_ms();
    let mut m = lock(&ONBOARD_FAILS);
    let e = m.entry(ip.to_string()).or_insert((0, now + 3_600_000));
    if e.1 <= now {
        *e = (0, now + 3_600_000);
    }
    e.0 += 1;
}

/// New onboarding step token (1 h).
pub fn issue_setup_token() -> String {
    let t = crate::tickets::random_token();
    lock(&SETUP_TOKENS).insert(t.clone(), now_ms() + 3_600_000);
    t
}

pub fn valid_setup_token(t: &str) -> bool {
    let mut m = lock(&SETUP_TOKENS);
    match m.get(t) {
        Some(exp) if *exp > now_ms() => true,
        Some(_) => {
            m.remove(t);
            false
        }
        None => false,
    }
}

pub fn drop_setup_token(t: &str) {
    lock(&SETUP_TOKENS).remove(t);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn hm(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn bearer_parsing() {
        assert_eq!(bearer_of(&hm(&[("authorization", "Bearer abc")])).as_deref(), Some("abc"));
        assert_eq!(bearer_of(&hm(&[("authorization", "bearer   abc ")])).as_deref(), Some("abc"));
        assert_eq!(bearer_of(&hm(&[("authorization", "Basic abc")])), None);
        assert_eq!(bearer_of(&hm(&[("authorization", "Bearer a b")])), None);
        assert_eq!(bearer_of(&hm(&[("authorization", "Bearer")])), None);
        assert_eq!(bearer_of(&HeaderMap::new()), None);
    }

    #[test]
    fn extra_keys_file() {
        let k = "k".repeat(32);
        let t = format!("# comment\nadmin:{k}\nreader : {k}\nroot:{k}\nreader:short\n\n");
        let v = parse_extra_keys(&t);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].0, Role::Admin);
        assert_eq!(v[1].0, Role::Reader);
    }

    #[test]
    fn ct_eq_works() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
    }

    #[test]
    fn xff_is_not_trusted_from_the_internet() {
        let h = hm(&[("x-forwarded-for", "6.6.6.6")]);
        let public: IpAddr = "8.8.8.8".parse().unwrap();
        assert_eq!(client_ip_with(&h, Some(public), 1), "8.8.8.8");
        let proxy: IpAddr = "127.0.0.1".parse().unwrap();
        assert_eq!(client_ip_with(&h, Some(proxy), 1), "6.6.6.6");
        assert_eq!(client_ip_with(&h, Some(proxy), 0), "127.0.0.1");
    }

    #[test]
    fn xff_rightmost_hop_wins() {
        // Client forged "1.1.1.1", nginx appended the real "9.9.9.9".
        let h = hm(&[("x-forwarded-for", "1.1.1.1, 9.9.9.9")]);
        let proxy: IpAddr = "10.0.0.1".parse().unwrap();
        assert_eq!(client_ip_with(&h, Some(proxy), 1), "9.9.9.9");
        assert_eq!(client_ip_with(&h, Some(proxy), 2), "1.1.1.1");
        let junk = hm(&[("x-forwarded-for", "not-an-ip")]);
        assert_eq!(client_ip_with(&junk, Some(proxy), 1), "10.0.0.1");
    }

    #[test]
    fn ban_after_ten_failures() {
        let ip = "203.0.113.77";
        clear_fails(ip);
        for _ in 0..9 {
            note_fail(ip);
        }
        assert!(!is_banned(ip));
        note_fail(ip);
        assert!(is_banned(ip));
        clear_fails(ip);
        assert!(!is_banned(ip));
    }

    #[test]
    fn same_stale_bearer_counts_once() {
        let ip = "203.0.113.90";
        clear_fails(ip);
        for _ in 0..30 {
            note_fail_for(ip, Some("stale-session-token"));
        }
        assert!(!is_banned(ip), "one stale token from many tabs must not ban");
        for i in 0..9 {
            note_fail_for(ip, Some(&format!("guess-{i}")));
        }
        assert!(is_banned(ip), "distinct guesses still trip the ban");
        clear_fails(ip);
    }

    #[test]
    fn sliding_expiry() {
        let s = SessRec {
            role: Role::User,
            user_id: Some("u".into()),
            email: None,
            expires: 1_000_000,
            created_at: 0,
            ip: String::new(),
            client: ClientInfo::default(),
            label: String::new(),
        };
        let h = 3_600_000;
        // In use: pushed to now + ttl.
        assert_eq!(slide_expiry(&s, 900_000, 10 * h, 100 * h), Some(900_000 + 10 * h));
        // Never beyond created_at + max.
        assert_eq!(slide_expiry(&s, 900_000, 10 * h, 2 * h), Some(2 * h));
        // Less than a minute gained: no write.
        assert_eq!(slide_expiry(&s, 1_000_000 - 10 * h + 30_000, 10 * h, 100 * h), None);
    }

    #[test]
    fn onboarding_limits_and_tokens() {
        let ip = "203.0.113.5";
        for _ in 0..4 {
            onboard_note_fail(ip);
        }
        assert!(!onboard_limited(ip));
        onboard_note_fail(ip);
        assert!(onboard_limited(ip));
        let t = issue_setup_token();
        assert!(valid_setup_token(&t));
        drop_setup_token(&t);
        assert!(!valid_setup_token(&t));
        assert!(!valid_setup_token("nope"));
    }

    #[test]
    fn first_line_skips_blank() {
        assert_eq!(first_line("\n  abc  \nxyz"), "abc");
        assert_eq!(first_line(""), "");
    }
}
