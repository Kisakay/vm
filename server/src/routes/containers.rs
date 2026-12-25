//! `/api/containers*` - LXC system containers through Incus
//!.
//!
//! Identity, ownership, quotas and metadata reuse the VM tables, keyed by
//! the Incus instance name (`ct-<12 hex>`): `vm_names` (display names share
//! the VM namespace), `vm_owners`, `vm_quota` (max snapshots for "user"
//! sessions), `vm_meta` (description, expiry).

use crate::audit::notify;
use crate::ctx::{Ctx, jstr, pct_decode};
use crate::db::{VmMetaPatch, udb, vm_disp, vm_id_of};
use crate::error::{ApiError, Handled, bad, done};
use crate::incus::{
    self, CtInfo, LAUNCH_TIMEOUT, LaunchSpec, UNAVAILABLE, action_args, catalog_image, catalog_json, ct_json, ct_user_data, incus_size, is_ct_id,
    launch_args, new_ct_id, parse_snapshots, valid_ct_name, valid_snapshot_name,
};
use crate::parse::{check_vm_description, parse_expiry_date, parse_ssh_pubkey, today_str_now};
use crate::routes::vms::enc_component;
use crate::tickets::{self, VmTicket};
use crate::types::{Hv, Role};
use crate::vms::{apply_owner, check_cpu, check_meta, check_owner, jstr_or, parse_disk_to_g, parse_mem_to_mib, size_bytes};
use axum::http::Method;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub async fn handle(c: &Ctx) -> Handled {
    let p = c.path.as_str();
    if p != "/api/containers" && !p.starts_with("/api/containers/") {
        return Ok(None);
    }
    if !incus::available(&c.hv).await {
        return Err(bad(UNAVAILABLE, 503));
    }
    let m = c.method.clone();
    if p == "/api/containers" && m == Method::GET {
        let list = containers_for(&c.hv, c.role, c.user_id()).await?;
        return done(&json!({ "ok": true, "containers": list }));
    }
    if p == "/api/containers" && m == Method::POST {
        c.require_admin()?;
        return create(c).await;
    }
    if p == "/api/containers/images" && m == Method::GET {
        c.require_admin()?;
        return done(&json!({ "ok": true, "images": catalog_json() }));
    }
    let Some(tail) = p.strip_prefix("/api/containers/") else { return Ok(None) };
    let (seg0, rest) = match tail.find('/') {
        Some(i) => (&tail[..i], &tail[i..]),
        None => (tail, ""),
    };
    if seg0.is_empty() {
        return Ok(None);
    }
    per_container(c, seg0, rest).await
}

// ---------------------------------------------------------------- inventory

/// Contract JSON of `rows`, filtered for `role` (users: owned only, no
/// `owner` field; admins: `owner` email or null).
pub fn payload_rows(rows: Vec<CtInfo>, role: Role, owned: Option<&HashSet<String>>) -> Vec<Value> {
    let db = udb();
    let mut emails: HashMap<String, Option<String>> = HashMap::new();
    rows.into_iter()
        .filter(|r| role != Role::User || owned.is_some_and(|o| o.contains(&r.id)))
        .map(|r| {
            let meta = db.and_then(|d| d.get_vm_meta(&r.id).ok()).unwrap_or_default();
            let owner = (role == Role::Admin).then(|| {
                let d = db?;
                let oid = d.vm_owner(&r.id).ok().flatten()?;
                emails.entry(oid.clone()).or_insert_with(|| d.get_user_by_id(&oid).ok().flatten().map(|u| u.email)).clone()
            });
            ct_json(&r, &vm_disp(&r.id), owner, &meta.description, meta.expires_at.as_deref())
        })
        .collect()
}

/// Containers of `hv` as seen by `role` (HTTP list + live channel).
pub async fn containers_for(hv: &Hv, role: Role, user_id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    let owned = if role == Role::User {
        let (Some(uid), Some(d)) = (user_id, udb()) else { return Err(bad("user session required", 403)) };
        Some(d.owned_vms(uid)?.into_iter().collect::<HashSet<String>>())
    } else {
        None
    };
    let rows = incus::list(hv).await.map_err(|e| bad(e, 500))?;
    Ok(payload_rows(rows, role, owned.as_ref()))
}

/// `containers` array of `GET /api/vms` and `/ws/live`: empty when the node
/// has no Incus or listing fails (the VM inventory must not break).
pub async fn live_containers(hv: &Hv, role: Role, user_id: Option<&str>) -> Vec<Value> {
    if !incus::available(hv).await {
        return Vec::new();
    }
    containers_for(hv, role, user_id).await.unwrap_or_default()
}

fn incus_err(r: &crate::exec::Out, what: &str) -> ApiError {
    bad(if r.err.is_empty() { format!("{what} failed") } else { r.err.clone() }, 500)
}

/// `sshKeys` of a creation body: 0-10 valid OpenSSH public keys (first line).
pub fn check_ssh_keys(b: &Value) -> Result<Vec<String>, ApiError> {
    let raw = match b.get("sshKeys") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(a)) => a.clone(),
        Some(_) => return Err(bad("sshKeys must be an array of strings", 400)),
    };
    if raw.len() > 10 {
        return Err(bad("at most 10 SSH keys", 400));
    }
    let mut out = Vec::new();
    for k in raw {
        let Value::String(k) = k else { return Err(bad("sshKeys must be an array of strings", 400)) };
        parse_ssh_pubkey(&k).map_err(|e| bad(format!("invalid SSH key: {e}"), 400))?;
        out.push(k.trim().lines().next().unwrap_or("").trim().to_string());
    }
    Ok(out)
}

/// Parse `{name, image, cpu, memory, disk}` into a launch spec (id included).
pub fn check_create(b: &Value) -> Result<(String, LaunchSpec, Vec<String>), ApiError> {
    let display = jstr(b, "name").trim().to_string();
    if !valid_ct_name(&display) {
        return Err(bad("invalid name (a-z, 0-9, _ - ., max 63)", 400));
    }
    let image_id = jstr(b, "image").trim().to_string();
    let image = catalog_image(&image_id).ok_or_else(|| {
        let ids: Vec<&str> = incus::CATALOG.iter().map(|i| i.id).collect();
        bad(format!("unknown image (choices: {})", ids.join(", ")), 400)
    })?;
    let cpu = check_cpu(b)?;
    let mem_mib = parse_mem_to_mib(&jstr_or(b, "memory", "1G")).map_err(|e| bad(e, 400))?;
    let disk = parse_disk_to_g(&jstr_or(b, "disk", "10G")).map_err(|e| bad(e, 400))?;
    let keys = check_ssh_keys(b)?;
    let spec = LaunchSpec { id: new_ct_id(), image, cpu, mem_mib, disk_bytes: size_bytes(&disk), user_data: None };
    Ok((display, spec, keys))
}

async fn create(c: &Ctx) -> Handled {
    let b = c.json().await?;
    let (display, mut spec, keys) = check_create(&b)?;
    let (description, expires_at) = check_meta(&b)?;
    let own = check_owner(&b)?;
    let mut warnings: Vec<String> = Vec::new();
    if !keys.is_empty() {
        if spec.image.cloud {
            spec.user_data = Some(ct_user_data(&keys, spec.image.ssh_pkg).map_err(|e| bad(format!("invalid user-data: {e}"), 400))?);
        } else {
            warnings.push(format!("SSH keys not applied: image '{}' has no cloud-init variant", spec.image.id));
        }
    }
    let db = udb();
    if let Some(d) = db {
        if d.resolve_vm_id(&display)?.is_some() {
            return Err(bad(format!("name '{display}' already in use"), 409));
        }
        if d.get_pending_by_display(&display)?.is_some() {
            return Err(bad(format!("name '{display}' already reserved (pending setup)"), 409));
        }
        // Reserve the identity before launching (two concurrent creations
        // with the same display cannot both pass).
        if d.set_vm_name(&spec.id, &display).is_err() {
            return Err(bad(format!("name '{display}' already in use"), 409));
        }
    }
    let hv = &c.hv;
    let id = spec.id.clone();
    if let Some(free) = incus::pool_free(hv).await
        && spec.disk_bytes > free
    {
        if let Some(d) = db {
            let _ = d.delete_vm_name(&id);
        }
        return Err(bad(format!("not enough space in the storage pool: {} GiB free, {} requested", free >> 30, spec.disk_bytes.div_ceil(1 << 30)), 409));
    }
    let args = launch_args(&spec);
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let r = incus::incus_t(hv, &argv, LAUNCH_TIMEOUT).await;
    if !r.ok() {
        // A half-created instance (image fetched, start failed) must not
        // linger, nor one a timed-out launch creates later: the name stays
        // reserved until the instance is gone with no operation left on it.
        if incus::reap_failed_launch(hv, &id, 1).await {
            if let Some(d) = db {
                let _ = d.delete_vm_name(&id);
            }
        } else {
            let (hv, id) = (hv.clone(), id.clone());
            tokio::spawn(async move {
                let clean = incus::reap_failed_launch(&hv, &id, 120).await;
                if clean && let Some(d) = udb() {
                    let _ = d.delete_vm_name(&id);
                }
                crate::audit::audit("ct-create", &id, &if clean { "late instance of a failed launch removed".to_string() } else { "failed launch: instance still present after 30 min, delete it by hand".to_string() }, None);
            });
        }
        c.audit("ct-create", &format!("{}{display}", c.t), &format!("FAILED: {}", r.msg()));
        return Err(incus_err(&r, "incus launch"));
    }
    if let Some(d) = db {
        let _ = d.set_vm_meta(&id, &VmMetaPatch { pool: None, description: Some(description), expires_at: Some(expires_at), ..Default::default() });
    }
    apply_owner(&id, &own, "created", Some(&c.ip));
    let specs = format!("{}c/{}M/{} image={}{}", spec.cpu, spec.mem_mib, incus_size(spec.disk_bytes), spec.image.id, if spec.user_data.is_some() { " +ssh-keys" } else { "" });
    c.audit("ct-create", &format!("{}{display}", c.t), &format!("{id} {specs}"));
    notify("ct.created", json!({ "hv": hv.name, "container": display, "id": id, "image": spec.image.id, "cpu": spec.cpu, "memory": spec.mem_mib }));
    let row = incus::get(hv, &id).await.ok().flatten().unwrap_or_else(|| CtInfo { id: id.clone(), status: "Running".into(), ..Default::default() });
    let ct = payload_rows(vec![row], c.role, None).into_iter().next().unwrap_or(Value::Null);
    done(&json!({ "ok": true, "container": ct, "warnings": warnings }))
}

// ---------------------------------------------------------------- per container

/// Display name or Incus name → Incus name (None = not a container id).
pub fn resolve(input: &str) -> Option<String> {
    let id = vm_id_of(input);
    is_ct_id(&id).then_some(id)
}

async fn per_container(c: &Ctx, seg0: &str, rest: &str) -> Handled {
    let input = pct_decode(seg0).filter(|s| valid_ct_name(s)).ok_or_else(|| bad("invalid container name", 400))?;
    let id = resolve(&input).ok_or_else(|| bad("container not found", 404))?;
    if c.role == Role::User {
        let (Some(uid), Some(d)) = (c.user_id(), udb()) else { return Err(bad("user session required", 403)) };
        if d.vm_owner(&id)?.as_deref() != Some(uid) {
            return Err(bad("container not assigned to this account", 403));
        }
    }
    let hv = &c.hv;
    let dname = vm_disp(&id);
    let t = format!("{}{dname}", c.t);
    let m = c.method.clone();
    match (rest, &m) {
        ("", &Method::GET) => {
            let row = incus::get(hv, &id).await.map_err(|e| bad(e, 500))?.ok_or_else(|| bad("container not found", 404))?;
            let config = Value::Object(row.config.clone());
            let ct = payload_rows(vec![row], c.role, None).into_iter().next().unwrap_or(Value::Null);
            done(&json!({ "ok": true, "container": ct, "config": config }))
        }
        ("/action", &Method::POST) => {
            let b = c.json().await?;
            let action = jstr(&b, "action");
            let args = action_args(&action, &id).ok_or_else(|| bad("unknown action (start, stop, restart, freeze, unfreeze, kill)", 400))?;
            let r = incus::incus(hv, &args).await;
            if !r.ok() {
                c.audit(&format!("ct-{action}"), &t, &format!("failed: {}", r.msg()));
                return Err(incus_err(&r, &action));
            }
            c.audit(&format!("ct-{action}"), &t, &id);
            notify("ct.action", json!({ "hv": hv.name, "container": dname, "id": id, "action": action }));
            done(&json!({ "ok": true }))
        }
        ("/limits", &Method::PUT) => {
            c.require_admin()?;
            limits(c, &id, &t).await
        }
        ("/owner", &Method::PUT) => {
            c.require_admin()?;
            let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
            let b = c.json().await?;
            if jstr(&b, "owner").trim().is_empty() {
                d.release_vm(&id)?;
                c.audit("ct-owner", &t, "unassigned");
                return done(&json!({ "ok": true, "owner": Value::Null }));
            }
            let own = check_owner(&b)?;
            let Some((_, email)) = own.user.clone() else { return Err(bad("recipient account not found", 400)) };
            apply_owner(&id, &own, "reassigned", Some(&c.ip));
            c.audit("ct-owner", &t, &email);
            done(&json!({ "ok": true, "owner": email }))
        }
        ("/meta", &Method::PUT) => {
            c.require_admin()?;
            let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
            let b = c.json().await?;
            let mut patch = VmMetaPatch::default();
            if b.get("description").is_some() {
                patch.description = Some(check_vm_description(&jstr(&b, "description"))?);
            }
            if b.get("expiresAt").is_some() {
                patch.expires_at = Some(parse_expiry_date(&jstr(&b, "expiresAt"), &today_str_now())?);
            }
            d.set_vm_meta(&id, &patch)?;
            let meta = d.get_vm_meta(&id)?;
            c.audit("ct-meta", &t, &format!("description={:?} expires={}", meta.description, meta.expires_at.as_deref().unwrap_or("-")));
            done(&json!({ "ok": true, "description": meta.description, "expiresAt": meta.expires_at }))
        }
        ("/snapshots", &Method::GET) => done(&json!({ "ok": true, "snapshots": snapshots(hv, &id).await? })),
        ("/snapshots", &Method::POST) => {
            let b = c.json().await?;
            let snap = jstr(&b, "name").trim().to_string();
            if !valid_snapshot_name(&snap) {
                return Err(bad("invalid snapshot name (a-z, 0-9, _ - ., max 63)", 400));
            }
            if c.role == Role::User {
                let q = udb().ok_or_else(|| bad("accounts disabled", 503))?.vm_quota(&id)?;
                let n = snapshots(hv, &id).await?.len() as i64;
                if n >= q {
                    return Err(bad(format!("snapshot quota reached ({n}/{q}) - ask an admin"), 403));
                }
            }
            let r = incus::incus(hv, &["snapshot", "create", &id, &snap]).await;
            if !r.ok() {
                return Err(incus_err(&r, "snapshot create"));
            }
            c.audit("ct-snapshot", &t, &snap);
            notify("ct.snapshot", json!({ "hv": hv.name, "container": dname, "id": id, "snapshot": snap, "op": "create" }));
            done(&json!({ "ok": true }))
        }
        _ if rest.starts_with("/snapshots/") => {
            let parts: Vec<&str> = rest["/snapshots/".len()..].split('/').collect();
            let snap = pct_decode(parts[0]).filter(|s| valid_snapshot_name(s)).ok_or_else(|| bad("invalid snapshot name", 400))?;
            let (args, op): (Vec<&str>, &str) = match (parts.get(1).copied(), parts.len(), &m) {
                // --diskonly: the disk, never the snapshot's config. A full restore
                // put back the limits (CPU/RAM/disk size) of the snapshot's day,
                // undoing an admin's upgrade or downgrade from the tenant's own panel.
                (Some("restore"), 2, &Method::POST) => (vec!["snapshot", "restore", &id, &snap, "--diskonly"], "restore"),
                (None, 1, &Method::DELETE) => (vec!["snapshot", "delete", &id, &snap], "delete"),
                _ => return Ok(None),
            };
            let r = incus::incus(hv, &args).await;
            if !r.ok() {
                return Err(incus_err(&r, &format!("snapshot {op}")));
            }
            c.audit(&format!("ct-snapshot-{op}"), &t, &snap);
            notify("ct.snapshot", json!({ "hv": hv.name, "container": dname, "id": id, "snapshot": snap, "op": op }));
            done(&json!({ "ok": true }))
        }
        ("/shell-ticket", &Method::POST) => {
            let ticket = tickets::SHELL.issue(VmTicket { name: id.clone(), hv: hv.name.clone(), grant: tickets::Grant::of(c.role, c.user_id(), &id) }, 60_000);
            c.audit("ct-shell", &t, "shell ticket");
            done(&json!({ "ok": true, "ticket": ticket, "path": format!("/ws/ct-shell?name={}&ticket={ticket}", enc_component(&id)) }))
        }
        ("", &Method::DELETE) => {
            c.require_admin()?;
            let r = incus::incus(hv, &["delete", "--force", &id]).await;
            if !r.ok() && !r.msg().to_lowercase().contains("not found") {
                return Err(incus_err(&r, "incus delete"));
            }
            if let Some(d) = udb() {
                let _ = d.unassign_vm(&id);
                let _ = d.delete_vm_name(&id);
            }
            c.audit("ct-delete", &t, &id);
            notify("ct.deleted", json!({ "hv": hv.name, "container": dname, "id": id }));
            done(&json!({ "ok": true }))
        }
        _ => Ok(None),
    }
}

async fn snapshots(hv: &Hv, id: &str) -> Result<Vec<Value>, ApiError> {
    let r = incus::incus(hv, &["snapshot", "list", id, "--format", "json"]).await;
    if !r.ok() {
        return Err(incus_err(&r, "snapshot list"));
    }
    parse_snapshots(&r.out).map_err(|e| bad(e, 500))
}

/// Validated `{cpu?, memory?, disk?}` of `PUT /limits`.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct LimitsReq {
    pub cpu: Option<i64>,
    pub mem_mib: Option<i64>,
    pub disk_bytes: Option<u64>,
}

pub fn check_limits(b: &Value) -> Result<LimitsReq, ApiError> {
    let present = |k: &str| b.get(k).is_some_and(|v| !v.is_null());
    let mut l = LimitsReq::default();
    if present("cpu") {
        l.cpu = Some(check_cpu(b)?);
    }
    if present("memory") {
        l.mem_mib = Some(parse_mem_to_mib(&jstr(b, "memory")).map_err(|e| bad(e, 400))?);
    }
    if present("disk") {
        l.disk_bytes = Some(size_bytes(&parse_disk_to_g(&jstr(b, "disk")).map_err(|e| bad(e, 400))?));
    }
    if l == LimitsReq::default() {
        return Err(bad("nothing to change (cpu, memory, disk)", 400));
    }
    Ok(l)
}

/// `incus config set <id> limits.cpu=N limits.memory=NMiB` (live, no restart).
pub fn limits_args(id: &str, l: &LimitsReq) -> Option<Vec<String>> {
    let mut a = vec!["config".to_string(), "set".into(), id.to_string()];
    if let Some(n) = l.cpu {
        a.push(format!("limits.cpu={n}"));
    }
    if let Some(m) = l.mem_mib {
        a.push(format!("limits.memory={m}MiB"));
    }
    (a.len() > 3).then_some(a)
}

async fn limits(c: &Ctx, id: &str, t: &str) -> Handled {
    let b = c.json().await?;
    let l = check_limits(&b)?;
    let hv = &c.hv;
    let cur = incus::get(hv, id).await.map_err(|e| bad(e, 500))?.ok_or_else(|| bad("container not found", 404))?;
    if let Some(nb) = l.disk_bytes {
        let cur_bytes = (cur.disk_gib as u64) * 1024 * 1024 * 1024;
        if cur.disk_gib > 0 && nb <= cur_bytes {
            return Err(bad(format!("new disk size must exceed the current one ({} GiB) - shrinking is unsupported", cur.disk_gib), 400));
        }
        if let Some(free) = incus::pool_free(hv).await
            && nb.saturating_sub(cur_bytes) > free
        {
            return Err(bad(format!("not enough space in the storage pool: {} GiB free", free >> 30), 409));
        }
    }
    let mut applied: Vec<String> = Vec::new();
    if let Some(a) = limits_args(id, &l) {
        let argv: Vec<&str> = a.iter().map(String::as_str).collect();
        let r = incus::incus(hv, &argv).await;
        if !r.ok() {
            return Err(incus_err(&r, "incus config set"));
        }
        applied.extend(a[3..].iter().cloned());
    }
    if let Some(nb) = l.disk_bytes {
        let size = format!("size={}", incus_size(nb));
        // `set` when root is a local device (always for containers created
        // here: `launch -d root,…`), `override` when it is inherited from a profile.
        let mut r = incus::incus(hv, &["config", "device", "set", id, "root", &size]).await;
        if !r.ok() {
            r = incus::incus(hv, &["config", "device", "override", id, "root", &size]).await;
        }
        if !r.ok() {
            if !applied.is_empty() {
                c.audit("ct-limits", t, &format!("{} (disk failed: {})", applied.join(" "), r.msg()));
            }
            return Err(incus_err(&r, "root resize"));
        }
        applied.push(format!("root.{size}"));
    }
    c.audit("ct-limits", t, &applied.join(" "));
    notify("ct.limits", json!({ "hv": hv.name, "container": vm_disp(id), "id": id, "applied": applied }));
    let row = incus::get(hv, id).await.ok().flatten().unwrap_or(cur);
    let ct = payload_rows(vec![row], c.role, None).into_iter().next().unwrap_or(Value::Null);
    done(&json!({ "ok": true, "container": ct }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str) -> CtInfo {
        CtInfo { id: id.into(), status: "Running".into(), ..Default::default() }
    }

    #[test]
    fn users_see_only_owned() {
        let rows = vec![row("ct-aaaaaaaaaaaa"), row("ct-bbbbbbbbbbbb")];
        let owned: HashSet<String> = ["ct-bbbbbbbbbbbb".to_string()].into();
        let v = payload_rows(rows.clone(), Role::User, Some(&owned));
        assert_eq!(v.len(), 1);
        assert_eq!(v[0]["id"], "ct-bbbbbbbbbbbb");
        assert!(v[0].get("owner").is_none(), "users never see the owner field");
        assert!(payload_rows(rows.clone(), Role::User, None).is_empty(), "no ownership set → nothing");
        let a = payload_rows(rows.clone(), Role::Admin, None);
        assert_eq!(a.len(), 2);
        assert!(a.iter().all(|x| x.get("owner").is_some()));
        let r = payload_rows(rows, Role::Reader, None);
        assert_eq!(r.len(), 2);
        assert!(r.iter().all(|x| x.get("owner").is_none()));
    }

    #[test]
    fn create_validation() {
        let ok = check_create(&json!({"name":"web-ct","image":"debian/13","cpu":2,"memory":"2G","disk":"10G"})).unwrap();
        assert_eq!(ok.0, "web-ct");
        assert!(is_ct_id(&ok.1.id));
        assert_eq!((ok.1.cpu, ok.1.mem_mib, ok.1.disk_bytes), (2, 2048, 10 * 1024 * 1024 * 1024));
        for bad_body in [
            json!({"name":"a b","image":"debian/13"}),
            json!({"name":"a".repeat(64),"image":"debian/13"}),
            json!({"name":"x","image":"debian/14"}),
            json!({"name":"x","image":"debian/13/cloud"}),
            json!({"name":"x","image":"debian/13","cpu":0}),
            json!({"name":"x","image":"debian/13","cpu":65}),
            json!({"name":"x","image":"debian/13","memory":"0"}),
            json!({"name":"x","image":"debian/13","disk":"10T"}),
            json!({"name":"x","image":"debian/13","sshKeys":"ssh-ed25519 AAAA"}),
            json!({"name":"x","image":"debian/13","sshKeys":["not a key"]}),
        ] {
            assert!(check_create(&bad_body).is_err(), "{bad_body}");
        }
    }

    #[test]
    fn limits_validation_and_argv() {
        assert!(check_limits(&json!({})).is_err());
        assert!(check_limits(&json!({"cpu":null})).is_err());
        assert!(check_limits(&json!({"cpu":100})).is_err());
        let l = check_limits(&json!({"cpu":4,"memory":"512M"})).unwrap();
        assert_eq!(limits_args("ct-aaaaaaaaaaaa", &l).unwrap(), vec!["config", "set", "ct-aaaaaaaaaaaa", "limits.cpu=4", "limits.memory=512MiB"]);
        let d = check_limits(&json!({"disk":"20G"})).unwrap();
        assert_eq!(d.disk_bytes, Some(20 * 1024 * 1024 * 1024));
        assert_eq!(limits_args("ct-aaaaaaaaaaaa", &d), None, "disk alone → no config set");
    }
}
