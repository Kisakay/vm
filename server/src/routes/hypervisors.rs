//! `/api/hypervisors*` - node management (port of `src/routes/hypervisors.ts`).

use crate::config::cfg;
use crate::ctx::{Ctx, seg};
use crate::db::{Db, HypervisorPatch, is_unique_violation, udb};
use crate::error::{Handled, bad, done};
use crate::exec::{hv_host_of, hv_key_file, remote_host, run, s, ssh_dir, virsh_cmd};
use crate::hv;
use crate::hv_mgmt::{hv_active, purge_hv_control_masters, reload_hvs, row_to_hv, validate_hv_input};
use crate::probe::{keyscan, probe_hv};
use crate::types::Role;
use axum::http::Method;
use serde_json::{Value, json};
use std::io::Write;

pub async fn handle(c: &Ctx) -> Handled {
    handle_db(c, udb()).await
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// Adds `incus: bool` to each node entry (same order). Active nodes are
/// probed when the cached answer is missing/stale; inactive ones only report
/// a cached answer.
async fn with_incus(mut list: Vec<Value>, nodes: Vec<(crate::types::Hv, bool)>) -> Vec<Value> {
    let flags = crate::exec::pool_map(nodes, 4, |(h, active)| async move {
        if active { crate::incus::available(&h).await } else { crate::incus::cached(&h).unwrap_or(false) }
    })
    .await;
    for (v, f) in list.iter_mut().zip(flags) {
        v["incus"] = f.into();
    }
    list
}

/// `known_hosts` lines from `add` that are not already present verbatim.
pub fn missing_known_hosts(known: &str, add: &[String]) -> Vec<String> {
    add.iter().filter(|l| !known.lines().any(|k| k.trim() == l.trim())).cloned().collect()
}

pub async fn handle_db(c: &Ctx, d: Option<&Db>) -> Handled {
    let p = c.path.as_str();
    let m = c.method.clone();

    if p == "/api/hypervisors" && m == Method::GET {
        // Full DB truth (active AND inactive); URI/SSH: admin only.
        let admin = c.role == Role::Admin;
        if let Some(rows) = d.and_then(|d| d.list_hypervisors().ok()).filter(|r| !r.is_empty()) {
            let list: Vec<Value> = rows
                .iter()
                .map(|r| {
                    let host = hv_host_of(&r.ssh, &r.uri);
                    let mut v = json!({
                        "id": r.id, "name": r.name,
                        "host": if admin && !host.is_empty() { json!(host) } else { Value::Null },
                        "remote": !r.uri.is_empty(), "pool": r.pool, "active": r.active,
                    });
                    if admin {
                        v["uri"] = json!(r.uri);
                        v["ssh"] = json!(r.ssh);
                    }
                    v
                })
                .collect();
            let nodes: Vec<(crate::types::Hv, bool)> = rows.iter().map(|r| (row_to_hv(r), r.active != 0)).collect();
            return done(&json!({ "ok": true, "hypervisors": with_incus(list, nodes).await }));
        }
        let list: Vec<Value> = hv::hvs()
            .iter()
            .map(|h| {
                let mut v = json!({
                    "id": h.id, "name": h.name,
                    "host": if admin { json!(remote_host(h)) } else { Value::Null },
                    "remote": h.remote, "pool": h.pool, "active": hv_active(h),
                });
                if admin && let Some(r) = d.and_then(|d| d.get_hypervisor(&h.id).ok().flatten()) {
                    v["uri"] = json!(r.uri);
                    v["ssh"] = json!(r.ssh);
                }
                v
            })
            .collect();
        let nodes: Vec<(crate::types::Hv, bool)> = hv::hvs().into_iter().map(|h| (h, true)).collect();
        return done(&json!({ "ok": true, "hypervisors": with_incus(list, nodes).await }));
    }

    if p == "/api/hypervisors" && m == Method::POST {
        c.require_admin()?;
        let d = d.ok_or_else(|| bad("accounts disabled", 503))?;
        let b = c.json().await?;
        let v = validate_hv_input(&b).map_err(|e| bad(e, 400))?;
        if d.get_hypervisor_by_name(&v.name)?.is_some() {
            return Err(bad("node name already in use", 409));
        }
        let row = match d.create_hypervisor(&v.name, &v.uri, &v.ssh, &v.pool) {
            Ok(r) => r,
            Err(e) if is_unique_violation(&e) => return Err(bad("node name already in use", 409)),
            Err(e) => return Err(e.into()),
        };
        if !v.uri.is_empty() {
            let dir = ssh_dir();
            let kf = format!("{dir}/hv-{}", row.id);
            let made = std::fs::create_dir_all(&dir);
            let kg = run(&s(&["ssh-keygen", "-t", "ed25519", "-N", "", "-f", &kf, "-C", &format!("kisavm-{}", v.name)])).await;
            if made.is_err() || !kg.ok() {
                let _ = d.delete_hypervisor(&row.id);
                let why = made.err().map(|e| e.to_string()).unwrap_or(kg.err);
                return Err(bad(format!("key generation failed: {why}"), 500));
            }
        }
        reload_hvs();
        c.audit("hv-create", &v.name, &format!("{} (inactive, awaiting trust)", if v.uri.is_empty() { "local" } else { &v.uri }));
        return done(&json!({ "ok": true, "hypervisor": row }));
    }

    if p == "/api/hypervisors/reload" && m == Method::POST {
        c.require_admin()?;
        let list = reload_hvs();
        purge_hv_control_masters();
        c.audit("hv-reload", "hypervisors", &format!("{} node(s)", list.len()));
        let out: Vec<Value> = list.iter().map(|h| json!({ "id": h.id, "name": h.name, "active": hv_active(h) })).collect();
        return done(&json!({ "ok": true, "hypervisors": out }));
    }

    let node = seg("/api/hypervisors/:id", p)
        .map(|v| (v[0].clone(), ""))
        .or_else(|| seg("/api/hypervisors/:id/test", p).map(|v| (v[0].clone(), "/test")))
        .or_else(|| seg("/api/hypervisors/:id/trust", p).map(|v| (v[0].clone(), "/trust")))
        .filter(|(id, _)| id == "legacy" || (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))));
    let Some((id, sub)) = node else { return Ok(None) };
    if !matches!(m, Method::GET | Method::PUT | Method::DELETE | Method::POST) {
        return Ok(None);
    }
    c.require_admin()?;
    let d = d.ok_or_else(|| bad("accounts disabled", 503))?;
    let Some(row) = d.get_hypervisor(&id)? else { return Err(bad("node not found", 404)) };
    let node = row_to_hv(&row);

    if sub == "/test" && m == Method::POST {
        let t = probe_hv(&node.uri, &node.ssh, &hv_key_file(&node)).await;
        return done(&json!({ "ok": true, "test": t }));
    }

    if sub == "/trust" && m == Method::POST {
        let b = c.json().await?;
        let want = crate::ctx::jstr(&b, "fingerprint").trim().to_string();
        if !node.remote {
            d.set_hypervisor_active(&row.id, true)?;
            reload_hvs();
            c.audit("hv-trust", &row.name, "local (nothing to verify)");
            return done(&json!({ "ok": true }));
        }
        if !want.starts_with("SHA256:") {
            return Err(bad("SHA256 fingerprint required (see test)", 400));
        }
        // ONE scan; the lines written to known_hosts are exactly the
        // ones whose fingerprint was compared (the TS compared a first scan
        // and then wrote whatever a second, unverified scan returned).
        let host = hv_host_of(&node.ssh, &node.uri);
        let Some(key) = keyscan(&host).await else { return Err(bad("keyscan failed: host unreachable", 502)) };
        if key.fingerprint != want {
            return Err(bad(format!("fingerprint mismatch (expected {want}, got {}) - refused", key.fingerprint), 400));
        }
        let kh = cfg().ssh_known_hosts_file.clone();
        if !kh.is_empty() {
            let known = std::fs::read_to_string(&kh).unwrap_or_default();
            let add = missing_known_hosts(&known, &key.lines);
            if !add.is_empty() {
                let res = std::fs::create_dir_all(ssh_dir()).and_then(|_| {
                    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&kh)?;
                    let sep = if known.is_empty() || known.ends_with('\n') { "" } else { "\n" };
                    writeln!(f, "{sep}{}", add.join("\n"))
                });
                if let Err(e) = res {
                    return Err(bad(format!("cannot write known_hosts: {e}"), 500));
                }
            }
        }
        d.set_hypervisor_active(&row.id, true)?;
        reload_hvs();
        purge_hv_control_masters();
        c.audit("hv-trust", &row.name, &want);
        crate::audit::notify("hv.trusted", json!({ "hv": row.name, "fingerprint": want }));
        return done(&json!({ "ok": true }));
    }

    if !sub.is_empty() {
        return Err(bad("not found", 404));
    }

    if m == Method::GET {
        return done(&json!({ "ok": true, "hypervisor": row }));
    }

    if m == Method::PUT {
        let b = c.json().await?;
        let has = |k: &str| b.get(k).is_some();
        // State toggle only (UI toggle).
        if has("active") && !has("name") && !has("uri") && !has("ssh") && !has("pool") {
            let on = truthy(&b["active"]);
            d.set_hypervisor_active(&row.id, on)?;
            reload_hvs();
            purge_hv_control_masters();
            c.audit("hv-toggle", &row.name, if on { "enabled" } else { "disabled" });
            return done(&json!({ "ok": true, "hypervisor": d.get_hypervisor(&row.id)? }));
        }
        let field = |k: &str| has(k).then(|| crate::ctx::jstr(&b, k));
        let patch = HypervisorPatch { name: field("name"), uri: field("uri"), ssh: field("ssh"), pool: field("pool") };
        let merged = json!({
            "name": patch.name.clone().unwrap_or(row.name.clone()),
            "uri": patch.uri.clone().unwrap_or(row.uri.clone()),
            "ssh": patch.ssh.clone().unwrap_or(row.ssh.clone()),
            "pool": patch.pool.clone().unwrap_or(row.pool.clone()),
        });
        let v = validate_hv_input(&merged).map_err(|e| bad(e, 400))?;
        if v.name != row.name && d.get_hypervisor_by_name(&v.name)?.is_some() {
            return Err(bad("node name already in use", 409));
        }
        // Store the validated (trimmed) values.
        let clean = HypervisorPatch {
            name: patch.name.as_ref().map(|_| v.name.clone()),
            uri: patch.uri.as_ref().map(|_| v.uri.clone()),
            ssh: patch.ssh.as_ref().map(|_| v.ssh.clone()),
            pool: patch.pool.as_ref().map(|_| v.pool.clone()),
        };
        match d.update_hypervisor(&row.id, &clean) {
            Ok(_) => {}
            Err(e) if is_unique_violation(&e) => return Err(bad("node name already in use", 409)),
            Err(e) => return Err(bad(e.to_string(), 400)),
        }
        reload_hvs();
        purge_hv_control_masters();
        c.audit("hv-update", &row.name, &serde_json::to_string(&clean).unwrap_or_default());
        return done(&json!({ "ok": true, "hypervisor": d.get_hypervisor(&row.id)? }));
    }

    if m == Method::DELETE {
        // Refuse if domains exist on it (no silent cascade).
        let l = run(&virsh_cmd(&node, &["list", "--all", "--name"])).await;
        let domains: Vec<String> = if l.ok() { l.out.lines().map(str::trim).filter(|x| !x.is_empty()).map(String::from).collect() } else { vec![] };
        if !domains.is_empty() {
            let first: Vec<&str> = domains.iter().take(5).map(String::as_str).collect();
            return Err(bad(format!("{} domain(s) on this node ({}) - empty it first", domains.len(), first.join(", ")), 400));
        }
        let kf = hv_key_file(&node);
        if !kf.is_empty() && kf != cfg().ssh_key_file {
            let _ = std::fs::remove_file(&kf);
            let _ = std::fs::remove_file(format!("{kf}.pub"));
        }
        d.delete_hypervisor(&row.id)?;
        reload_hvs();
        purge_hv_control_masters();
        c.audit("hv-delete", &row.name, "node deleted");
        return done(&json!({ "ok": true }));
    }

    Err(bad("not found", 404))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::tests::body;
    use crate::routes::auth::tests::ctx_key;

    async fn run_c(c: &Ctx, d: &Db) -> (u16, Value) {
        match handle_db(c, Some(d)).await {
            Ok(Some(r)) => body(r).await,
            Ok(None) => (404, Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "ok": false, "error": e.msg })),
        }
    }

    #[test]
    fn known_hosts_dedupe_is_per_line() {
        let known = "other ssh-ed25519 AAAA\n";
        // Same key for another host name must still be added for this host.
        let add = vec!["fakehv ssh-ed25519 AAAA".to_string(), "other ssh-ed25519 AAAA".to_string()];
        assert_eq!(missing_known_hosts(known, &add), vec!["fakehv ssh-ed25519 AAAA".to_string()]);
    }

    #[test]
    fn js_truthiness() {
        assert!(truthy(&json!(true)) && truthy(&json!(1)) && truthy(&json!("x")) && truthy(&json!({})));
        assert!(!truthy(&json!(false)) && !truthy(&json!(0)) && !truthy(&json!("")) && !truthy(&Value::Null));
    }

    #[tokio::test]
    async fn list_hides_uris_from_non_admins() {
        let d = Db::open_in_memory().unwrap();
        d.create_hypervisor("hv2", "qemu+ssh://root@h/system", "root@h", "default").unwrap();
        let (_, a) = run_c(&ctx_key(Role::Admin, "GET", "/api/hypervisors", ""), &d).await;
        assert_eq!(a["hypervisors"][0]["uri"], "qemu+ssh://root@h/system");
        assert_eq!(a["hypervisors"][0]["host"], "h");
        assert_eq!(a["hypervisors"][0]["active"], 0);
        let (_, r) = run_c(&ctx_key(Role::Reader, "GET", "/api/hypervisors", ""), &d).await;
        assert!(r["hypervisors"][0].get("uri").is_none());
        assert!(r["hypervisors"][0]["host"].is_null());
    }

    #[tokio::test]
    async fn create_validates_and_requires_admin() {
        let d = Db::open_in_memory().unwrap();
        assert_eq!(run_c(&ctx_key(Role::Reader, "POST", "/api/hypervisors", r#"{"name":"x"}"#), &d).await.0, 403);
        assert_eq!(run_c(&ctx_key(Role::Admin, "POST", "/api/hypervisors", r#"{"name":"bad name!"}"#), &d).await.0, 400);
        let evil = json!({"name":"x","uri":"qemu+ssh://root@h/system?command=/tmp/pwn","ssh":"root@h"}).to_string();
        assert_eq!(run_c(&ctx_key(Role::Admin, "POST", "/api/hypervisors", &evil), &d).await.0, 400);
        let evil = json!({"name":"x","uri":"qemu+ssh://root@h/system","ssh":"-oProxyCommand=touch${IFS}/tmp/pwn@h"}).to_string();
        assert_eq!(run_c(&ctx_key(Role::Admin, "POST", "/api/hypervisors", &evil), &d).await.0, 400);
        assert!(d.list_hypervisors().unwrap().is_empty());
    }

    #[tokio::test]
    async fn node_routes() {
        let d = Db::open_in_memory().unwrap();
        let r = d.create_hypervisor("hv2", "", "", "default").unwrap();
        let path = format!("/api/hypervisors/{}", r.id);
        assert_eq!(run_c(&ctx_key(Role::Admin, "GET", "/api/hypervisors/nothex", ""), &d).await.0, 404);
        assert_eq!(run_c(&ctx_key(Role::Admin, "GET", "/api/hypervisors/abcdef", ""), &d).await.1["error"], "node not found");
        assert_eq!(run_c(&ctx_key(Role::Reader, "GET", &path, ""), &d).await.0, 403);
        assert_eq!(run_c(&ctx_key(Role::Admin, "GET", &path, ""), &d).await.1["hypervisor"]["name"], "hv2");
        // Rename + invalid pool.
        assert_eq!(run_c(&ctx_key(Role::Admin, "PUT", &path, r#"{"pool":"-x"}"#), &d).await.0, 400);
        let (st, j) = run_c(&ctx_key(Role::Admin, "PUT", &path, r#"{"name":" hv2b "}"#), &d).await;
        assert_eq!((st, j["hypervisor"]["name"].as_str()), (200, Some("hv2b")));
        // Local node: trust activates without fingerprint.
        assert_eq!(run_c(&ctx_key(Role::Admin, "POST", &format!("{path}/trust"), "{}"), &d).await.0, 200);
        assert_eq!(d.get_hypervisor(&r.id).unwrap().unwrap().active, 1);
        let (st, j) = run_c(&ctx_key(Role::Admin, "PUT", &path, r#"{"active":false}"#), &d).await;
        assert_eq!((st, j["hypervisor"]["active"].as_i64()), (200, Some(0)));
    }
}
