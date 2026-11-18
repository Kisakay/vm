//! `/api/users*` - account administration (port of `src/routes/users.ts`).

use crate::auth;
use crate::config::{cfg, valid_name};
use crate::ctx::{Ctx, jstr, seg};
use crate::db::{Db, UserRow, is_unique_violation, udb};
use crate::error::{ApiError, Handled, bad, done};
use crate::parse::validate_profile_name;
use crate::routes::auth::apply_email_change;
use axum::http::Method;
use serde_json::{Value, json};

pub async fn handle(c: &Ctx) -> Handled {
    handle_db(c, udb()).await
}

fn is_hex(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `/api/users/<hex id><suffix>` → id.
fn user_path(p: &str, suffix: &str) -> Option<String> {
    let id = seg(&format!("/api/users/:id{suffix}"), p)?.pop()?;
    is_hex(&id).then_some(id)
}

fn disp(d: &Db, id: &str) -> String {
    d.get_vm_display(id).ok().flatten().unwrap_or_else(|| id.to_string())
}

fn invite_url(raw: &str) -> String {
    format!("{}/#/set-password?token={raw}", cfg().app_url)
}

fn get_user(d: &Db, id: &str) -> Result<UserRow, ApiError> {
    d.get_user_by_id(id)?.ok_or_else(|| bad("account not found", 404))
}

/// Would removing admin rights from `u` leave no active admin? Only an
/// ACTIVE admin counts (a disabled admin is not part of
/// `count_admins()`, so the TS refused to demote/delete it whenever exactly
/// one other admin was active).
fn is_last_admin(d: &Db, u: &UserRow) -> Result<bool, ApiError> {
    Ok(u.role == "admin" && u.is_active() && d.count_admins()? <= 1)
}

fn spawn_assigned_mail(c: &Ctx, email: String, names: Vec<String>, what: &'static str) {
    let ip = c.ip.clone();
    tokio::spawn(async move {
        let list = names.join(", ");
        let mailed = crate::mailer::send_assigned(email.clone(), names).await;
        crate::audit::audit("assign", &email, &format!("{what} mail {} ({list})", if mailed { "sent" } else { "not sent (SMTP down)" }), Some(&ip));
    });
}

pub async fn handle_db(c: &Ctx, d: Option<&Db>) -> Handled {
    let p = c.path.as_str();
    let m = c.method.clone();
    let mine = (p == "/api/users" && (m == Method::GET || m == Method::POST))
        || (user_path(p, "").is_some() && (m == Method::PUT || m == Method::DELETE))
        || ((user_path(p, "/reset").is_some() || user_path(p, "/invite").is_some() || user_path(p, "/enable").is_some()) && m == Method::POST)
        || (user_path(p, "/vms").is_some() && m == Method::PUT);
    // the TS caught EVERY POST/DELETE under /api/users/ here, so
    // POST/DELETE /api/users/:id/ssh-keys (routes/self) always answered
    // 404 "account not found" - and DELETE /api/users/:id/enable disabled
    // the account. Only our own paths are handled now.
    if !mine {
        return Ok(None);
    }
    c.require_admin()?;
    let d = d.ok_or_else(|| bad("accounts disabled", 503))?;

    if p == "/api/users" && m == Method::GET {
        let mut out = Vec::new();
        for u in d.list_users()? {
            let vms: Vec<String> = d.owned_vms(&u.id)?.iter().map(|id| disp(d, id)).collect();
            let mut v = serde_json::to_value(&u)?;
            v["vms"] = json!(vms);
            out.push(v);
        }
        return done(&json!({ "ok": true, "users": out }));
    }

    if p == "/api/users" && m == Method::POST {
        let b = c.json().await?;
        let email = jstr(&b, "email").trim().to_lowercase();
        if !crate::accounts::valid_account_email(&email) {
            return Err(bad("invalid email", 400));
        }
        if d.get_user_by_email(&email)?.is_some() {
            return Err(bad("account already exists", 409));
        }
        let first = jstr(&b, "first_name");
        let last = jstr(&b, "last_name");
        if (!first.is_empty() || !last.is_empty()) && (validate_profile_name(&first).is_some() || validate_profile_name(&last).is_some()) {
            return Err(bad("invalid first/last name (1-64 chars)", 400));
        }
        let role = match b.get("role") {
            None | Some(Value::Null) => "user".to_string(),
            Some(_) => jstr(&b, "role"),
        };
        if role != "user" && role != "admin" {
            return Err(bad("invalid role (user|admin)", 400));
        }
        let u = match d.create_user(&email, &role) {
            Ok(u) => u,
            Err(e) if is_unique_violation(&e) => return Err(bad("account already exists", 409)),
            Err(e) => return Err(e.into()),
        };
        if !first.is_empty() || !last.is_empty() {
            d.set_user_profile(&u.id, &first, &last)?;
        }
        let raw = d.create_token(&u.id, "invite", cfg().invite_ttl_ms)?;
        tokio::spawn(crate::mailer::send_invite(u.email.clone(), raw.clone()));
        c.audit("user-create", &email, &format!("account created (role {role})"));
        return done(&json!({
            "ok": true,
            "user": { "id": u.id, "email": u.email, "role": role, "first_name": first.trim(), "last_name": last.trim() },
            "inviteUrl": invite_url(&raw),
        }));
    }

    if let Some(uid) = user_path(p, "")
        && m == Method::PUT
    {
        let u = get_user(d, &uid)?;
        let b = c.json().await?;
        let mut changed: Vec<String> = Vec::new();
        // Validate everything before writing anything (the TS applied the
        // profile, then could fail on the email and answer 400 half-done).
        let profile = if b.get("first_name").is_some() || b.get("last_name").is_some() {
            let pick = |k: &str, cur: &str| match b.get(k) {
                None | Some(Value::Null) => cur.to_string(),
                Some(_) => jstr(&b, k),
            };
            let first = pick("first_name", &u.first_name);
            let last = pick("last_name", &u.last_name);
            if validate_profile_name(&first).is_some() || validate_profile_name(&last).is_some() {
                return Err(bad("invalid first/last name (1-64 chars)", 400));
            }
            Some((first, last))
        } else {
            None
        };
        let email = match b.get("email") {
            None => None,
            Some(_) => {
                let e = jstr(&b, "email").trim().to_lowercase();
                if !crate::accounts::valid_account_email(&e) {
                    return Err(bad("invalid email", 400));
                }
                if d.get_user_by_email(&e)?.is_some_and(|x| x.id != u.id) {
                    return Err(bad("email already in use", 409));
                }
                (e != u.email).then_some(e)
            }
        };
        let role = match b.get("role") {
            None => None,
            Some(_) => {
                let nr = jstr(&b, "role");
                if nr != "user" && nr != "admin" {
                    return Err(bad("invalid role (user|admin)", 400));
                }
                if nr != u.role {
                    if c.user_id() == Some(u.id.as_str()) && nr != "admin" {
                        return Err(bad("cannot remove your own admin role", 400));
                    }
                    if nr != "admin" && is_last_admin(d, &u)? {
                        return Err(bad("last admin: promote another one first", 400));
                    }
                    Some(nr)
                } else {
                    None
                }
            }
        };
        if let Some((first, last)) = profile {
            d.set_user_profile(&u.id, &first, &last)?;
            changed.push("profile".into());
        }
        if let Some(e) = email {
            match d.set_user_email(&u.id, &e) {
                Ok(()) => {}
                Err(err) if is_unique_violation(&err) => return Err(bad("email already in use", 409)),
                Err(err) => return Err(err.into()),
            }
            // links mailed to the old address die, sessions follow.
            d.delete_email_change(&u.id)?;
            apply_email_change(d, &u.id, &e);
            changed.push("email".into());
        }
        if let Some(nr) = role {
            d.set_user_role(&u.id, &nr)?;
            auth::revoke_user_sessions(&u.id, None);
            changed.push(format!("role {nr}"));
        }
        if !changed.is_empty() {
            c.audit("user-update", &u.email, &changed.join(", "));
        }
        return done(&json!({ "ok": true, "changed": changed }));
    }

    if let Some(uid) = user_path(p, "/reset") {
        let u = get_user(d, &uid)?;
        if !u.is_active() {
            return Err(bad("account disabled", 400));
        }
        let raw = d.create_token(&u.id, "reset", cfg().reset_ttl_ms)?;
        let n = auth::revoke_user_sessions(&u.id, None);
        crate::pat::revoke_all(d, &u.id);
        tokio::spawn(crate::mailer::send_reset(u.email.clone(), raw.clone()));
        c.audit("user-reset-admin", &u.email, &format!("link sent, {n} session(s) revoked"));
        return done(&json!({ "ok": true, "inviteUrl": invite_url(&raw) }));
    }

    if let Some(uid) = user_path(p, "/invite") {
        let u = get_user(d, &uid)?;
        if !u.is_active() {
            return Err(bad("account disabled", 400));
        }
        let raw = d.create_token(&u.id, "invite", cfg().invite_ttl_ms)?;
        tokio::spawn(crate::mailer::send_invite(u.email.clone(), raw.clone()));
        c.audit("user-invite", &u.email, "invite resent");
        return done(&json!({ "ok": true, "inviteUrl": invite_url(&raw) }));
    }

    if let Some(uid) = user_path(p, "/enable") {
        let u = get_user(d, &uid)?;
        d.set_user_active(&u.id, true)?;
        c.audit("user-enable", &u.email, "account reactivated");
        return done(&json!({ "ok": true }));
    }

    if let Some(uid) = user_path(p, "")
        && m == Method::DELETE
    {
        let u = get_user(d, &uid)?;
        if c.q("hard") == Some("true") {
            if c.user_id() == Some(u.id.as_str()) {
                return Err(bad("cannot delete yourself", 400));
            }
            if is_last_admin(d, &u)? {
                return Err(bad("last admin: promote another one first", 400));
            }
            let owned = d.owned_vms(&u.id)?;
            let transfer = c.q("transfer").unwrap_or("").to_string();
            if !owned.is_empty() && transfer.is_empty() {
                return Err(bad(format!("account owns {} VM(s): specify ?transfer=<userId>", owned.len()), 400));
            }
            if !transfer.is_empty() {
                let tgt = d.get_user_by_id(&transfer)?.filter(|t| t.is_active());
                let Some(tgt) = tgt else { return Err(bad("transfer target not found or disabled", 400)) };
                if tgt.id == u.id {
                    return Err(bad("cannot transfer to yourself", 400));
                }
                for vm in &owned {
                    d.assign_vm(vm, &tgt.id)?;
                }
                if !owned.is_empty() {
                    spawn_assigned_mail(c, tgt.email.clone(), owned.iter().map(|id| disp(d, id)).collect(), "transfer");
                }
            } else {
                // the VMs still exist - keep their pool/meta/quota.
                for vm in &owned {
                    d.release_vm(vm)?;
                }
            }
            crate::avatars::remove(&u.id, &u.avatar);
            auth::revoke_user_sessions(&u.id, None);
            d.delete_user_account(&u.id)?;
            let detail = if owned.is_empty() { "deleted".to_string() } else { format!("deleted, {} VM(s) → {transfer}", owned.len()) };
            c.audit("user-delete", &u.email, &detail);
            return done(&json!({ "ok": true, "transferred": owned.len() }));
        }
        // disabling yourself or the last active admin locked the
        // panel's administration out (only the API key could recover).
        if c.user_id() == Some(u.id.as_str()) {
            return Err(bad("cannot disable yourself", 400));
        }
        if is_last_admin(d, &u)? {
            return Err(bad("last admin: promote another one first", 400));
        }
        d.set_user_active(&u.id, false)?;
        d.delete_user_tokens(&u.id)?;
        auth::revoke_user_sessions(&u.id, None);
        crate::pat::revoke_all(d, &u.id);
        c.audit("user-disable", &u.email, "account disabled + sessions revoked");
        return done(&json!({ "ok": true }));
    }

    if let Some(uid) = user_path(p, "/vms") {
        let u = get_user(d, &uid)?;
        let b = c.json().await?;
        let Some(list) = b.get("vms").and_then(Value::as_array) else {
            return Err(bad("vms: expected array [{vm, quota?}]", 400));
        };
        // bound BEFORE the loop - each unknown entry costs a
        // `virsh dominfo` (SSH round-trip); the TS checked after the loop.
        if list.len() > 100 {
            return Err(bad("too many VMs (max 100)", 400));
        }
        let mut want: Vec<(String, Option<i64>)> = Vec::new();
        for e in list {
            let raw = jstr(e, "vm");
            if !valid_name(&raw) {
                return Err(bad(format!("invalid VM name: {raw}"), 400));
            }
            let vm = match d.resolve_vm_id(&raw)? {
                Some(id) => id,
                None => {
                    // Live VM unknown to the panel: auto-register (uuid = display = name).
                    let live = crate::exec::virsh(&c.hv, &["dominfo", &raw]).await;
                    if !live.ok() {
                        return Err(bad(format!("unknown VM: {raw}"), 404));
                    }
                    let _ = d.set_vm_name(&raw, &raw);
                    raw.clone()
                }
            };
            let q = match e.get("quota") {
                None => None,
                Some(v) => {
                    let n = v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()));
                    match n {
                        Some(n) if n.fract() == 0.0 && (0.0..=100.0).contains(&n) => Some(n as i64),
                        _ => return Err(bad(format!("invalid quota for {raw} (0-100)"), 400)),
                    }
                }
            };
            match want.iter_mut().find(|(v, _)| *v == vm) {
                Some(slot) => slot.1 = q,
                None => want.push((vm, q)),
            }
        }
        let current = d.owned_vms(&u.id)?;
        for vm in &current {
            if !want.iter().any(|(w, _)| w == vm) {
                // unchecking keeps the VM's pool/meta/quota.
                d.release_vm(vm)?;
            }
        }
        let mut added = Vec::new();
        for (vm, q) in &want {
            if !current.contains(vm) {
                added.push(disp(d, vm));
            }
            d.assign_vm(vm, &u.id)?;
            if let Some(q) = q {
                d.set_vm_quota(vm, *q)?;
            }
        }
        let names: Vec<String> = want.iter().map(|(v, _)| disp(d, v)).collect();
        c.audit("assign", &u.email, &format!("VMs: {}", if names.is_empty() { "(none)".to_string() } else { names.join(", ") }));
        if !added.is_empty() {
            spawn_assigned_mail(c, u.email.clone(), added, "assignment");
        }
        let vms: Vec<String> = d.owned_vms(&u.id)?.iter().map(|id| disp(d, id)).collect();
        return done(&json!({ "ok": true, "vms": vms }));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::tests::{body, user_with_pw};
    use crate::ctx::Req;
    use crate::routes::auth::tests::{ctx_key, ctx_user, hv};
    use crate::types::Role;

    async fn run(c: &Ctx, d: &Db) -> (u16, Value) {
        match handle_db(c, Some(d)).await {
            Ok(Some(r)) => body(r).await,
            Ok(None) => (404, Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "ok": false, "error": e.msg })),
        }
    }

    fn with_query(mut c: Ctx, q: &str) -> Ctx {
        c.req.query = crate::ctx::parse_query(q);
        c
    }

    fn key(m: &str, p: &str, b: Value) -> Ctx {
        ctx_key(Role::Admin, m, p, &b.to_string())
    }

    #[tokio::test]
    async fn create_list_and_roles() {
        let d = Db::open_in_memory().unwrap();
        let (st, j) = run(&key("POST", "/api/users", json!({"email":"U2@ex.com","first_name":"U","last_name":"Two"})), &d).await;
        assert_eq!(st, 200, "{j}");
        assert_eq!(j["user"]["role"], "user");
        assert!(j["inviteUrl"].as_str().unwrap().contains("#/set-password?token="));
        let id = j["user"]["id"].as_str().unwrap().to_string();
        assert_eq!(run(&key("POST", "/api/users", json!({"email":"u2@ex.com"})), &d).await.0, 409);
        assert_eq!(run(&key("POST", "/api/users", json!({"email":"x@ex.com","role":"root"})), &d).await.0, 400);
        // passes the old format check but would be spliced into RCPT TO / To:.
        assert_eq!(run(&key("POST", "/api/users", json!({"email":"a@b.co>,<x.yz"})), &d).await.0, 400);
        let (_, l) = run(&key("GET", "/api/users", Value::Null), &d).await;
        assert_eq!(l["users"][0]["email"], "u2@ex.com");
        assert!(l["users"][0].get("pass_hash").is_none());
        assert_eq!(run(&key("PUT", &format!("/api/users/{id}"), json!({"role":"super"})), &d).await.0, 400);
        assert_eq!(run(&key("PUT", &format!("/api/users/{id}"), json!({"role":"admin"})), &d).await.1["changed"][0], "role admin");
        // Reader key / user session: refused.
        assert_eq!(run(&ctx_key(Role::Reader, "GET", "/api/users", ""), &d).await.0, 403);
        let u = user_with_pw(&d, "plain@ex.com", "user");
        assert_eq!(run(&ctx_user(&u, "GET", "/api/users", ""), &d).await.0, 403);
    }

    #[tokio::test]
    async fn last_admin_and_self_protection() {
        let d = Db::open_in_memory().unwrap();
        let root = user_with_pw(&d, "root@ex.com", "admin");
        let me = ctx_user(&root, "PUT", &format!("/api/users/{}", root.id), r#"{"role":"user"}"#);
        assert_eq!(run(&me, &d).await.0, 400);
        // cannot disable yourself / the last active admin.
        let dis = ctx_user(&root, "DELETE", &format!("/api/users/{}", root.id), "");
        assert_eq!(run(&dis, &d).await.1["error"], "cannot disable yourself");
        assert_eq!(run(&key("DELETE", &format!("/api/users/{}", root.id), Value::Null), &d).await.1["error"], "last admin: promote another one first");
        assert!(d.get_user_by_id(&root.id).unwrap().unwrap().is_active());
        // a DISABLED admin can be demoted / deleted while one other admin is active.
        let old = user_with_pw(&d, "old@ex.com", "admin");
        assert_eq!(run(&key("DELETE", &format!("/api/users/{}", old.id), Value::Null), &d).await.0, 200);
        assert_eq!(run(&key("PUT", &format!("/api/users/{}", old.id), json!({"role":"user"})), &d).await.0, 200);
        let del = with_query(key("DELETE", &format!("/api/users/{}", old.id), Value::Null), "hard=true");
        assert_eq!(run(&del, &d).await.0, 200);
        assert!(d.get_user_by_id(&old.id).unwrap().is_none());
    }

    #[tokio::test]
    async fn role_change_and_disable_revoke_sessions() {
        let d = Db::open_in_memory().unwrap();
        user_with_pw(&d, "root@ex.com", "admin");
        let u = user_with_pw(&d, "s@ex.com", "user");
        let s1 = ctx_user(&u, "GET", "/x", "");
        assert_eq!(run(&key("PUT", &format!("/api/users/{}", u.id), json!({"role":"admin"})), &d).await.0, 200);
        assert!(auth::sess_get_raw(s1.bearer.as_deref()).is_none());
        let u = d.get_user_by_id(&u.id).unwrap().unwrap();
        let s2 = ctx_user(&u, "GET", "/x", "");
        assert_eq!(run(&key("DELETE", &format!("/api/users/{}", u.id), Value::Null), &d).await.0, 200);
        assert!(auth::sess_get_raw(s2.bearer.as_deref()).is_none());
        assert!(!d.get_user_by_id(&u.id).unwrap().unwrap().is_active());
        assert_eq!(run(&key("POST", &format!("/api/users/{}/reset", u.id), Value::Null), &d).await.0, 400);
        assert_eq!(run(&key("POST", &format!("/api/users/{}/enable", u.id), Value::Null), &d).await.0, 200);
        let (st, j) = run(&key("POST", &format!("/api/users/{}/reset", u.id), Value::Null), &d).await;
        assert_eq!(st, 200);
        assert!(j["inviteUrl"].as_str().unwrap().contains("token="));
    }

    #[tokio::test]
    async fn admin_email_change_kills_old_links() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "a@ex.com", "user");
        let s = ctx_user(&u, "GET", "/x", "");
        user_with_pw(&d, "b@ex.com", "user");
        let link = d.create_token(&u.id, "invite", 60_000).unwrap();
        assert_eq!(run(&key("PUT", &format!("/api/users/{}", u.id), json!({"email":"b@ex.com"})), &d).await.0, 409);
        // Validation failure must not leave a half-applied profile change.
        assert_eq!(run(&key("PUT", &format!("/api/users/{}", u.id), json!({"first_name":"Neo","email":"bad"})), &d).await.0, 400);
        assert_eq!(d.get_user_by_id(&u.id).unwrap().unwrap().first_name, "");
        let (st, j) = run(&key("PUT", &format!("/api/users/{}", u.id), json!({"email":"C@ex.com"})), &d).await;
        assert_eq!((st, j["changed"][0].as_str()), (200, Some("email")));
        assert!(d.peek_token(&link).unwrap().is_none());
        assert_eq!(auth::sess_get_raw(s.bearer.as_deref()).unwrap().email.as_deref(), Some("c@ex.com"));
    }

    #[tokio::test]
    async fn hard_delete_transfer_and_release() {
        let d = Db::open_in_memory().unwrap();
        let root = user_with_pw(&d, "root@ex.com", "admin");
        let u = user_with_pw(&d, "u@ex.com", "user");
        d.set_vm_name("uuid-1", "testvm").unwrap();
        d.assign_vm("uuid-1", &u.id).unwrap();
        d.set_vm_pool("uuid-1", "fast").unwrap();
        let path = format!("/api/users/{}", u.id);
        assert_eq!(run(&with_query(key("DELETE", &path, Value::Null), "hard=true"), &d).await.0, 400);
        let (st, j) = run(&with_query(key("DELETE", &path, Value::Null), &format!("hard=true&transfer={}", root.id)), &d).await;
        assert_eq!((st, j["transferred"].as_u64()), (200, Some(1)));
        assert_eq!(d.vm_owner("uuid-1").unwrap().as_deref(), Some(root.id.as_str()));
        // Without transfer: ownership released, pool kept.
        let v = user_with_pw(&d, "v@ex.com", "user");
        d.assign_vm("uuid-1", &v.id).unwrap();
        let ctx = with_query(key("DELETE", &format!("/api/users/{}", v.id), Value::Null), &format!("hard=true&transfer={}", v.id));
        assert_eq!(run(&ctx, &d).await.0, 400);
        d.release_vm("uuid-1").unwrap();
        assert_eq!(run(&with_query(key("DELETE", &format!("/api/users/{}", v.id), Value::Null), "hard=true"), &d).await.0, 200);
        assert_eq!(d.vm_pool("uuid-1").unwrap(), "fast");
    }

    #[tokio::test]
    async fn vm_assignment_desired_state() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "u@ex.com", "user");
        d.set_vm_name("uuid-a", "a").unwrap();
        d.set_vm_name("uuid-b", "b").unwrap();
        d.set_vm_pool("uuid-a", "fast").unwrap();
        let path = format!("/api/users/{}/vms", u.id);
        assert_eq!(run(&key("PUT", &path, json!({"vms":"a"})), &d).await.0, 400);
        assert_eq!(run(&key("PUT", &path, json!({"vms":[{"vm":"a b"}]})), &d).await.0, 400);
        assert_eq!(run(&key("PUT", &path, json!({"vms":[{"vm":"a","quota":101}]})), &d).await.0, 400);
        let (st, j) = run(&key("PUT", &path, json!({"vms":[{"vm":"a","quota":5},{"vm":"uuid-b"}]})), &d).await;
        assert_eq!(st, 200, "{j}");
        assert_eq!(j["vms"], json!(["a", "b"]));
        assert_eq!(d.vm_quota("uuid-a").unwrap(), 5);
        let (_, j) = run(&key("PUT", &path, json!({"vms":[{"vm":"b"}]})), &d).await;
        assert_eq!(j["vms"], json!(["b"]));
        assert_eq!(d.vm_pool("uuid-a").unwrap(), "fast", "release keeps the pool");
        // the size limit is checked before any lookup.
        let many: Vec<Value> = (0..101).map(|i| json!({"vm": format!("ghost{i}")})).collect();
        assert_eq!(run(&key("PUT", &path, json!({"vms": many})), &d).await.1["error"], "too many VMs (max 100)");
    }

    #[tokio::test]
    async fn foreign_paths_fall_through() {
        let d = Db::open_in_memory().unwrap();
        let u = user_with_pw(&d, "k@ex.com", "user");
        // these belong to routes/self_.rs.
        for (m, p) in [("POST", format!("/api/users/{}/ssh-keys", u.id)), ("DELETE", format!("/api/users/{}/ssh-keys/abcd", u.id)), ("DELETE", format!("/api/users/{}/enable", u.id))] {
            let c = Ctx { req: Req::for_test(m, &p, "{}"), role: Role::Admin, me: None, bearer: None, is_user_session: false, hv: hv(), t: String::new() };
            assert!(handle_db(&c, Some(&d)).await.unwrap().is_none(), "{m} {p}");
        }
        assert!(d.get_user_by_id(&u.id).unwrap().unwrap().is_active());
    }
}
