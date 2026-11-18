//! `/api/edges*` and `/api/public-ips*` (admin) + the per-VM view
//! `/api/vms/:name/public-ip` - see `crate::pubip` and docs/public-ips.md.
//!
//! Global routes (no `?hv=`): an edge names the node it serves, and an
//! assignment is executed against that node.

use crate::ctx::{Ctx, jbool, jstr, seg};
use crate::db::{Db, EdgeDef, EdgeRow, PendingVm, PublicIpRow, is_unique_violation, udb, vm_disp, vm_id_of};
use crate::error::{ApiError, Handled, bad, done};
use crate::exec::{run, s, ssh_dir};
use crate::hv_mgmt::is_safe_host;
use crate::pubip::{self, AssignOpts, EdgeCmd, MAX_MAPPINGS, clean_text, edge_exec, edge_key_file, edge_public_key, is_public_v4, parse_ipv4, sync_edge, validate_edge};
use axum::http::{Method, header};
use axum::response::IntoResponse;
use serde_json::{Value, json};

/// The edge helper shipped with this version (served to the admin, who
/// copies it to the relay and checks its sha256).
pub const HELPER_SCRIPT: &str = include_str!("../../../edge/kisavm-edge");

pub fn helper_sha256() -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(HELPER_SCRIPT.as_bytes()))
}

pub async fn handle(c: &Ctx) -> Handled {
    let p = c.path.as_str();
    let mine = |x: &str| p == x || p.starts_with(&format!("{x}/"));
    if !mine("/api/edges") && !mine("/api/public-ips") {
        return Ok(None);
    }
    c.require_admin()?;
    let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
    handle_db(c, d).await
}

fn edge_host(e: &EdgeRow) -> String {
    e.ssh.rsplit_once('@').map(|(_, h)| h.to_string()).unwrap_or_default()
}

fn edge_json(d: &Db, e: &EdgeRow) -> Value {
    let ips = d.public_ips_of_edge(&e.id).unwrap_or_default();
    let mut v = serde_json::to_value(e).unwrap_or(Value::Null);
    v["host"] = json!(edge_host(e));
    v["publicKey"] = json!(edge_public_key(&e.id));
    v["ips"] = json!(ips.len());
    v["assigned"] = json!(ips.iter().filter(|i| i.vm.is_some()).count());
    v
}

pub fn ip_json(d: &Db, ip: &PublicIpRow) -> Value {
    let mut v = serde_json::to_value(ip).unwrap_or(Value::Null);
    v["vmName"] = json!(ip.vm.as_deref().map(vm_disp));
    // Kept for a VM being reinstalled (its domain is gone until the setup).
    if let Some(vm) = ip.vm.as_deref()
        && let Some(p) = d.list_pending().unwrap_or_default().into_iter().find(|p| p.reinstall_net.as_ref().is_some_and(|r| r.prev_vm == vm))
    {
        v["vmName"] = json!(p.display);
        v["reinstallPending"] = json!(p.id);
    }
    v["edgeName"] = json!(d.get_edge(&ip.edge_id).ok().flatten().map(|e| e.name));
    v
}

/// Edge row from a definition (to probe the node network before creating it).
fn draft_row(def: &EdgeDef) -> EdgeRow {
    EdgeRow {
        id: String::new(),
        name: def.name.clone(),
        ssh: def.ssh.clone(),
        out_iface: def.out_iface.clone(),
        wg_iface: def.wg_iface.clone(),
        node: def.node.clone(),
        subnet: def.subnet.clone(),
        network: def.network.clone(),
        active: 0,
        sync_ok: None,
        sync_at: 0,
        sync_error: String::new(),
        created_at: 0,
        updated_at: 0,
    }
}

/// One edge per node network: the node routes the subnet into ONE tunnel.
fn check_network_free(d: &Db, def: &EdgeDef, me: Option<&str>) -> Result<(), ApiError> {
    if let Some(o) = d.list_edges()?.iter().find(|x| Some(x.id.as_str()) != me && x.node == def.node && (x.network == def.network || x.subnet == def.subnet)) {
        return Err(bad(format!("edge {} already uses network {} / {} on node {}", o.name, o.network, o.subnet, o.node), 409));
    }
    Ok(())
}

/// The node must be a live node and bridge the subnet with the network.
async fn check_node_side(def: &EdgeDef) -> Result<(), ApiError> {
    let hv = crate::hv::hvs().into_iter().find(|h| h.name == def.node).ok_or_else(|| bad(format!("unknown or inactive node '{}'", def.node), 400))?;
    pubip::node_network(&hv, &draft_row(def)).await.map_err(|e| bad(e, 400))?;
    Ok(())
}

fn ip_of_path(raw: &str) -> Result<String, ApiError> {
    parse_ipv4(raw).map(|a| a.to_string()).ok_or_else(|| bad("invalid IPv4 address", 400))
}

fn edge_or_404(d: &Db, id: &str) -> Result<EdgeRow, ApiError> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad("edge not found", 404));
    }
    d.get_edge(id)?.ok_or_else(|| bad("edge not found", 404))
}

pub async fn handle_db(c: &Ctx, d: &Db) -> Handled {
    let p = c.path.as_str();
    let m = c.method.clone();

    // ------------------------------------------------------------ edges
    if p == "/api/edges" && m == Method::GET {
        let list: Vec<Value> = d.list_edges()?.iter().map(|e| edge_json(d, e)).collect();
        return done(&json!({ "ok": true, "edges": list, "helper": pubip::EDGE_HELPER, "helperSha256": helper_sha256() }));
    }
    if p == "/api/edges/helper" && m == Method::GET {
        let r = ([(header::CONTENT_TYPE, "text/x-shellscript; charset=utf-8"), (header::CONTENT_DISPOSITION, "attachment; filename=\"kisavm-edge\"")], HELPER_SCRIPT).into_response();
        return Ok(Some(r));
    }
    if p == "/api/edges" && m == Method::POST {
        let b = c.json().await?;
        let def = validate_edge(&b).map_err(|e| bad(e, 400))?;
        if d.get_edge_by_name(&def.name)?.is_some() {
            return Err(bad("edge name already in use", 409));
        }
        check_network_free(d, &def, None)?;
        check_node_side(&def).await?;
        let row = match d.create_edge(&def) {
            Ok(r) => r,
            Err(e) if is_unique_violation(&e) => return Err(bad("edge name already in use", 409)),
            Err(e) => return Err(e.into()),
        };
        let kf = edge_key_file(&row.id);
        let made = std::fs::create_dir_all(ssh_dir());
        let kg = run(&s(&["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", &kf, "-C", &format!("kisavm-edge-{}", def.name)])).await;
        if made.is_err() || !kg.ok() {
            let _ = d.delete_edge(&row.id);
            let why = made.err().map(|e| e.to_string()).unwrap_or(kg.err);
            return Err(bad(format!("key generation failed: {why}"), 500));
        }
        c.audit("edge-create", &def.name, &format!("{} → node {} {} ({}) - inactive, awaiting trust", def.ssh, def.node, def.network, def.subnet));
        return done(&json!({ "ok": true, "edge": edge_json(d, &row) }));
    }

    if let Some(v) = seg("/api/edges/:id", p) {
        let e = edge_or_404(d, &v[0])?;
        return edge_routes(c, d, e, "", &m).await;
    }
    if let Some(v) = seg("/api/edges/:id/:action", p) {
        let e = edge_or_404(d, &v[0])?;
        return edge_routes(c, d, e, &v[1], &m).await;
    }

    // ------------------------------------------------------------ public IPs
    if p == "/api/public-ips" && m == Method::GET {
        let list: Vec<Value> = d.list_public_ips()?.iter().map(|i| ip_json(d, i)).collect();
        return done(&json!({ "ok": true, "publicIps": list }));
    }
    if p == "/api/public-ips" && m == Method::POST {
        let b = c.json().await?;
        let raw = jstr(&b, "address");
        let addr = parse_ipv4(raw.trim()).ok_or_else(|| bad("invalid IPv4 address (e.g. 51.75.12.34)", 400))?;
        if !is_public_v4(addr) {
            return Err(bad(format!("{addr} is not a public address (private, reserved or multicast)"), 400));
        }
        let e = edge_or_404(d, jstr(&b, "edgeId").trim())?;
        let label = clean_text(&jstr(&b, "label"), 64, false).map_err(|x| bad(format!("label: {x}"), 400))?;
        let notes = clean_text(&jstr(&b, "notes"), 500, true).map_err(|x| bad(format!("notes: {x}"), 400))?;
        if d.public_ips_of_edge(&e.id)?.len() >= MAX_MAPPINGS {
            return Err(bad(format!("an edge carries at most {MAX_MAPPINGS} public IPs"), 409));
        }
        let row = match d.create_public_ip(&addr.to_string(), &e.id, &label, &notes) {
            Ok(r) => r,
            Err(x) if is_unique_violation(&x) => return Err(bad(format!("{addr} is already registered"), 409)),
            Err(x) => return Err(x.into()),
        };
        c.audit("pubip-add", &addr.to_string(), &format!("edge {}{}", e.name, if label.is_empty() { String::new() } else { format!(" ({label})") }));
        return done(&json!({ "ok": true, "publicIp": ip_json(d, &row) }));
    }
    if let Some(v) = seg("/api/public-ips/:addr", p) {
        let addr = ip_of_path(&v[0])?;
        let ip = d.get_public_ip(&addr)?.ok_or_else(|| bad("public IP not found", 404))?;
        return match m {
            Method::GET => done(&json!({ "ok": true, "publicIp": ip_json(d, &ip) })),
            Method::PUT => {
                let b = c.json().await?;
                let label = if b.get("label").is_some() { clean_text(&jstr(&b, "label"), 64, false).map_err(|x| bad(format!("label: {x}"), 400))? } else { ip.label.clone() };
                let notes = if b.get("notes").is_some() { clean_text(&jstr(&b, "notes"), 500, true).map_err(|x| bad(format!("notes: {x}"), 400))? } else { ip.notes.clone() };
                let edge_id = match jstr(&b, "edgeId").trim() {
                    "" => ip.edge_id.clone(),
                    id => {
                        let e = edge_or_404(d, id)?;
                        if e.id != ip.edge_id && ip.vm.is_some() {
                            return Err(bad("release this address before moving it to another edge", 409));
                        }
                        e.id
                    }
                };
                d.update_public_ip(&addr, &edge_id, &label, &notes)?;
                c.audit("pubip-update", &addr, &format!("label={label}"));
                done(&json!({ "ok": true, "publicIp": ip_json(d, &d.get_public_ip(&addr)?.unwrap_or(ip)) }))
            }
            Method::DELETE => {
                if ip.vm.is_some() {
                    return Err(bad(format!("{addr} is assigned to {}: release it first", ip.vm.as_deref().map(vm_disp).unwrap_or_default()), 409));
                }
                d.delete_public_ip(&addr)?;
                c.audit("pubip-delete", &addr, "");
                done(&json!({ "ok": true }))
            }
            _ => Err(bad("not found", 404)),
        };
    }
    if let Some(v) = seg("/api/public-ips/:addr/:action", p) {
        if m != Method::POST {
            return Err(bad("not found", 404));
        }
        let addr = ip_of_path(&v[0])?;
        let ip = d.get_public_ip(&addr)?.ok_or_else(|| bad("public IP not found", 404))?;
        let e = d.get_edge(&ip.edge_id)?.ok_or_else(|| bad("the edge of this address is gone", 409))?;
        let b = c.json().await?;
        return match v[1].as_str() {
            "assign" => {
                let input = jstr(&b, "vm").trim().to_string();
                if !crate::config::valid_name(&input) {
                    return Err(bad("invalid VM name", 400));
                }
                let hv = crate::hv::hvs().into_iter().find(|h| h.name == e.node).ok_or_else(|| bad(format!("node {} is unknown or inactive", e.node), 409))?;
                let vm = vm_id_of(&input);
                assign_and_report(c, d, &hv, &e, &ip, &vm, &b).await
            }
            "release" => release_and_report(c, d, &e, &ip, jbool(&b, "force")).await,
            _ => Err(bad("unknown action (assign, release)", 404)),
        };
    }
    Ok(None)
}

async fn edge_routes(c: &Ctx, d: &Db, e: EdgeRow, action: &str, m: &Method) -> Handled {
    match (action, m) {
        ("", &Method::GET) => done(&json!({ "ok": true, "edge": edge_json(d, &e) })),
        ("", &Method::PUT) => {
            let b = c.json().await?;
            let has = |k: &str| b.get(k).is_some();
            if has("active") && !["name", "ssh", "outIface", "wgIface", "node", "subnet", "network"].iter().any(|k| has(k)) {
                let on = jbool(&b, "active");
                if on && !crate::probe::host_trusted(&edge_host(&e)).await {
                    return Err(bad("trust the edge's host key first (test, then trust)", 409));
                }
                d.set_edge_active(&e.id, on)?;
                c.audit("edge-toggle", &e.name, if on { "enabled" } else { "disabled" });
                return done(&json!({ "ok": true, "edge": edge_json(d, &d.get_edge(&e.id)?.unwrap_or(e)) }));
            }
            let pick = |k: &str, cur: &str| if has(k) { jstr(&b, k) } else { cur.to_string() };
            let merged = json!({
                "name": pick("name", &e.name), "ssh": pick("ssh", &e.ssh),
                "outIface": pick("outIface", &e.out_iface), "wgIface": pick("wgIface", &e.wg_iface),
                "node": pick("node", &e.node), "subnet": pick("subnet", &e.subnet), "network": pick("network", &e.network),
            });
            let def = validate_edge(&merged).map_err(|x| bad(x, 400))?;
            if def.name != e.name && d.get_edge_by_name(&def.name)?.is_some() {
                return Err(bad("edge name already in use", 409));
            }
            let moved = def.node != e.node || def.subnet != e.subnet || def.network != e.network;
            if moved {
                let n = d.public_ips_of_edge(&e.id)?.iter().filter(|i| i.vm.is_some()).count();
                if n > 0 {
                    return Err(bad(format!("{n} address(es) of this edge are assigned: release them before changing its node, subnet or network"), 409));
                }
                check_network_free(d, &def, Some(&e.id))?;
                check_node_side(&def).await?;
            }
            match d.update_edge(&e.id, &def) {
                Ok(_) => {}
                Err(x) if is_unique_violation(&x) => return Err(bad("edge name already in use", 409)),
                Err(x) => return Err(x.into()),
            }
            c.audit("edge-update", &e.name, &format!("{} {} → {} {} ({}) out={} wg={}", def.name, def.ssh, def.node, def.network, def.subnet, def.out_iface, def.wg_iface));
            done(&json!({ "ok": true, "edge": edge_json(d, &d.get_edge(&e.id)?.unwrap_or(e)) }))
        }
        ("", &Method::DELETE) => {
            let n = d.public_ips_of_edge(&e.id)?.len();
            if n > 0 {
                return Err(bad(format!("this edge still carries {n} public IP(s): delete them first"), 409));
            }
            let kf = edge_key_file(&e.id);
            let _ = std::fs::remove_file(&kf);
            let _ = std::fs::remove_file(format!("{kf}.pub"));
            d.delete_edge(&e.id)?;
            c.audit("edge-delete", &e.name, "the edge keeps its last table until `kisavm-edge uninstall`");
            done(&json!({ "ok": true }))
        }
        ("test", &Method::POST) => {
            let host = edge_host(&e);
            let fingerprint = if is_safe_host(&host) { crate::probe::keyscan(&host).await.map(|k| k.fingerprint) } else { None };
            let trusted = crate::probe::host_trusted(&host).await;
            let (check, error) = if !trusted {
                (Value::Null, if fingerprint.is_some() { "host key not trusted yet: compare the fingerprint, then trust it".to_string() } else { "edge unreachable (ssh-keyscan found no host key)".to_string() })
            } else {
                let mappings = d.edge_mappings(&e.id)?;
                let body = serde_json::to_vec(&pubip::desired_state(&e, &mappings))?;
                match edge_exec(&e, EdgeCmd::Check, Some(&body)).await {
                    Ok(v) => (v, String::new()),
                    Err(x) => (Value::Null, x),
                }
            };
            done(&json!({ "ok": true, "test": { "fingerprint": fingerprint, "trusted": trusted, "check": check, "error": error, "publicKey": edge_public_key(&e.id) } }))
        }
        ("trust", &Method::POST) => {
            let b = c.json().await?;
            let want = jstr(&b, "fingerprint").trim().to_string();
            crate::probe::pin_host_key(&edge_host(&e), &want).await?;
            d.set_edge_active(&e.id, true)?;
            c.audit("edge-trust", &e.name, &want);
            done(&json!({ "ok": true, "edge": edge_json(d, &d.get_edge(&e.id)?.unwrap_or(e)) }))
        }
        ("sync", &Method::POST) => {
            let _g = pubip::op_lock().await;
            let r = sync_edge(d, &e).await;
            let after = d.get_edge(&e.id)?.unwrap_or(e.clone());
            match r {
                Ok(v) => {
                    c.audit("edge-sync", &e.name, &format!("{} mapping(s)", v["mappings"]));
                    done(&json!({ "ok": true, "result": v, "edge": edge_json(d, &after) }))
                }
                Err(x) => {
                    c.audit("edge-sync", &e.name, &format!("FAILED: {x}"));
                    Err(bad(x, 502))
                }
            }
        }
        ("status", &Method::GET) => match edge_exec(&e, EdgeCmd::Status, None).await {
            Ok(v) => done(&json!({ "ok": true, "status": v })),
            Err(x) => Err(bad(x, 502)),
        },
        _ => Err(bad("not found", 404)),
    }
}

async fn assign_and_report(c: &Ctx, d: &Db, hv: &crate::types::Hv, e: &EdgeRow, ip: &PublicIpRow, vm: &str, b: &Value) -> Handled {
    let internal = jstr(b, "internal").trim().to_string();
    let opts = AssignOpts { dedicated: jbool(b, "dedicated"), internal: (!internal.is_empty()).then_some(internal) };
    let _g = pubip::op_lock().await;
    // Re-read under the lock (another request may have changed it).
    let ip = d.get_public_ip(&ip.address)?.ok_or_else(|| bad("public IP not found", 404))?;
    let target = format!("{}{}", crate::hv::audit_prefix(hv), vm_disp(vm));
    match pubip::assign(d, hv, e, &ip, vm, &opts).await {
        Ok(out) => {
            c.audit("pubip-assign", &target, &format!("{} -> {} mac {}{}{}", out.address, out.internal, out.mac, if out.dedicated { " dedicated" } else { "" }, if out.nic_added { " +nic" } else { "" }));
            crate::audit::notify("pubip.assigned", json!({ "vm": vm_disp(vm), "address": out.address, "edge": e.name }));
            let now = d.get_public_ip(&ip.address)?.map(|r| ip_json(d, &r));
            done(&json!({ "ok": true, "assignment": out, "publicIp": now }))
        }
        Err(x) => {
            c.audit("pubip-assign", &target, &format!("{} FAILED: {}", ip.address, x.msg));
            Err(x)
        }
    }
}

async fn release_and_report(c: &Ctx, d: &Db, e: &EdgeRow, ip: &PublicIpRow, force: bool) -> Handled {
    let _g = pubip::op_lock().await;
    let ip = d.get_public_ip(&ip.address)?.ok_or_else(|| bad("public IP not found", 404))?;
    let Some(vm) = ip.vm.clone() else { return done(&json!({ "ok": true, "released": false, "warnings": [] })) };
    let target = vm_disp(&vm);
    match pubip::release(d, e, &ip, force, false).await {
        Ok(w) => {
            c.audit("pubip-release", &target, &format!("{}{}{}", ip.address, if force { " (forced)" } else { "" }, if w.is_empty() { String::new() } else { format!(" - {}", w.join("; ")) }));
            crate::audit::notify("pubip.released", json!({ "vm": target, "address": ip.address, "edge": e.name }));
            done(&json!({ "ok": true, "released": true, "warnings": w }))
        }
        Err(x) => {
            c.audit("pubip-release", &target, &format!("{} FAILED: {}", ip.address, x.msg));
            Err(x)
        }
    }
}

/// `/api/vms/:name/public-ip`: GET (anyone who sees the VM), POST assign /
/// DELETE release (admin). `vm` = libvirt uuid.
pub async fn vm_route(c: &Ctx, vm: &str) -> Handled {
    let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
    let cur = d.public_ip_of_vm(vm)?;
    if c.method == Method::GET {
        let v = cur.as_ref().map(|ip| {
            let mut j = json!({ "address": ip.address, "internal": ip.internal });
            if c.is_admin() {
                j = ip_json(d, ip);
            }
            j
        });
        return done(&json!({ "ok": true, "publicIp": v }));
    }
    c.require_admin()?;
    match c.method {
        Method::POST => {
            let b = c.json().await?;
            let addr = ip_of_path(jstr(&b, "address").trim())?;
            let ip = d.get_public_ip(&addr)?.ok_or_else(|| bad("public IP not found", 404))?;
            let e = d.get_edge(&ip.edge_id)?.ok_or_else(|| bad("the edge of this address is gone", 409))?;
            assign_and_report(c, d, &c.hv, &e, &ip, vm, &b).await
        }
        Method::DELETE => {
            let Some(ip) = cur else { return done(&json!({ "ok": true, "released": false, "warnings": [] })) };
            let e = d.get_edge(&ip.edge_id)?.ok_or_else(|| bad("the edge of this address is gone", 409))?;
            release_and_report(c, d, &e, &ip, matches!(c.q("force"), Some("1" | "true"))).await
        }
        _ => Err(bad("not found", 404)),
    }
}

/// A reservation is dropped without being set up (cancelled, expired): a
/// reinstall's old domain is gone for good, so the public IP it kept is
/// released like on a delete (edge first). Other reservations: nothing.
pub async fn on_pending_dropped(pd: &PendingVm) -> Vec<String> {
    match &pd.reinstall_net {
        Some(rn) if rn.public_ip.is_some() && !rn.prev_vm.is_empty() => on_vm_deleted(&rn.prev_vm).await,
        _ => vec![],
    }
}

/// A VM was deleted: drop its public IP (edge first, best effort, forced -
/// the VM is gone anyway). Returns warnings for the delete response.
pub async fn on_vm_deleted(vm: &str) -> Vec<String> {
    let Some(d) = udb() else { return vec![] };
    let Ok(Some(ip)) = d.public_ip_of_vm(vm) else { return vec![] };
    let Ok(Some(e)) = d.get_edge(&ip.edge_id) else {
        let _ = d.clear_assignment(&ip.address);
        return vec![];
    };
    let _g = pubip::op_lock().await;
    match pubip::release(d, &e, &ip, true, true).await {
        Ok(mut w) => {
            crate::audit::audit("pubip-release", &vm_disp(vm), &format!("{} (VM deleted)", ip.address), None);
            w.insert(0, format!("public IP {} released", ip.address));
            w
        }
        Err(x) => vec![format!("public IP {}: {}", ip.address, x.msg)],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::tests::body;
    use crate::routes::auth::tests::ctx_key;
    use crate::types::Role;

    async fn run_c(c: &Ctx, d: &Db) -> (u16, Value) {
        match handle_db(c, d).await {
            Ok(Some(r)) => body(r).await,
            Ok(None) => (404, Value::Null),
            Err(e) => (e.status.as_u16(), json!({ "ok": false, "error": e.msg })),
        }
    }

    fn edge(d: &Db) -> EdgeRow {
        d.create_edge(&EdgeDef {
            name: "relay1".into(),
            ssh: "kisavm@relay.example".into(),
            out_iface: "ens3".into(),
            wg_iface: "wg0".into(),
            node: "h2".into(),
            subnet: "10.99.1.0/24".into(),
            network: "pub-m".into(),
        })
        .unwrap()
    }

    #[tokio::test]
    async fn admin_only() {
        let c = ctx_key(Role::Reader, "GET", "/api/edges", "");
        assert_eq!(handle(&c).await.unwrap_err().status.as_u16(), 403);
        let c = ctx_key(Role::User, "GET", "/api/public-ips", "");
        assert_eq!(handle(&c).await.unwrap_err().status.as_u16(), 403);
        assert!(handle(&ctx_key(Role::Admin, "GET", "/api/edgesx", "")).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn helper_is_served_with_its_checksum() {
        let d = Db::open_in_memory().unwrap();
        let r = handle_db(&ctx_key(Role::Admin, "GET", "/api/edges/helper", ""), &d).await.unwrap().unwrap();
        assert_eq!(r.status().as_u16(), 200);
        let b = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        assert!(b.starts_with(b"#!/bin/sh"));
        let (_, j) = run_c(&ctx_key(Role::Admin, "GET", "/api/edges", ""), &d).await;
        assert_eq!(j["helperSha256"].as_str().unwrap().len(), 64);
        assert_eq!(j["helperSha256"], helper_sha256());
    }

    #[tokio::test]
    async fn edge_validation_rejects_before_any_io() {
        let d = Db::open_in_memory().unwrap();
        for b in [
            json!({"name":"x","ssh":"-oProxyCommand=sh@h","node":"h2","subnet":"10.99.1.0/24","network":"pub-m"}),
            json!({"name":"x","ssh":"k@h","node":"h2","subnet":"10.99.1.0/24","network":"pub-m","outIface":"ens3;reboot"}),
            json!({"name":"x","ssh":"k@h","node":"h2","subnet":"5.6.7.0/24","network":"pub-m"}),
            json!({"name":"x","ssh":"k@h","node":"h2","subnet":"10.99.1.0/24","network":"-x"}),
        ] {
            let (st, _) = run_c(&ctx_key(Role::Admin, "POST", "/api/edges", &b.to_string()), &d).await;
            assert_eq!(st, 400, "{b}");
        }
        // Unknown node: refused before creating anything.
        let b = json!({"name":"x","ssh":"k@h","node":"nope","subnet":"10.99.1.0/24","network":"pub-m"});
        let (st, j) = run_c(&ctx_key(Role::Admin, "POST", "/api/edges", &b.to_string()), &d).await;
        assert_eq!(st, 400);
        assert!(j["error"].as_str().unwrap().contains("unknown or inactive node"));
        assert!(d.list_edges().unwrap().is_empty());
    }

    #[tokio::test]
    async fn public_ip_crud() {
        let d = Db::open_in_memory().unwrap();
        let e = edge(&d);
        let add = |addr: &str| json!({"address": addr, "edgeId": e.id, "label": "leased vm"}).to_string();
        for bad_addr in ["10.0.0.1", "192.168.1.1", "100.64.1.1", "224.0.0.1", "11.22.33.034", "11.22.33.34/32", "nope", "2001:db8::1"] {
            let (st, _) = run_c(&ctx_key(Role::Admin, "POST", "/api/public-ips", &add(bad_addr)), &d).await;
            assert_eq!(st, 400, "{bad_addr}");
        }
        let (st, j) = run_c(&ctx_key(Role::Admin, "POST", "/api/public-ips", &add("11.22.33.34")), &d).await;
        assert_eq!((st, j["publicIp"]["edgeName"].as_str()), (200, Some("relay1")));
        assert_eq!(run_c(&ctx_key(Role::Admin, "POST", "/api/public-ips", &add("11.22.33.34")), &d).await.0, 409);
        let bad_edge = json!({"address":"11.22.35.9","edgeId":"ffff"}).to_string();
        assert_eq!(run_c(&ctx_key(Role::Admin, "POST", "/api/public-ips", &bad_edge), &d).await.0, 404);
        let ctl = json!({"address":"11.22.35.9","edgeId": e.id, "label":"a\u{7}b"}).to_string();
        assert_eq!(run_c(&ctx_key(Role::Admin, "POST", "/api/public-ips", &ctl), &d).await.0, 400);
        // Update label; path address validated.
        let (st, j) = run_c(&ctx_key(Role::Admin, "PUT", "/api/public-ips/11.22.33.34", r#"{"label":"client A"}"#), &d).await;
        assert_eq!((st, j["publicIp"]["label"].as_str()), (200, Some("client A")));
        assert_eq!(run_c(&ctx_key(Role::Admin, "GET", "/api/public-ips/11.22.33.999", ""), &d).await.0, 400);
        // Assigned → cannot be deleted, edge cannot be deleted.
        d.set_assignment("11.22.33.34", &crate::db::Assignment { vm: "u1".into(), hv: "h2".into(), internal: "10.99.1.2".into(), mac: "52:54:00:aa:bb:cc".into(), nic_added: false, dedicated: false }).unwrap();
        assert_eq!(run_c(&ctx_key(Role::Admin, "DELETE", "/api/public-ips/11.22.33.34", ""), &d).await.0, 409);
        assert_eq!(run_c(&ctx_key(Role::Admin, "DELETE", &format!("/api/edges/{}", e.id), ""), &d).await.0, 409);
        // A second edge on the same node network is refused (before any I/O).
        let dup = json!({"name":"relay2","ssh":"k@h","node":"h2","subnet":"10.99.9.0/24","network":"pub-m"}).to_string();
        let (st, j) = run_c(&ctx_key(Role::Admin, "POST", "/api/edges", &dup), &d).await;
        assert_eq!(st, 409, "{j}");
        // Changing the node of an edge with assignments is refused.
        let mv = json!({"node":"h3"}).to_string();
        assert_eq!(run_c(&ctx_key(Role::Admin, "PUT", &format!("/api/edges/{}", e.id), &mv), &d).await.0, 409);
        let (_, j) = run_c(&ctx_key(Role::Admin, "GET", "/api/edges", ""), &d).await;
        assert_eq!((j["edges"][0]["ips"].as_u64(), j["edges"][0]["assigned"].as_u64()), (Some(1), Some(1)));
        assert_eq!(j["edges"][0]["host"], "relay.example");
        // Release of an edge that is not trusted fails closed (nothing changes).
        let (st, j) = run_c(&ctx_key(Role::Admin, "POST", "/api/public-ips/11.22.33.34/release", "{}"), &d).await;
        assert_eq!(st, 502, "{j}");
        assert!(d.public_ip_of_vm("u1").unwrap().is_some());
        // Activation needs a trusted host key.
        assert_eq!(run_c(&ctx_key(Role::Admin, "PUT", &format!("/api/edges/{}", e.id), r#"{"active":true}"#), &d).await.0, 409);
    }
}
