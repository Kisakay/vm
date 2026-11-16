//! First boot (port of `src/onboarding.ts`): first admin account, first
//! hypervisor (tested live before anything is written), finish.

use crate::accounts::{audit_req, hash_password, norm_email};
use crate::auth;
use crate::ctx::{Req, jstr};
use crate::db::{Db, is_unique_violation, udb};
use crate::error::{Handled, bad, done};
use crate::exec::hv_key_file;
use crate::hv_mgmt::{insert_hypervisor_with_id, reload_hvs, validate_hv_input};
use crate::parse::{password_policy, validate_profile_name};
use crate::types::Hv;
use serde_json::json;

/// Serializes "is an admin needed? → create it" (onboarding + claim-admin).
/// The TS check and insert ran without an `await` in between on a single
/// thread; with tokio's worker threads two racing requests could both see
/// "no admin" and both create one.
pub static ADMIN_CREATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Admin rows of ANY state (an admin that was disabled still exists: the
/// panel is owned, it must not become claimable again).
pub fn admin_rows(d: &Db) -> rusqlite::Result<i64> {
    d.conn().query_row("SELECT COUNT(*) FROM users WHERE role = 'admin'", [], |r| r.get(0))
}

/// No active admin account (claim-admin with the API key is allowed).
pub fn need_admin_db(d: &Db) -> bool {
    d.count_admins().map(|n| n == 0).unwrap_or(false)
}

/// Public onboarding still open? Never done AND no admin row at all.
pub fn needed_db(d: &Db) -> bool {
    let onboarded = d.get_meta("onboarded").ok().flatten().as_deref() == Some("1");
    !onboarded && admin_rows(d).map(|n| n == 0).unwrap_or(false)
}

pub fn needed() -> bool {
    udb().map(needed_db).unwrap_or(false)
}

pub async fn route(r: &Req) -> Handled {
    let Some(d) = udb() else { return Err(bad("accounts disabled", 503)) };
    route_db(d, r).await
}

pub async fn route_db(d: &Db, r: &Req) -> Handled {
    let p = r.path.as_str();
    if !matches!(p, "/api/onboarding/admin" | "/api/onboarding/hypervisor" | "/api/onboarding/finish") {
        return Ok(None);
    }
    let ip = r.ip.clone();
    if auth::onboard_limited(&ip) {
        return Err(bad("too many attempts, retry in an hour", 429));
    }
    let b = r.json().await?;
    match p {
        "/api/onboarding/admin" => admin(d, r, &b).await,
        "/api/onboarding/hypervisor" => hypervisor(d, r, &b).await,
        _ => {
            let setup = jstr(&b, "setupToken");
            if !auth::valid_setup_token(&setup) {
                auth::onboard_note_fail(&ip);
                return Err(bad("invalid or expired setup session", 403));
            }
            auth::drop_setup_token(&setup);
            d.set_meta("onboarded", "1")?;
            audit_req(r, "onboard", "onboarding", "done");
            done(&json!({ "ok": true }))
        }
    }
}

async fn admin(d: &Db, r: &Req, b: &serde_json::Value) -> Handled {
    let ip = &r.ip;
    let first = jstr(b, "first_name");
    let last = jstr(b, "last_name");
    let email = norm_email(&jstr(b, "email"));
    let who = if email.is_empty() { "?".to_string() } else { email.clone() };
    // Validate before taking the lock / checking state.
    if validate_profile_name(&first).is_some() || validate_profile_name(&last).is_some() {
        auth::onboard_note_fail(ip);
        audit_req(r, "onboard-admin-fail", &who, "invalid first/last name");
        return Err(bad("invalid first/last name (1-64 chars)", 400));
    }
    if !crate::accounts::valid_account_email(&email) {
        auth::onboard_note_fail(ip);
        audit_req(r, "onboard-admin-fail", &who, "invalid email");
        return Err(bad("invalid email", 400));
    }
    let pw = jstr(b, "password");
    if let Some(pol) = password_policy(&pw) {
        auth::onboard_note_fail(ip);
        audit_req(r, "onboard-admin-fail", &email, &format!("password rejected: {pol}"));
        return Err(bad(pol, 400));
    }
    let hash = hash_password(pw).await?;
    let _g = ADMIN_CREATION.lock().await;
    if !needed_db(d) {
        auth::onboard_note_fail(ip);
        return Err(bad("onboarding already done", 409));
    }
    if d.get_user_by_email(&email)?.is_some() {
        auth::onboard_note_fail(ip);
        audit_req(r, "onboard-admin-fail", &email, "account exists");
        return Err(bad("account exists", 409));
    }
    let u = match d.create_user(&email, "admin") {
        Ok(u) => u,
        Err(e) if is_unique_violation(&e) => {
            auth::onboard_note_fail(ip);
            audit_req(r, "onboard-admin-fail", &email, "account exists (race)");
            return Err(bad("account exists", 409));
        }
        Err(e) => return Err(e.into()),
    };
    d.set_user_profile(&u.id, &first, &last)?;
    d.set_user_password(&u.id, &hash)?;
    d.delete_user_tokens(&u.id)?;
    // the panel is owned from now on, even if the wizard is never
    // finished (tab closed after step 1): the public step can never reopen.
    d.set_meta("onboarded", "1")?;
    let setup = auth::issue_setup_token();
    audit_req(r, "onboard-admin", &u.email, "first admin created");
    done(&json!({ "ok": true, "user": { "id": u.id, "email": u.email }, "setupToken": setup }))
}

async fn hypervisor(d: &Db, r: &Req, b: &serde_json::Value) -> Handled {
    let setup = jstr(b, "setupToken");
    if !auth::valid_setup_token(&setup) {
        auth::onboard_note_fail(&r.ip);
        return Err(bad("invalid or expired setup session", 403));
    }
    let mut input = b.clone();
    if b.get("name").is_none() {
        input["name"] = json!("default");
    }
    let v = match validate_hv_input(&input) {
        Ok(v) => v,
        Err(e) => {
            auth::onboard_note_fail(&r.ip);
            return Err(bad(e, 400));
        }
    };
    let hv = Hv { id: "legacy".into(), name: v.name.clone(), uri: v.uri.clone(), ssh: v.ssh.clone(), pool: v.pool.clone(), remote: !v.uri.is_empty() };
    // Probe BEFORE writing: never overwrite legacy with a dead endpoint
    // (2026-10-10 incident). Both virsh AND ssh required.
    let t = crate::probe::probe_hv(&hv.uri, &hv.ssh, &hv_key_file(&hv)).await;
    if !t.virsh_ok || !t.ssh_ok {
        let why = if t.error.is_empty() { "unreachable" } else { &t.error };
        audit_req(r, "onboard-hv-fail", &v.name, why);
        return Err(bad(format!("hypervisor unreachable: {}", if t.error.is_empty() { "check URI/SSH" } else { &t.error }), 502));
    }
    let saved = if d.get_hypervisor("legacy")?.is_some() {
        d.update_hypervisor(
            "legacy",
            &crate::db::HypervisorPatch { name: Some(v.name.clone()), uri: Some(v.uri.clone()), ssh: Some(v.ssh.clone()), pool: Some(v.pool.clone()) },
        )
        .map(|_| ())
    } else {
        insert_hypervisor_with_id(d, "legacy", &v, false)
    };
    if let Err(e) = saved {
        return Err(if is_unique_violation(&e) { bad("node name already in use", 409) } else { bad(format!("save failed: {e}"), 500) });
    }
    // Active iff reachable AND trusted (local = nothing to check).
    d.set_hypervisor_active("legacy", !hv.remote || t.trusted)?;
    reload_hvs();
    audit_req(r, "onboard-hv", &v.name, &format!("{} (virsh:ok)", if v.uri.is_empty() { "local" } else { &v.uri }));
    done(&json!({ "ok": true, "test": t }))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn post(d: &Db, path: &str, b: serde_json::Value, ip: &str) -> (u16, serde_json::Value) {
        let mut r = Req::for_test("POST", path, &b.to_string());
        r.ip = ip.into();
        match route_db(d, &r).await {
            Ok(Some(resp)) => crate::accounts::tests::body(resp).await,
            Ok(None) => (404, serde_json::Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "error": e.msg })),
        }
    }

    #[tokio::test]
    async fn admin_step_then_closed_for_good() {
        let d = Db::open_in_memory().unwrap();
        let ip = "198.51.100.10";
        assert!(needed_db(&d));
        let (st, _) = post(&d, "/api/onboarding/admin", json!({"first_name":"A","last_name":"Root","email":"root@ex.com","password":"x"}), ip).await;
        assert_eq!(st, 400);
        let (st, j) = post(&d, "/api/onboarding/admin", json!({"first_name":"Ada","last_name":"Root","email":"root@ex.com","password":"GoodPassword123"}), ip).await;
        assert_eq!(st, 200, "{j}");
        assert!(j["setupToken"].as_str().unwrap().len() >= 32);
        // closed immediately, even without /finish …
        assert!(!needed_db(&d));
        // … and even if every admin gets disabled later.
        let id = j["user"]["id"].as_str().unwrap().to_string();
        d.set_user_active(&id, false).unwrap();
        d.conn().execute("DELETE FROM meta WHERE k = 'onboarded'", []).unwrap();
        assert!(!needed_db(&d));
        let (st, _) = post(&d, "/api/onboarding/admin", json!({"first_name":"X","last_name":"Y","email":"x@ex.com","password":"GoodPassword123"}), ip).await;
        assert_eq!(st, 409);
        // finish with a bad token / good token.
        assert_eq!(post(&d, "/api/onboarding/finish", json!({"setupToken":"nope"}), ip).await.0, 403);
        let tok = j["setupToken"].as_str().unwrap();
        assert_eq!(post(&d, "/api/onboarding/finish", json!({"setupToken":tok}), ip).await.0, 200);
        assert_eq!(post(&d, "/api/onboarding/finish", json!({"setupToken":tok}), ip).await.0, 403);
    }

    #[tokio::test]
    async fn concurrent_admin_creation_yields_one_admin() {
        let d = std::sync::Arc::new(Db::open_in_memory().unwrap());
        let mut hs = Vec::new();
        for i in 0..4 {
            let d = d.clone();
            hs.push(tokio::spawn(async move {
                let b = json!({"first_name":"A","last_name":"B","email":format!("a{i}@ex.com"),"password":"GoodPassword123"});
                post(&d, "/api/onboarding/admin", b, &format!("198.51.100.{}", 20 + i)).await.0
            }));
        }
        let mut ok = 0;
        for h in hs {
            if h.await.unwrap() == 200 {
                ok += 1;
            }
        }
        assert_eq!(ok, 1);
        assert_eq!(admin_rows(&d).unwrap(), 1);
    }

    #[tokio::test]
    async fn hypervisor_step_requires_token_and_valid_input() {
        let d = Db::open_in_memory().unwrap();
        let ip = "198.51.100.40";
        assert_eq!(post(&d, "/api/onboarding/hypervisor", json!({"setupToken":"nope"}), ip).await.0, 403);
        let tok = auth::issue_setup_token();
        let (st, j) = post(&d, "/api/onboarding/hypervisor", json!({"setupToken":tok,"uri":"qemu+ssh://root@h/system?command=/tmp/x","ssh":"root@h"}), ip).await;
        assert_eq!(st, 400, "{j}");
        assert!(d.get_hypervisor("legacy").unwrap().is_none());
    }

    #[tokio::test]
    async fn rate_limited_after_failures() {
        let d = Db::open_in_memory().unwrap();
        let ip = "198.51.100.50";
        for _ in 0..5 {
            post(&d, "/api/onboarding/finish", json!({"setupToken":"nope"}), ip).await;
        }
        assert_eq!(post(&d, "/api/onboarding/finish", json!({"setupToken":"nope"}), ip).await.0, 429);
    }
}
