//! Own account: SSH keys, profile, avatar, sessions (+ admin view of an
//! account's SSH keys) - port of `src/routes/self.ts`.

use crate::auth;
use crate::avatars::{AVATAR_BODY_MAX, AVATAR_MAX};
use crate::ctx::{Ctx, jstr, seg};
use crate::db::{Db, SshKeyRow, is_unique_violation, udb};
use crate::error::{ApiError, Handled, bad, done};
use crate::parse::{avatar_kind_from_bytes, parse_ssh_pubkey, validate_profile_name};
use crate::routes::auth::user_id;
use axum::extract::{FromRequest, Multipart};
use axum::http::{HeaderValue, Method, header};
use axum::response::IntoResponse;
use serde_json::{Value, json};

pub async fn handle(c: &Ctx) -> Handled {
    handle_db(c, udb()).await
}

fn need_db(d: Option<&Db>) -> Result<&Db, ApiError> {
    d.ok_or_else(|| bad("accounts disabled", 503))
}

fn is_hex(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Rows + full `key` ("<type> <b64>") for the wizards' textareas.
fn with_key_field(rows: Vec<SshKeyRow>) -> Vec<Value> {
    rows.into_iter()
        .map(|r| {
            let key = format!("{} {}", r.key_type, r.key_b64);
            let mut v = serde_json::to_value(r).unwrap_or(Value::Null);
            v["key"] = json!(key);
            v
        })
        .collect()
}

fn label_of(c: &Ctx) -> String {
    c.me.as_ref().and_then(|m| m.email.clone().or_else(|| m.user_id.clone())).unwrap_or_default()
}

/// Shared by the self and admin "add key" routes.
fn add_key(d: &Db, uid: &str, b: &Value) -> Result<SshKeyRow, ApiError> {
    let parsed = parse_ssh_pubkey(&jstr(b, "key")).map_err(|e| bad(format!("invalid SSH key: {e}"), 400))?;
    let cur = d.list_user_keys(uid)?;
    if cur.iter().any(|k| k.key_b64 == parsed.b64) {
        return Err(bad("key already registered", 409));
    }
    if cur.len() >= 10 {
        return Err(bad("10 keys max per account", 400));
    }
    match d.add_user_key(uid, &jstr(b, "label"), &parsed.key_type, &parsed.b64, &parsed.fingerprint) {
        Ok(row) => Ok(row),
        Err(e) if is_unique_violation(&e) => Err(bad("key already registered", 409)),
        Err(e) => Err(e.into()),
    }
}

/// `avatar` file field of a multipart body (at most [`AVATAR_BODY_MAX`]).
async fn avatar_upload(c: &Ctx) -> Result<Vec<u8>, ApiError> {
    let ct = c.header("content-type").unwrap_or("").to_string();
    // bounded read - the TS `req.formData()` buffered any size first.
    let raw = c.bytes(AVATAR_BODY_MAX).await.map_err(|_| bad("avatar too large (512 KB max)", 413))?;
    let req = axum::http::Request::builder()
        .method(Method::POST)
        .header(header::CONTENT_TYPE, ct)
        .body(axum::body::Body::from(raw))
        .map_err(|_| bad("multipart form expected", 400))?;
    let mut mp = Multipart::from_request(req, &()).await.map_err(|_| bad("multipart form expected", 400))?;
    loop {
        match mp.next_field().await {
            Ok(Some(f)) => {
                if f.name() == Some("avatar") && f.file_name().is_some() {
                    return Ok(f.bytes().await.map_err(|_| bad("multipart form expected", 400))?.to_vec());
                }
            }
            Ok(None) => return Ok(Vec::new()),
            Err(_) => return Err(bad("multipart form expected", 400)),
        }
    }
}

pub async fn handle_db(c: &Ctx, d: Option<&Db>) -> Handled {
    let p = c.path.as_str();
    let m = c.method.clone();

    // ---------- own SSH keys ----------
    if p == "/api/auth/ssh-keys" && (m == Method::GET || m == Method::POST) {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        if m == Method::GET {
            return done(&json!({ "ok": true, "keys": with_key_field(d.list_user_keys(&uid)?) }));
        }
        let b = c.json().await?;
        let row = add_key(d, &uid, &b)?;
        c.audit("ssh-key-add", &label_of(c), &format!("{} ({})", row.fingerprint, row.label));
        return done(&json!({ "ok": true, "key": row }));
    }
    if let Some(kid) = seg("/api/auth/ssh-keys/:id", p).and_then(|mut v| v.pop()).filter(|k| is_hex(k))
        && m == Method::DELETE
    {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        if !d.delete_user_key(&uid, &kid)? {
            return Err(bad("key not found", 404));
        }
        c.audit("ssh-key-del", &label_of(c), &kid);
        return done(&json!({ "ok": true }));
    }

    // ---------- admin: keys of an account ----------
    let admin_keys = seg("/api/users/:id/ssh-keys", p).map(|v| (v[0].clone(), None)).or_else(|| seg("/api/users/:id/ssh-keys/:kid", p).map(|v| (v[0].clone(), Some(v[1].clone()))));
    if let Some((uid, kid)) = admin_keys.filter(|(u, k)| is_hex(u) && k.as_deref().is_none_or(is_hex))
        && (m == Method::GET || m == Method::POST || m == Method::DELETE)
    {
        c.require_admin()?;
        let d = need_db(d)?;
        let Some(u) = d.get_user_by_id(&uid)? else { return Err(bad("account not found", 404)) };
        match (m.as_str(), kid) {
            ("GET", None) => return done(&json!({ "ok": true, "keys": with_key_field(d.list_user_keys(&u.id)?) })),
            ("POST", None) => {
                let b = c.json().await?;
                let row = add_key(d, &u.id, &b)?;
                c.audit("ssh-key-add", &u.email, &format!("{} ({})", row.fingerprint, row.label));
                return done(&json!({ "ok": true, "key": row }));
            }
            ("DELETE", None) => return Err(bad("key id required", 400)),
            ("DELETE", Some(k)) => {
                if !d.delete_user_key(&u.id, &k)? {
                    return Err(bad("key not found", 404));
                }
                c.audit("ssh-key-del", &u.email, &k);
                return done(&json!({ "ok": true }));
            }
            _ => return Err(bad("not found", 404)),
        }
    }

    // ---------- profile ----------
    if p == "/api/auth/profile" && m == Method::PUT {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let Some(u) = d.get_user_by_id(&uid)? else { return Err(bad("account not found", 404)) };
        let b = c.json().await?;
        let first = jstr(&b, "first_name");
        let last = jstr(&b, "last_name");
        if validate_profile_name(&first).is_some() || validate_profile_name(&last).is_some() {
            return Err(bad("invalid first/last name (1-64 chars)", 400));
        }
        d.set_user_profile(&u.id, &first, &last)?;
        let full = format!("{} {}", first.trim(), last.trim());
        c.audit("user-profile", &u.email, if full.trim().is_empty() { "(empty)" } else { full.trim() });
        return done(&json!({ "ok": true, "first_name": first.trim(), "last_name": last.trim() }));
    }

    // ---------- avatar ----------
    if p == "/api/auth/avatar" && m == Method::POST {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let Some(u) = d.get_user_by_id(&uid)? else { return Err(bad("account not found", 404)) };
        let file = avatar_upload(c).await?;
        if file.is_empty() {
            return Err(bad("missing file", 400));
        }
        if file.len() > AVATAR_MAX {
            return Err(bad("avatar too large (512 KB max)", 400));
        }
        let Some(kind) = avatar_kind_from_bytes(&file) else { return Err(bad("format rejected (png/jpeg/webp only)", 400)) };
        let dir = std::path::PathBuf::from(&crate::config::cfg().avatar_dir);
        let stored = match crate::avatars::store_in(&dir, &u.id, &u.avatar, kind, &file) {
            Ok(s) => s,
            Err(e) if matches!(e.kind(), std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem) => {
                return Err(bad(
                    format!("avatar storage not writable ({}): check directory ownership and systemd ReadWritePaths (stale unit after rename?)", dir.display()),
                    500,
                ));
            }
            Err(e) => return Err(bad(format!("write failed: {e}"), 500)),
        };
        d.set_user_avatar(&u.id, &stored)?;
        c.audit("user-avatar", &u.email, crate::avatars::ext_of(kind));
        return done(&json!({ "ok": true, "avatar": stored }));
    }

    if p == "/api/auth/avatar" && m == Method::DELETE {
        let uid = user_id(c)?;
        let d = need_db(d)?;
        let Some(u) = d.get_user_by_id(&uid)? else { return Err(bad("account not found", 404)) };
        crate::avatars::remove(&u.id, &u.avatar);
        d.set_user_avatar(&u.id, "")?;
        c.audit("user-avatar", &u.email, "removed");
        return done(&json!({ "ok": true }));
    }

    if p == "/api/avatar/me" && m == Method::GET {
        let d = need_db(d)?;
        let u = match c.user_id() {
            Some(uid) => d.get_user_by_id(uid)?,
            None => None,
        };
        let f = u.and_then(|u| crate::avatars::file_of(&u.id, &u.avatar));
        let Some(f) = f else { return Err(bad("no avatar", 404)) };
        let bytes = tokio::fs::read(&f).await.map_err(|_| bad("no avatar", 404))?;
        let mut r = ([(header::CACHE_CONTROL, "private, max-age=3600")], bytes).into_response();
        r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(crate::http::mime_of(&f.to_string_lossy())));
        return Ok(Some(r));
    }

    // ---------- sessions ----------
    if p == "/api/auth/sessions" && m == Method::GET {
        let uid = user_id(c)?;
        let cur = c.bearer.as_deref().map(auth::sess_hash);
        let mut list: Vec<(i64, Value)> = auth::sessions_of_user(&uid)
            .into_iter()
            .map(|(h, s)| {
                (
                    s.created_at,
                    json!({
                        "id": &h[..16], "current": Some(&h) == cur.as_ref(), "createdAt": s.created_at,
                        "ip": if s.ip.is_empty() { "?".to_string() } else { s.ip.clone() },
                        "expires": s.expires, "client": s.client, "label": s.label,
                    }),
                )
            })
            .collect();
        list.sort_by_key(|(t, _)| *t);
        return done(&json!({ "ok": true, "sessions": list.into_iter().map(|(_, v)| v).collect::<Vec<_>>() }));
    }

    if p == "/api/auth/sessions" && m == Method::DELETE {
        let uid = user_id(c)?;
        if c.q("all") == Some("1") {
            let n = auth::revoke_user_sessions(&uid, c.bearer.as_deref());
            c.audit("user-sessions", &label_of(c), &format!("revoked except current ({n})"));
            return done(&json!({ "ok": true, "revoked": n }));
        }
        return Err(bad("specify a session or ?all=1", 400));
    }

    if let Some(sid) = seg("/api/auth/sessions/:id", p).and_then(|mut v| v.pop()).filter(|s| s.len() == 16 && is_hex(s))
        && (m == Method::DELETE || m == Method::PUT)
    {
        let uid = user_id(c)?;
        let cur = c.bearer.as_deref().map(auth::sess_hash);
        let target = auth::sessions_of_user(&uid).into_iter().find(|(h, _)| h.starts_with(&sid)).map(|(h, _)| h);
        if m == Method::DELETE {
            let Some(h) = target else { return Err(bad("session not found", 404)) };
            if Some(&h) == cur.as_ref() {
                return Err(bad("current session: use Logout instead", 400));
            }
            auth::sess_del_hash(&h);
            c.audit("user-sessions", &label_of(c), &format!("session revoked ({sid})"));
            return done(&json!({ "ok": true }));
        }
        let b = c.json().await?;
        let label: String = jstr(&b, "label").trim().chars().take(64).collect();
        if label.chars().any(|ch| (ch < ' ' && ch != '\t') || ch == '\u{7f}') {
            return Err(bad("invalid label", 400));
        }
        let Some(h) = target else { return Err(bad("session not found", 404)) };
        auth::sess_update(&h, |s| s.label = label.clone());
        c.audit("user-sessions", &label_of(c), &format!("session renamed ({sid})"));
        return done(&json!({ "ok": true, "label": label }));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::tests::{body, user_with_pw};
    use crate::routes::auth::tests::{again, ctx_key, ctx_user};
    use crate::types::Role;

    const PUB: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL3mw1LuQAT2PUc88BmtBy3l629wVJOI69IW1D9RV10+ test@host";

    async fn run(c: &Ctx, d: &Db) -> (u16, Value) {
        match handle_db(c, Some(d)).await {
            Ok(Some(r)) => body(r).await,
            Ok(None) => (404, Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "ok": false, "error": e.msg })),
        }
    }

    #[tokio::test]
    async fn own_ssh_keys() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "k@ex.com", "user");
        let c = ctx_user(&u, "POST", "/api/auth/ssh-keys", &json!({"key":PUB,"label":"test"}).to_string());
        let (st, j) = run(&c, &d).await;
        assert_eq!(st, 200, "{j}");
        assert_eq!(j["key"]["fingerprint"], "SHA256:/dSRtr4QjGvcgYa3MtezmIvW/NO+j4PYEYxjNOaAfTM");
        let kid = j["key"]["id"].as_str().unwrap().to_string();
        assert_eq!(run(&again(&c, "POST", "/api/auth/ssh-keys", &json!({"key":PUB}).to_string()), &d).await.0, 409);
        assert_eq!(run(&again(&c, "POST", "/api/auth/ssh-keys", r#"{"key":"whatever"}"#), &d).await.0, 400);
        let (_, l) = run(&again(&c, "GET", "/api/auth/ssh-keys", ""), &d).await;
        assert_eq!(l["keys"][0]["key"].as_str().unwrap(), PUB.rsplit_once(' ').unwrap().0);
        // Another account cannot delete it.
        let v = user_with_pw(&d, "v@ex.com", "user");
        assert_eq!(run(&ctx_user(&v, "DELETE", &format!("/api/auth/ssh-keys/{kid}"), ""), &d).await.0, 404);
        // … nor register the same key.
        assert_eq!(run(&ctx_user(&v, "POST", "/api/auth/ssh-keys", &json!({"key":PUB}).to_string()), &d).await.0, 409);
        assert_eq!(run(&again(&c, "DELETE", &format!("/api/auth/ssh-keys/{kid}"), ""), &d).await.0, 200);
        assert_eq!(run(&again(&c, "GET", "/api/auth/ssh-keys", ""), &d).await.1["keys"], json!([]));
        assert_eq!(run(&ctx_key(Role::Admin, "GET", "/api/auth/ssh-keys", ""), &d).await.0, 403);
    }

    #[tokio::test]
    async fn admin_manages_account_keys() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "k@ex.com", "user");
        let base = format!("/api/users/{}/ssh-keys", u.id);
        let (st, j) = run(&ctx_key(Role::Admin, "POST", &base, &json!({"key":PUB}).to_string()), &d).await;
        assert_eq!(st, 200, "{j}");
        assert_eq!(j["key"]["label"], "key");
        let kid = j["key"]["id"].as_str().unwrap().to_string();
        assert_eq!(run(&ctx_key(Role::Admin, "GET", &base, ""), &d).await.1["keys"].as_array().unwrap().len(), 1);
        assert_eq!(run(&ctx_key(Role::Reader, "GET", &base, ""), &d).await.0, 403);
        assert_eq!(run(&ctx_user(&u, "GET", &base, ""), &d).await.0, 403);
        assert_eq!(run(&ctx_key(Role::Admin, "DELETE", &base, ""), &d).await.0, 400);
        assert_eq!(run(&ctx_key(Role::Admin, "DELETE", &format!("{base}/{kid}"), ""), &d).await.0, 200);
        assert_eq!(run(&ctx_key(Role::Admin, "GET", "/api/users/0000/ssh-keys", ""), &d).await.0, 404);
    }

    #[tokio::test]
    async fn profile_update() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "p@ex.com", "user");
        let c = ctx_user(&u, "PUT", "/api/auth/profile", r#"{"first_name":"","last_name":"X"}"#);
        assert_eq!(run(&c, &d).await.0, 400);
        let (st, j) = run(&again(&c, "PUT", "/api/auth/profile", r#"{"first_name":" Ada ","last_name":"Lovelace"}"#), &d).await;
        assert_eq!((st, j["first_name"].as_str()), (200, Some("Ada")));
        assert_eq!(d.get_user_by_id(&u.id).unwrap().unwrap().last_name, "Lovelace");
    }

    fn multipart(field: &str, filename: &str, data: &[u8]) -> (String, Vec<u8>) {
        let bnd = "XbOuNdArY";
        let mut b = format!("--{bnd}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
        b.extend_from_slice(data);
        b.extend_from_slice(format!("\r\n--{bnd}--\r\n").as_bytes());
        (format!("multipart/form-data; boundary={bnd}"), b)
    }

    fn upload_ctx(base: &Ctx, ct: &str, data: Vec<u8>) -> Ctx {
        let mut h = axum::http::HeaderMap::new();
        h.insert("content-type", ct.parse().unwrap());
        let req = crate::ctx::Req::new(Method::POST, "/api/auth/avatar".into(), Default::default(), h, "127.0.0.1".into(), axum::body::Body::from(data));
        Ctx { req, role: base.role, me: base.me.clone(), bearer: base.bearer.clone(), is_user_session: base.is_user_session, hv: base.hv.clone(), t: String::new() }
    }

    #[tokio::test]
    async fn avatar_upload_validation() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "av@ex.com", "user");
        let base = ctx_user(&u, "GET", "/x", "");
        let (ct, svg) = multipart("avatar", "x.svg", b"<svg></svg>   ");
        assert_eq!(run(&upload_ctx(&base, &ct, svg), &d).await.1["error"], "format rejected (png/jpeg/webp only)");
        let (ct, empty) = multipart("other", "x.png", b"\x89PNG\r\n\x1a\n\0\0\0\r");
        assert_eq!(run(&upload_ctx(&base, &ct, empty), &d).await.1["error"], "missing file");
        assert_eq!(run(&upload_ctx(&base, "application/json", b"{}".to_vec()), &d).await.0, 400);
        // an oversized body is refused while reading (413), not buffered.
        let (ct, big) = multipart("avatar", "a.png", &vec![0u8; AVATAR_BODY_MAX + 1]);
        assert_eq!(run(&upload_ctx(&base, &ct, big), &d).await.0, 413);
        let mut over = b"\x89PNG\r\n\x1a\n\0\0\0\r".to_vec();
        over.resize(AVATAR_MAX + 1, 0);
        let (ct, over) = multipart("avatar", "a.png", &over);
        assert_eq!(run(&upload_ctx(&base, &ct, over), &d).await.1["error"], "avatar too large (512 KB max)");
    }

    #[tokio::test]
    async fn sessions_list_rename_revoke() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "sess@ex.com", "user");
        let a = ctx_user(&u, "GET", "/api/auth/sessions", "");
        let b = ctx_user(&u, "GET", "/x", "");
        let (_, j) = run(&a, &d).await;
        let list = j["sessions"].as_array().unwrap().clone();
        assert_eq!(list.len(), 2);
        let mine = list.iter().find(|s| s["current"] == true).unwrap();
        let other = list.iter().find(|s| s["current"] == false).unwrap();
        assert_eq!(other["id"].as_str().unwrap().len(), 16);
        assert_eq!(mine["client"]["browser"], "?");
        let oid = other["id"].as_str().unwrap().to_string();
        let mid = mine["id"].as_str().unwrap().to_string();
        let (st, j) = run(&again(&a, "PUT", &format!("/api/auth/sessions/{mid}"), &json!({"label":"x".repeat(70)}).to_string()), &d).await;
        assert_eq!((st, j["label"].as_str().map(str::len)), (200, Some(64)));
        assert_eq!(run(&again(&a, "PUT", &format!("/api/auth/sessions/{mid}"), r#"{"label":"a\nb"}"#), &d).await.0, 400);
        assert_eq!(run(&again(&a, "PUT", "/api/auth/sessions/ffffffffffffffff", r#"{"label":"n"}"#), &d).await.0, 404);
        assert_eq!(run(&again(&a, "DELETE", &format!("/api/auth/sessions/{mid}"), ""), &d).await.0, 400);
        // Another account cannot see / revoke these sessions.
        let v = user_with_pw(&d, "other@ex.com", "user");
        assert_eq!(run(&ctx_user(&v, "DELETE", &format!("/api/auth/sessions/{oid}"), ""), &d).await.0, 404);
        assert_eq!(run(&again(&a, "DELETE", &format!("/api/auth/sessions/{oid}"), ""), &d).await.0, 200);
        assert!(auth::sess_get_raw(b.bearer.as_deref()).is_none());
        assert_eq!(run(&again(&a, "DELETE", "/api/auth/sessions", ""), &d).await.0, 400);
    }
}
