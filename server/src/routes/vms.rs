//! `/api/vms` routes (+ pending, define, live ticket) - port of `src/routes/vms.ts`.

use crate::audit::notify;
use crate::cloud::{CloudCreateOpts, build_and_upload_seed, check_cloud, hash_password};
use crate::config::{ACTIONS, CONSOLE_TOKEN_TTL_MS, cfg, valid_name};
use crate::ctx::{Ctx, jbool, jnum, jstr, pct_decode};
use crate::db::{NewPendingVm, ReinstallNet, SavedNic, SavedPublicIp, VmMetaPatch, udb, vm_disp, vm_id_of};
use crate::error::{ApiError, Handled, bad, done, json};
use crate::exec::{effective_uri, remote_host, remote_writable_iso_dir, run, s, ssh_run, virsh};
use crate::parse::{
    CloudUserDataOpts, ScheduleEntry, build_cloud_meta_data, build_cloud_network_config, build_cloud_user_data, check_vm_description, cloud_image,
    extract_xml_name, parse_domblklist, parse_dommemstat, parse_domstats, parse_graphics, parse_pool_info, parse_qemu_img_info, parse_snapshot_list,
    strip_graphics_passwd,
};
use crate::scheduler;
use crate::storage::{self, BUSY_MSG};
use crate::tickets::{self, ConsoleTarget, Grant, LiveTicket, VmTicket, now_ms};
use crate::types::{Hv, Role};
use crate::vms::{
    InstallSpec, Media, apply_owner, check_cpu, default_net_arg, check_iso_path, check_meta, check_owner, check_pool_name, check_quota, create_pending_vm, define_xml,
    ensure_no_vnc_passwd, jstr_or, parse_disk_to_g, parse_dominfo, parse_mem_to_mib, send_pending_mail, size_bytes, uuid_v4, virt_install_args,
    vms_payload,
};
use axum::http::Method;
use axum::response::Response;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

pub async fn handle(c: &Ctx) -> Handled {
    let p = c.path.as_str();
    let m = c.method.clone();

    if p == "/api/vms" && m == Method::GET {
        let mut v = vms_payload(&c.hv, c.role, c.user_id()).await?;
        v["ok"] = true.into();
        return done(&v);
    }

    // Global live channel (inventory + host stats): ephemeral ticket.
    if p == "/api/live-ticket" && m == Method::POST {
        let ticket = tickets::LIVE.issue(LiveTicket { role: c.role, user_id: c.user_id().map(str::to_string), hv: c.hv.name.clone() }, 60_000);
        return done(&json!({ "ok": true, "path": format!("/ws/live?ticket={ticket}"), "ticket": ticket }));
    }

    if p == "/api/vms" && m == Method::POST {
        let b = c.json().await?;
        if b.get("pending") == Some(&Value::Bool(true)) {
            return Ok(Some(create_pending_vm(c, &b).await?));
        }
        return Ok(Some(json(&create_vm(c, &b, None, None).await?)));
    }

    if p == "/api/vms/pending" && m == Method::GET {
        let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
        let all = d.list_pending()?;
        let mine: Vec<_> = if c.is_admin() { all } else { all.into_iter().filter(|pd| c.is_user_session && c.user_id() == Some(pd.owner.as_str())).collect() };
        return done(&json!({ "ok": true, "pending": mine }));
    }

    if let Some(tail) = p.strip_prefix("/api/vms/pending/")
        && !tail.is_empty() {
            return pending_routes(c, tail).await.map(Some);
        }

    if p == "/api/vms/define" && m == Method::POST {
        return define_route(c).await.map(Some);
    }

    if let Some(tail) = p.strip_prefix("/api/vms/") {
        let (seg0, rest) = match tail.find('/') {
            Some(i) => (&tail[..i], &tail[i..]),
            None => (tail, ""),
        };
        if seg0.is_empty() {
            return Ok(None);
        }
        return vm_routes(c, seg0, rest).await;
    }
    Ok(None)
}

// ---------------------------------------------------------------- creation

/// Creation body (direct creation + pending finalization). `pending` = the
/// reservation being finalized (it does not block its own name); user
/// sessions finalizing a reservation may only pick an ISO of the library.
/// `saved` = the NICs a reinstall kept (taken from the pending row, never
/// from the body): they replace the single NIC on `default`/`network`.
async fn create_vm(c: &Ctx, b: &Value, pending: Option<&str>, saved: Option<&[SavedNic]>) -> Result<Value, ApiError> {
    let method = match b.get("method") {
        None | Some(Value::Null) => "iso".to_string(),
        Some(Value::String(s)) if s == "iso" || s == "cloud" => s.clone(),
        _ => return Err(bad("invalid method (iso|cloud)", 400)),
    };
    let is_cloud = method == "cloud";
    let display = jstr(b, "name").trim().to_string();
    if !valid_name(&display) {
        return Err(bad("invalid name (a-z, 0-9, _ - .)", 400));
    }
    let (description, expires_at) = check_meta(b)?;
    let iso = jstr(b, "iso");
    if !is_cloud {
        let restrict = if c.is_admin() { None } else { Some(iso_dirs(&c.hv)) };
        check_iso_path(&iso, restrict.as_deref()).map_err(|e| bad(e, 400))?;
    }
    let mem = parse_mem_to_mib(&jstr_or(b, "memory", "4G")).map_err(|e| bad(e, 400))?;
    let disk = parse_disk_to_g(&jstr_or(b, "diskSize", "40G")).map_err(|e| bad(e, 400))?;
    let vcpus = check_cpu(b)?;
    let network = check_network(c, b).await?;
    let nets: Vec<String> = match saved {
        Some(nics) => nics.iter().map(crate::pubip::saved_nic_arg).collect(),
        None => {
            // A VM created straight on an edge network (tenant subnet) gets
            // the anti-spoofing filter from its first boot; the IP is pinned
            // when its public IP is assigned.
            let edge_net = network != "default"
                && udb().is_some_and(|d| d.list_edges().unwrap_or_default().iter().any(|e| e.node == c.hv.name && e.network == network));
            let mut a = default_net_arg(&network);
            if edge_net {
                a.push_str(",filterref=clean-traffic");
            }
            vec![a]
        }
    };
    let net_tag = match saved {
        Some(nics) => format!("kept[{}]", nics.iter().map(|n| format!("{}:{}", n.source, n.mac)).collect::<Vec<_>>().join(" ")),
        None => network.clone(),
    };
    let db = udb();
    if let Some(d) = db {
        if d.resolve_vm_id(&display)?.is_some() {
            return Err(bad(format!("name '{display}' already in use"), 409));
        }
        if let Some(pd) = d.get_pending_by_display(&display)?
            && Some(pd.id.as_str()) != pending {
                return Err(bad(format!("name '{display}' already reserved (pending setup)"), 409));
            }
    }
    let hv = &c.hv;
    // Safety net: unmapped same-name libvirt domain (created outside the panel).
    if virsh(hv, &["dominfo", &display]).await.ok() {
        if let Some(d) = db {
            let _ = d.set_vm_name(&display, &display);
        }
        return Err(bad(format!("name '{display}' already in use"), 409));
    }
    let vm_id = uuid_v4();
    let pool_req = check_pool_name(b)?;
    let rp = storage::resolve_pool(hv, pool_req.as_deref()).await.map_err(|e| bad(e, 400))?;
    let pool = rp.pool.clone();
    let own = check_owner(b)?;
    let cloud: Option<CloudCreateOpts> = if is_cloud { Some(check_cloud(b, &display)?) } else { None };
    // Guest account of the SSH command: the cloud-init user (unknown for an ISO).
    let ssh_user = cloud.as_ref().map(|co| co.username.clone());
    let cloud_hash = match cloud.as_ref().and_then(|co| co.password.as_deref()) {
        Some(pw) => Some(hash_password(pw).await?),
        None => None,
    };
    let img = cloud.as_ref().and_then(|co| cloud_image(&co.distro));
    let user_data = |co: &CloudCreateOpts| -> Result<(String, String), String> {
        let ud = build_cloud_user_data(&CloudUserDataOpts {
            hostname: co.hostname.clone(),
            username: co.username.clone(),
            ssh_keys: co.ssh_keys.clone(),
            sudo: co.sudo,
            password_hash: cloud_hash.clone(),
        })
        .map_err(|e| e.to_string())?;
        let md = build_cloud_meta_data(&vm_id, &co.hostname).map_err(|e| e.to_string())?;
        Ok((ud, md))
    };
    let forget_name = || {
        if let Some(d) = db {
            let _ = d.delete_vm_name(&vm_id);
        }
    };

    if hv.remote {
        if hv.ssh.is_empty() {
            return Err(bad("REMOTE_SSH not configured (required in remote mode)", 500));
        }
        let vol = format!("{vm_id}.qcow2");
        let mk = if let Some(img) = img {
            if cloud_base_path(hv, &pool, img).await.is_none() {
                return Err(bad(
                    format!("base image '{}' missing from pool '{pool}' - POST /api/cloud-images/fetch {{\"distro\":\"{}\"}} first", img.label, img.id),
                    400,
                ));
            }
            // An overlay smaller than its base was accepted: the guest saw a
            // disk cut short of its own partition table (GPT backup header
            // past the end, root filesystem larger than the device).
            check_not_smaller(&disk, vol_capacity(hv, &pool, &img.vol).await, &img.label)?;
            virsh(hv, &["vol-create-as", &pool, &vol, &disk, "--format", "qcow2", "--backing-vol", &img.vol, "--backing-vol-format", "qcow2"]).await
        } else {
            virsh(hv, &["vol-create-as", &pool, &vol, &disk, "--format", "qcow2"]).await
        };
        if !mk.ok() {
            return Err(bad(format!("vol-create-as ({pool}): {}", mk.err), 500));
        }
        let del_vol = || async { virsh(hv, &["vol-delete", &vol, "--pool", &pool]).await };
        if let Some(d) = db
            && d.set_vm_name(&vm_id, &display).is_err() {
                del_vol().await;
                return Err(bad(format!("name '{display}' already in use"), 409));
            }
        let mut seed = String::new();
        if let Some(co) = &cloud {
            let (ud, md) = match user_data(co) {
                Ok(x) => x,
                Err(e) => {
                    del_vol().await;
                    forget_name();
                    return Err(bad(format!("invalid user-data: {e}"), 400));
                }
            };
            match build_and_upload_seed(hv, &vm_id, &ud, &md, &build_cloud_network_config()).await {
                Ok(sp) => seed = sp,
                Err(e) => {
                    del_vol().await;
                    forget_name();
                    return Err(bad(format!("cloud-init seed: {e}"), 500));
                }
            }
        }
        let spec = InstallSpec {
            connect: Some(effective_uri(hv)),
            name: vm_id.clone(),
            mem_mib: mem,
            vcpus,
            disk: format!("vol={pool}/{vol}"),
            media: if is_cloud { Media::CloudSeed(seed.clone()) } else { Media::Cdrom(iso.clone()) },
            vnc_listen: cfg().vnc_listen.clone(),
            nets: nets.clone(),
        };
        let inst = run(&virt_install_args(&spec)).await;
        if !inst.ok() {
            // virt-install leaves the domain defined when only its start
            // failed: drop it (fresh uuid, nothing else can be called so).
            let _ = virsh(hv, &["undefine", &vm_id, "--nvram"]).await;
            del_vol().await;
            if !seed.is_empty() {
                let _ = ssh_run(hv, &["rm", "-f", &seed]).await;
            }
            forget_name();
            return Err(bad(format!("virt-install: {}", inst.err), 500));
        }
        let rh = remote_host(hv).unwrap_or_default();
        let cloud_tag = img.map(|i| format!(" cloud:{}", i.id)).unwrap_or_default();
        c.audit("create", &format!("{}{display}", c.t), &format!("{vcpus}c/{mem}M/{disk} pool={pool} net={net_tag} @{rh}{cloud_tag}"));
        notify("vm.created", json!({ "hv": hv.name, "vm": display, "cpu": vcpus, "memory": mem, "disk": disk }));
        if let Some(d) = db {
            let _ = d.set_vm_pool(&vm_id, &pool);
            let _ = d.set_vm_meta(&vm_id, &VmMetaPatch { pool: None, description: Some(description), expires_at: Some(expires_at), ssh_user: ssh_user.clone() });
        }
        apply_owner(&vm_id, &own, "created", Some(&c.ip));
        let label = img.map(|i| format!(" cloud {} (seed kept)", i.label)).unwrap_or_default();
        return Ok(json!({
            "ok": true,
            "id": vm_id,
            "method": method,
            "message": format!("VM '{display}' created on {rh} ({vcpus} CPU, {mem} MiB, {disk} pool {pool}{}{label})", if rp.auto { " auto" } else { "" }),
            "pool": pool,
            "poolAuto": rp.auto,
        }));
    }

    // Local daemon.
    let disk_path = format!("{}/{vm_id}.qcow2", cfg().image_dir);
    let mk = if let Some(img) = img {
        let Some(base) = cloud_base_path(hv, &pool, img).await else {
            return Err(bad(format!("base image '{}' missing (pool '{pool}' or {}) - POST /api/cloud-images/fetch {{\"distro\":\"{}\"}} first", img.label, cfg().iso_dir, img.id), 400));
        };
        // the TS created the overlay WITHOUT a size, so a local cloud
        // VM got the base image's ~3 GB disk whatever `diskSize` said
        // (the remote path passes the size to vol-create-as).
        check_not_smaller(&disk, file_capacity(&base).await, &img.label)?;
        run(&cloud_overlay_args(&base, &disk_path, &disk)).await
    } else {
        run(&s(&["qemu-img", "create", "-f", "qcow2", &disk_path, &disk])).await
    };
    if !mk.ok() {
        return Err(bad(format!("qemu-img: {}", mk.err), 500));
    }
    let rm_disk = || async { run(&s(&["rm", "-f", &disk_path])).await };
    if let Some(d) = db
        && d.set_vm_name(&vm_id, &display).is_err() {
            rm_disk().await;
            return Err(bad(format!("name '{display}' already in use"), 409));
        }
    let mut seed = String::new();
    if let Some(co) = &cloud {
        let prep = match user_data(co) {
            Ok((ud, md)) => build_and_upload_seed(hv, &vm_id, &ud, &md, &build_cloud_network_config()).await.map_err(|e| format!("cloud-init seed: {e}")),
            Err(e) => Err(format!("invalid user-data: {e}")),
        };
        match prep {
            Ok(sp) => seed = sp,
            Err(e) => {
                rm_disk().await;
                forget_name();
                return Err(bad(e, 500));
            }
        }
    }
    let spec = InstallSpec {
        connect: None,
        name: vm_id.clone(),
        mem_mib: mem,
        vcpus,
        disk: format!("path={disk_path},format=qcow2"),
        media: if is_cloud { Media::CloudSeed(seed.clone()) } else { Media::Cdrom(iso.clone()) },
        vnc_listen: cfg().vnc_listen.clone(),
        nets,
    };
    let inst = run(&virt_install_args(&spec)).await;
    if !inst.ok() {
        let _ = virsh(hv, &["undefine", &vm_id, "--nvram"]).await;
        rm_disk().await;
        if !seed.is_empty() {
            let _ = run(&s(&["rm", "-f", &seed])).await;
        }
        forget_name();
        return Err(bad(if inst.err.is_empty() { format!("virt-install: exit {}", inst.code) } else { inst.err }, 500));
    }
    let cloud_tag = cloud.as_ref().map(|co| format!(" cloud:{}", co.distro)).unwrap_or_default();
    c.audit("create", &format!("{}{display}", c.t), &format!("{vcpus}c/{mem}M/{disk} net={net_tag} local{cloud_tag}"));
    notify("vm.created", json!({ "hv": hv.name, "vm": display, "cpu": vcpus, "memory": mem, "disk": disk }));
    apply_owner(&vm_id, &own, "created", Some(&c.ip));
    if let Some(d) = db {
        let _ = d.set_vm_meta(&vm_id, &VmMetaPatch { pool: Some(pool.clone()), description: Some(description), expires_at: Some(expires_at), ssh_user: ssh_user.clone() });
    }
    let label = img.map(|i| format!(" cloud {} (seed kept)", i.label)).unwrap_or_default();
    Ok(json!({
        "ok": true,
        "id": vm_id,
        "method": method,
        "message": format!("VM '{display}' created ({vcpus} CPU, {mem} MiB, {disk}){label}"),
    }))
}

/// Optional `network` of the creation body (admin): an existing libvirt
/// network of the node, e.g. the edge network of a tenant VM that gets a
/// public IP. Absent / empty = `default`.
async fn check_network(c: &Ctx, b: &Value) -> Result<String, ApiError> {
    let n = jstr(b, "network").trim().to_string();
    if n.is_empty() || n == "default" {
        return Ok("default".into());
    }
    if !c.is_admin() {
        return Err(bad("only an admin can choose the network", 403));
    }
    if !crate::pubip::valid_net_name(&n) {
        return Err(bad("invalid network name", 400));
    }
    let r = virsh(&c.hv, &["net-info", &n]).await;
    if !r.ok() {
        return Err(bad(format!("network '{n}' not found on node {}", c.hv.name), 400));
    }
    Ok(n)
}

/// `qemu-img create` argv of a local cloud overlay (size included, V-24).
pub fn cloud_overlay_args(base: &str, disk_path: &str, size: &str) -> Vec<String> {
    s(&["qemu-img", "create", "-b", base, "-F", "qcow2", "-f", "qcow2", disk_path, size])
}

/// Where the creation finds the base image of a cloud distro, if anywhere.
/// Remote node: a volume of `pool` (rescanned first: the file may have
/// arrived outside libvirt). Local daemon: the file in the pool directory -
/// where `POST /api/cloud-images/fetch` puts it - else in `ISO_DIR` (older
/// installs); before, only `ISO_DIR` was looked at, so a base fetched from
/// the panel into a pool elsewhere was listed as present but refused.
/// An overlay smaller than its base was accepted: the guest saw a disk cut
/// short of its own partition table (GPT backup header past the end, root
/// filesystem larger than the device). Unknown base size: let it through.
pub fn check_not_smaller(disk: &str, base: Option<u64>, label: &str) -> Result<(), ApiError> {
    match base {
        Some(b) if size_bytes(disk) < b => Err(bad(format!("disk too small for {label}: at least {} GiB (size of the base image)", b.div_ceil(1 << 30)), 400)),
        _ => Ok(()),
    }
}

/// Virtual size of a local image file (`qemu-img info`), None when unknown.
async fn file_capacity(path: &str) -> Option<u64> {
    let r = run(&s(&["qemu-img", "info", "-U", "--output=json", path])).await;
    if !r.ok() {
        return None;
    }
    serde_json::from_str::<Value>(&r.out).ok()?.get("virtual-size")?.as_u64().filter(|c| *c > 0)
}

/// Virtual size of a volume (`vol-info --bytes`), None when unknown.
async fn vol_capacity(hv: &Hv, pool: &str, vol: &str) -> Option<u64> {
    let r = virsh(hv, &["vol-info", "--bytes", "--pool", pool, vol]).await;
    if !r.ok() {
        return None;
    }
    crate::parse::virsh::parse_pool_info(&r.out).map(|u| u.capacity).filter(|c| *c > 0)
}

async fn cloud_base_path(hv: &Hv, pool: &str, img: &crate::parse::CloudImage) -> Option<String> {
    if hv.remote {
        storage::refresh_pool(hv, pool).await;
        return virsh(hv, &["vol-info", "--pool", pool, &img.vol]).await.ok().then(|| img.vol.clone());
    }
    let mut cands = Vec::new();
    if let Some(d) = storage::pool_dir_path(hv, pool).await {
        cands.push(format!("{d}/{}", img.vol));
    }
    cands.push(format!("{}/{}", cfg().iso_dir, img.vol));
    for p in cands {
        if tokio::fs::try_exists(&p).await.unwrap_or(false) {
            return Some(p);
        }
    }
    None
}

/// What the owner of a reservation can install it from, on this node: the
/// ISO library (`{path, size, distro}`) and the cloud images (`{id, label,
/// present}`, base looked up like the creation does, in the reserved pool).
/// Nothing else of the admin catalogue (URLs, pools, downloads) leaks.
async fn pending_images(c: &Ctx, pool: &str) -> Result<Value, ApiError> {
    let hv = &c.hv;
    let pool = match storage::resolve_pool(hv, Some(pool)).await {
        Ok(p) => p.pool,
        Err(_) => hv.pool.clone(),
    };
    let mut cloud = Vec::new();
    for img in crate::parse::cloud_images().values() {
        cloud.push(json!({ "id": img.id, "label": img.label, "present": cloud_base_path(hv, &pool, img).await.is_some() }));
    }
    Ok(json!({ "ok": true, "isos": crate::routes::isos::iso_files(hv).await, "cloudImages": cloud }))
}

/// ISO library directories of a node (where user-picked ISOs must live).
fn iso_dirs(hv: &Hv) -> Vec<String> {
    if hv.remote { cfg().remote_iso_dirs.clone() } else { cfg().local_iso_dirs.clone() }
}

// ---------------------------------------------------------------- pending

/// Reservations being finalized (a double click must not race two setups).
static SETUP_INFLIGHT: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

struct Inflight(String);
impl Drop for Inflight {
    fn drop(&mut self) {
        SETUP_INFLIGHT.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

async fn pending_routes(c: &Ctx, tail: &str) -> Result<Response, ApiError> {
    let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
    let (seg, rest) = match tail.find('/') {
        Some(i) => (&tail[..i], &tail[i..]),
        None => (tail, ""),
    };
    let pid = pct_decode(seg).ok_or_else(|| bad("pending not found", 404))?;
    let pd = d.get_pending(&pid)?.ok_or_else(|| bad("pending not found", 404))?;
    let is_owner = c.is_user_session && c.user_id() == Some(pd.owner.as_str());
    if !c.is_admin() && !is_owner {
        return Err(bad("VM not assigned to this account", 403));
    }
    if rest == "/images" && c.method == Method::GET {
        return Ok(json(&pending_images(c, &pd.pool).await?));
    }
    if rest == "/setup" && c.method == Method::POST {
        let b = c.json().await?;
        let _g = {
            let mut s = SETUP_INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
            if !s.insert(pid.clone()) {
                return Err(bad("setup already in progress", 409));
            }
            Inflight(pid.clone())
        };
        let owner = d.get_user_by_id(&pd.owner)?.map(|u| u.email).unwrap_or_else(|| pd.owner.clone());
        let mut b2 = json!({
            "name": pd.display,
            "diskSize": format!("{}G", pd.disk),
            "memory": format!("{}M", pd.mem),
            "cpu": pd.cpu,
            "pool": pd.pool,
            "owner": owner,
            "description": pd.description,
        });
        if let Some(q) = pd.quota {
            b2["backupQuota"] = q.into();
        }
        if let Some(e) = &pd.expires_at {
            b2["expiresAt"] = e.clone().into();
        }
        // Only these keys come from the body: the hardware, the owner and
        // the network (saved NICs of a reinstall) come from the stored row.
        for k in ["method", "iso", "cloud"] {
            if let Some(v) = b.get(k) {
                b2[k] = v.clone();
            }
        }
        // A public IP waits for this VM: hold the public-IP lock from the
        // check to the rebind (no release / assign in between).
        let _pg = match &pd.reinstall_net {
            Some(rn) if rn.public_ip.is_some() => Some(crate::pubip::op_lock().await),
            _ => None,
        };
        let plan = match &pd.reinstall_net {
            Some(rn) => Some(reinstall_plan(c, d, rn).await?),
            None => None,
        };
        let mut v = create_vm(c, &b2, Some(&pid), plan.as_ref().map(|p| p.nics.as_slice())).await?;
        let _ = d.delete_pending(&pid);
        let mut note = String::from("setup done");
        if let (Some(rn), Some(p)) = (&pd.reinstall_net, plan) {
            let new_id = v["id"].as_str().unwrap_or_default().to_string();
            let mut warnings = p.warnings;
            if let Some(addr) = &p.rebind {
                match d.rebind_public_ip(addr, &rn.prev_vm, &new_id) {
                    Ok(true) => {
                        v["publicIp"] = json!(addr);
                        note.push_str(&format!(", public IP {addr} kept"));
                    }
                    Ok(false) => warnings.push(format!("public IP {addr} was no longer assigned to this VM: assign it again")),
                    Err(e) => warnings.push(format!("public IP {addr}: {e}")),
                }
            }
            warnings.extend(crate::pubip::pin_nic_filters(&c.hv, &new_id, &p.nics).await);
            note.push_str(&format!(", NICs kept ({})", p.nics.iter().map(|n| format!("{} {}", n.source, n.mac)).collect::<Vec<_>>().join(", ")));
            if !warnings.is_empty() {
                note.push_str(&format!(" - {}", warnings.join("; ")));
            }
            v["warnings"] = json!(warnings);
        }
        c.audit("pending", &format!("{}{}", c.t, pd.display), &note);
        notify("vm.pending-done", json!({ "hv": c.hv.name, "vm": pd.display }));
        return Ok(json(&v));
    }
    if rest.is_empty() && c.method == Method::DELETE {
        if SETUP_INFLIGHT.lock().unwrap_or_else(|e| e.into_inner()).contains(&pid) {
            return Err(bad("setup in progress", 409));
        }
        // A cancelled reinstall: the old VM is gone for good, its public IP
        // is released like on a delete (edge first).
        let warnings = crate::routes::pubip::on_pending_dropped(&pd).await;
        d.delete_pending(&pid)?;
        let note = if warnings.is_empty() { "reservation cancelled".to_string() } else { format!("reservation cancelled - {}", warnings.join("; ")) };
        c.audit("pending", &format!("{}{}", c.t, pd.display), &note);
        return Ok(json(&json!({ "ok": true, "warnings": warnings })));
    }
    Err(bad("unknown route", 404))
}

/// How a reinstall reservation recreates the networking.
struct ReinstallPlan {
    nics: Vec<SavedNic>,
    /// Public IP still bound to the old domain: rebind it to the new one.
    rebind: Option<String>,
    warnings: Vec<String>,
}

/// Saved NICs of a reinstall, checked against the node the setup runs on.
/// Never falls back to `default`: a network that vanished, or a public IP
/// bound to another node, refuses the setup (the reservation is kept).
async fn reinstall_plan(c: &Ctx, d: &crate::db::Db, rn: &ReinstallNet) -> Result<ReinstallPlan, ApiError> {
    if rn.prev_vm.is_empty() {
        return Err(bad("the network data of this reinstall is unreadable: cancel it and recreate the VM", 409));
    }
    let mut plan = ReinstallPlan { nics: rn.nics.clone(), rebind: None, warnings: Vec::new() };
    if let Some(p) = &rn.public_ip {
        match d.get_public_ip(&p.address)? {
            Some(ip) if ip.vm.as_deref() == Some(rn.prev_vm.as_str()) => {
                if let Some(h) = ip.hv.as_deref().filter(|h| *h != c.hv.name) {
                    return Err(bad(format!("public IP {} of this VM is served on node {h}: finish the setup on that node", p.address), 409));
                }
                if ip.mac.as_deref() != Some(p.mac.as_str()) {
                    return Err(bad(format!("public IP {} no longer matches the saved NIC {}: cancel the reinstall", p.address, p.mac), 409));
                }
                plan.rebind = Some(p.address.clone());
            }
            _ => {
                plan.nics = crate::pubip::nics_after_release(&rn.nics, p);
                plan.warnings.push(format!("public IP {} was released meanwhile: the VM is recreated without it", p.address));
            }
        }
    }
    let mut seen = HashSet::new();
    for n in &plan.nics {
        crate::pubip::check_saved_nic(n).map_err(|e| bad(format!("saved NIC cannot be recreated: {e}"), 409))?;
        if n.kind == "network" && seen.insert(n.source.clone()) && !virsh(&c.hv, &["net-info", &n.source]).await.ok() {
            return Err(bad(
                format!("network '{}' of the reinstalled VM no longer exists on node {}: recreate it, or cancel the reinstall (the VM is never moved to another network)", n.source, c.hv.name),
                409,
            ));
        }
    }
    Ok(plan)
}

/// What a reinstall keeps of `name`'s networking (read BEFORE undefine).
/// With a public IP everything must be recreatable identically, else the
/// reinstall is refused (nothing destroyed). Without one, a VM whose NICs
/// cannot all be recreated falls back to the historical single NIC on
/// `default` (`None`).
async fn reinstall_net_of(d: &crate::db::Db, hv: &Hv, name: &str) -> Result<Option<ReinstallNet>, ApiError> {
    let ip = d.public_ip_of_vm(name)?;
    let x = virsh(hv, &["dumpxml", name, "--inactive"]).await;
    let nics = x.ok().then(|| crate::pubip::parse_dom_nics(&x.out));
    let mut missing: Option<String> = None;
    if let Some(n) = &nics {
        let mut seen = HashSet::new();
        for nic in n.iter().filter(|n| n.kind == "network") {
            if seen.insert(nic.source.clone()) && crate::pubip::valid_net_name(&nic.source) && !virsh(hv, &["net-info", &nic.source]).await.ok() {
                missing = Some(nic.source.clone());
                break;
            }
        }
    }
    let Some(ip) = ip else {
        return Ok(match nics {
            Some(n) if missing.is_none() && n.iter().all(|x| crate::pubip::check_saved_nic(x).is_ok()) => Some(ReinstallNet { prev_vm: name.to_string(), nics: n, public_ip: None }),
            _ => None,
        });
    };
    let refuse = |why: String| bad(format!("reinstall refused: the VM has the public IP {} and {why} - nothing was changed (release the public IP first)", ip.address), 409);
    let Some(nics) = nics else {
        return Err(refuse(format!("its definition cannot be read ({})", if x.err.is_empty() { "dumpxml failed" } else { x.err.trim() })));
    };
    for n in &nics {
        crate::pubip::check_saved_nic(n).map_err(|e| refuse(format!("a NIC cannot be recreated identically: {e}")))?;
    }
    if let Some(net) = missing {
        return Err(refuse(format!("its network '{net}' is missing on node {}", hv.name)));
    }
    let e = d.get_edge(&ip.edge_id)?.ok_or_else(|| refuse("the edge of this address is gone".into()))?;
    if let Some(h) = ip.hv.as_deref().filter(|h| *h != hv.name) {
        return Err(refuse(format!("the address is served on node {h}")));
    }
    let mac = ip.mac.clone().unwrap_or_default();
    if !nics.iter().any(|n| n.kind == "network" && n.source == e.network && n.mac == mac) {
        return Err(refuse(format!("its NIC {mac} on {} is missing", e.network)));
    }
    Ok(Some(ReinstallNet {
        prev_vm: name.to_string(),
        nics,
        public_ip: Some(SavedPublicIp { address: ip.address.clone(), mac, nic_added: ip.nic_added != 0, dedicated: ip.dedicated != 0 }),
    }))
}

// ---------------------------------------------------------------- define

async fn define_route(c: &Ctx) -> Result<Response, ApiError> {
    let b = c.json().await?;
    let raw = jstr(&b, "xml");
    // Enforce passwordless VNC at import time.
    let clean = strip_graphics_passwd(&raw);
    let xml = clean.xml;
    if !xml.contains("<domain") || xml.len() > 1_000_000 {
        return Err(bad("invalid libvirt XML (max 1 MB)", 400));
    }
    let dname = extract_xml_name(&xml).filter(|n| valid_name(n)).ok_or_else(|| bad("invalid domain name in XML", 400))?;
    let hv = &c.hv;
    // `virsh define` with the <name> of an EXISTING domain silently
    // replaces that VM's configuration; the TS then registered/renamed it
    // and assigned it to the new owner - and, when the display name clashed,
    // "rolled back" with `virsh undefine <name>`, deleting the original VM.
    let taken_db = udb().map(|d| d.resolve_vm_id(&dname)).transpose()?.flatten().is_some();
    if taken_db || virsh(hv, &["dominfo", &dname]).await.ok() {
        return Err(bad(format!("domain '{dname}' already exists (define would overwrite it)"), 409));
    }
    let own = check_owner(&b)?;
    let disp = Some(jstr(&b, "name").trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| dname.clone());
    if !valid_name(&disp) {
        return Err(bad("invalid display name (a-z, 0-9, _ - .)", 400));
    }
    define_xml(hv, &xml).await.map_err(|e| bad(e, 500))?;
    c.audit("define", &format!("{}{dname}", c.t), &format!("XML imported{}", if clean.stripped { " (VNC passwd removed)" } else { "" }));
    notify("vm.define", json!({ "hv": hv.name, "vm": dname }));
    if let Some(d) = udb()
        && d.set_vm_name(&dname, &disp).is_err() {
            let _ = virsh(hv, &["undefine", &dname]).await;
            return Err(bad(format!("name '{disp}' already in use"), 409));
        }
    apply_owner(&dname, &own, "defined", Some(&c.ip));
    Ok(json(&json!({ "ok": true, "id": dname, "message": format!("VM '{disp}' defined from XML") })))
}

// ---------------------------------------------------------------- per VM

/// Sub-routes a "user" session may NOT use on its own VMs: config,
/// scheduling, migration, snapshots, quota, deletion, rename, meta, owner.
pub fn user_route_forbidden(rest: &str, method: &Method) -> bool {
    matches!(rest, "/config" | "/schedule" | "/migrate" | "/quota" | "/rename" | "/meta" | "/owner" | "/disks" | "/snapshots")
        || rest.starts_with("/disks/")
        || rest.starts_with("/snapshots/")
        || (rest.is_empty() && *method == Method::DELETE)
}

/// A guest account name usable in `ssh user@host` (POSIX-ish, root allowed:
/// it is the owner's machine).
pub fn valid_ssh_user(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && (b[0].is_ascii_lowercase() || b[0] == b'_')
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-' | b'.'))
}

fn require_admin(c: &Ctx) -> Result<(), ApiError> {
    if c.role == Role::Admin { Ok(()) } else { Err(bad("admin required", 403)) }
}

fn require_db() -> Result<&'static crate::db::Db, ApiError> {
    udb().ok_or_else(|| bad("accounts disabled", 503))
}

fn busy_check(hv: &Hv, vm: &str) -> Result<(), ApiError> {
    if storage::is_busy(hv, vm) { Err(bad(BUSY_MSG, 409)) } else { Ok(()) }
}

/// All digits: what virsh resolves as a running domain's ID before any name.
pub fn is_domain_id(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

async fn vm_routes(c: &Ctx, seg0: &str, rest: &str) -> Handled {
    let Some(input) = pct_decode(seg0).filter(|s| valid_name(s)) else { return Err(bad("invalid VM name", 400)) };
    let name = vm_id_of(&input);
    // virsh tries a numeric argument as a domain ID first: `/api/vms/3/stop`
    // (no VM named "3" in the panel) destroyed whatever domain had ID 3.
    // Domains KisaVM creates are uuids; a numeric display name was resolved
    // just above, so what is still numeric here is never ours.
    if is_domain_id(&name) {
        return Err(bad("VM not found (a numeric name is a libvirt domain ID)", 404));
    }
    let dname = vm_disp(&name);
    let t = format!("{}{dname}", c.t);
    let hv = &c.hv;
    let m = c.method.clone();

    if c.role == Role::User {
        let (Some(uid), Some(d)) = (c.user_id(), udb()) else { return Err(bad("user session required", 403)) };
        if d.vm_owner(&name)?.as_deref() != Some(uid) {
            return Err(bad("VM not assigned to this account", 403));
        }
        if user_route_forbidden(rest, &m) {
            return Err(bad("admin required", 403));
        }
    }

    match (rest, &m) {
        ("/quota", &Method::PUT) => {
            require_admin(c)?;
            let d = require_db()?;
            let b = c.json().await?;
            let q = check_quota(jnum(&b, "max"))?;
            d.set_vm_quota(&name, q)?;
            c.audit("quota", &t, &format!("max backups={q}"));
            done(&json!({ "ok": true, "quota": q }))
        }
        ("/rename", &Method::PUT) => {
            require_admin(c)?;
            let d = require_db()?;
            let b = c.json().await?;
            let display = if b.get("display").is_some_and(|v| !v.is_null()) { jstr(&b, "display") } else { jstr(&b, "name") }.trim().to_string();
            if !valid_name(&display) {
                return Err(bad("invalid name (a-z, 0-9, _ - .)", 400));
            }
            if d.resolve_vm_id(&display)?.is_some_and(|x| x != name) {
                return Err(bad(format!("name '{display}' already used"), 409));
            }
            if d.get_pending_by_display(&display)?.is_some() {
                return Err(bad(format!("name '{display}' reserved (pending setup)"), 409));
            }
            if display != name && display != dname && virsh(hv, &["dominfo", &display]).await.ok() {
                let _ = d.set_vm_name(&display, &display);
                return Err(bad(format!("name '{display}' already used"), 409));
            }
            if d.set_vm_name(&name, &display).is_err() {
                return Err(bad(format!("name '{display}' already used"), 409));
            }
            c.audit("rename", &t, &format!("-> {display}"));
            notify("vm.rename", json!({ "hv": hv.name, "vm": display, "from": dname }));
            done(&json!({ "ok": true, "id": name, "display": display }))
        }
        ("/meta", &Method::PUT) => {
            require_admin(c)?;
            let d = require_db()?;
            let b = c.json().await?;
            let description = check_vm_description(&jstr(&b, "description"))?;
            d.set_vm_meta(&name, &VmMetaPatch { description: Some(description.clone()), ..Default::default() })?;
            c.audit("meta", &t, if description.is_empty() { "(empty)" } else { &description });
            done(&json!({ "ok": true, "description": description }))
        }
        ("/ssh-user", &Method::PUT) => {
            // Guest account shown in the SSH command: the owner sets it once
            // (ISO installs), cloud images fill it at creation.
            if c.role == Role::Reader {
                return Err(bad("read-only key", 403));
            }
            let d = require_db()?;
            let b = c.json().await?;
            let user = jstr(&b, "sshUser").trim().to_string();
            if !user.is_empty() && !valid_ssh_user(&user) {
                return Err(bad("invalid user name (a-z, 0-9, _ . -, 1-32, starting with a letter or _)", 400));
            }
            d.set_vm_meta(&name, &VmMetaPatch { ssh_user: Some(user.clone()), ..Default::default() })?;
            c.audit("ssh-user", &t, if user.is_empty() { "(cleared)" } else { &user });
            done(&json!({ "ok": true, "sshUser": user }))
        }
        ("/owner", &Method::PUT) => {
            require_admin(c)?;
            let d = require_db()?;
            let b = c.json().await?;
            if jstr(&b, "owner").trim().is_empty() {
                // Ownership only: pool/meta/quota stay (D-2 - `unassign_vm`
                // purged them and later deletions hit the wrong pool).
                d.release_vm(&name)?;
                c.audit("assign", &t, "unassigned");
                return done(&json!({ "ok": true, "owner": Value::Null }));
            }
            let own = check_owner(&b)?;
            let Some((_, email)) = own.user.clone() else { return Err(bad("recipient account not found", 400)) };
            apply_owner(&name, &own, "reassigned", Some(&c.ip));
            done(&json!({ "ok": true, "owner": email }))
        }
        ("/disks", &Method::GET) | ("/disks/resize", &Method::POST) => {
            require_admin(c)?;
            let disks = inspect_file_disks(hv, &name).await.map_err(|e| bad(e, 500))?;
            if rest == "/disks" {
                return done(&json!({ "ok": true, "disks": disks }));
            }
            let b = c.json().await?;
            let disk = pick_disk(&disks, &jstr(&b, "target")).map_err(|e| bad(e, 400))?;
            let size = parse_disk_to_g(&jstr(&b, "size")).map_err(|e| bad(e, 400))?;
            let new_bytes = size_bytes(&size);
            if new_bytes <= disk.virtual_bytes {
                return Err(bad(format!("new size must exceed current virtual size ({}) - shrinking is unsupported", gib(disk.virtual_bytes)), 400));
            }
            let st = virsh(hv, &["domstate", &name]).await;
            let sl = st.out.to_lowercase();
            if st.ok() && (sl.contains("running") || sl.contains("paused")) {
                return Err(bad("shut down the VM first (offline grow only)", 400));
            }
            busy_check(hv, &name)?;
            if hv.remote {
                let (pool, vol) = (disk.pool.clone().unwrap_or_default(), disk.vol.clone().unwrap_or_default());
                let r = virsh(hv, &["vol-resize", "--pool", &pool, &vol, &size]).await;
                if !r.ok() {
                    return Err(bad(if r.err.is_empty() { "vol-resize failed (snapshots may block it - delete them first)".into() } else { r.err }, 500));
                }
                storage::refresh_pool(hv, &pool).await;
            } else {
                let r = run(&s(&["qemu-img", "resize", &disk.source, &size])).await;
                if !r.ok() {
                    return Err(bad(if r.err.is_empty() { "qemu-img resize failed".into() } else { r.err }, 500));
                }
            }
            c.audit("disk-resize", &t, &format!("{}: {} -> {}", disk.target, gib(disk.virtual_bytes), gib(new_bytes)));
            notify("vm.disk-resize", json!({ "hv": hv.name, "vm": dname, "target": disk.target, "from": disk.virtual_bytes, "to": new_bytes }));
            done(&json!({
                "ok": true,
                "target": disk.target,
                "oldBytes": disk.virtual_bytes,
                "newBytes": new_bytes,
                "message": format!("disk {} grown {} → {} - grow partitions/filesystems inside the guest yourself", disk.target, gib(disk.virtual_bytes), gib(new_bytes)),
            }))
        }
        ("/reinstall", &Method::POST) => reinstall(c, &name, &dname).await.map(Some),
        ("/public-ip", &Method::GET | &Method::POST | &Method::DELETE) => crate::routes::pubip::vm_route(c, &name).await,
        ("/action", &Method::POST) => {
            let b = c.json().await?;
            let action = jstr(&b, "action");
            if !ACTIONS.contains(&action.as_str()) {
                return Err(bad("unknown action (start, shutdown, reboot, destroy, suspend, resume, autostart, noautostart)", 400));
            }
            if c.role == Role::User && matches!(action.as_str(), "destroy" | "autostart" | "noautostart") {
                return Err(bad("admin required", 403));
            }
            if matches!(action.as_str(), "start" | "resume" | "reboot") {
                busy_check(hv, &name)?;
            }
            let args: Vec<&str> = match action.as_str() {
                "noautostart" => vec!["autostart", "--disable", &name],
                a => vec![a, &name],
            };
            let r = virsh(hv, &args).await;
            if !r.ok() {
                c.audit("action", &t, &format!("{action} failed: {}", r.err));
                return Err(bad(if r.err.is_empty() { format!("{action} failed") } else { r.err }, 500));
            }
            // shutdown/reboot only send the guest an ACPI request it may
            // ignore (no agent, GRUB, Windows asking): the audit said done.
            let requested = matches!(action.as_str(), "shutdown" | "reboot");
            c.audit("action", &t, &if requested { format!("{action} requested (ACPI, the guest may ignore it)") } else { action.clone() });
            notify("vm.action", json!({ "hv": hv.name, "vm": dname, "action": action, "requested": requested }));
            done(&json!({ "ok": true, "message": if requested { format!("{action} requested -> {dname} (the guest decides)") } else { format!("{action} -> {dname}") } }))
        }
        ("/config", &Method::POST) => {
            let b = c.json().await?;
            let mut errs: Vec<String> = Vec::new();
            let mut applied: Vec<String> = Vec::new();
            if b.get("cpu").is_some() {
                let n = check_cpu(&b)?;
                let ns = n.to_string();
                // The domain's vCPU maximum caps `setvcpus --count` (a VM
                // created with N vCPUs has maximum N): move the maximum first,
                // like setmaxmem before setmem. Lowering it lowers the count too.
                let mut r = virsh(hv, &["setvcpus", &name, "--config", "--maximum", "--count", &ns]).await;
                if r.ok() {
                    r = virsh(hv, &["setvcpus", &name, "--config", "--count", &ns]).await;
                }
                if r.ok() { applied.push(format!("{n} CPU")) } else { errs.push(format!("cpu: {}", r.err)) }
            }
            if b.get("memory").is_some() {
                let mib = parse_mem_to_mib(&jstr(&b, "memory")).map_err(|e| bad(e, 400))?;
                let kib = (mib * 1024).to_string();
                let mut r = virsh(hv, &["setmaxmem", &name, "--config", &kib]).await;
                if r.ok() {
                    r = virsh(hv, &["setmem", &name, "--config", &kib]).await;
                }
                if r.ok() { applied.push(format!("{mib} MiB")) } else { errs.push(format!("mem: {}", r.err)) }
            }
            if applied.is_empty() && !errs.is_empty() {
                return Err(bad(errs.join("; "), 500));
            }
            c.audit("config", &t, &applied.join(", "));
            notify("vm.config", json!({ "hv": hv.name, "vm": dname, "applied": applied }));
            let msg = if applied.is_empty() { "nothing to change".to_string() } else { applied.join(", ") };
            done(&json!({ "ok": errs.is_empty(), "message": msg, "warnings": errs }))
        }
        ("/stats", &Method::GET) => {
            let a1 = ["domstats", name.as_str(), "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"];
            let a2 = ["dommemstat", name.as_str()];
            let (ds, mm) = tokio::join!(virsh(hv, &a1), virsh(hv, &a2));
            if !ds.ok() {
                return Err(bad(if ds.err.is_empty() { "domstats failed".into() } else { ds.err }, 500));
            }
            let st = parse_domstats(&ds.out);
            crate::metrics::ensure_guest_mem_stats(hv, &name, &st);
            done(&json!({ "ok": true, "t": now_ms(), "stats": st, "mem": parse_dommemstat(&mm.out) }))
        }
        ("/console", &Method::POST) => console(c, &name, &t).await.map(Some),
        ("/stats-ticket", &Method::POST) => {
            let ticket = tickets::STATS.issue(VmTicket { name: name.clone(), hv: hv.name.clone(), grant: Grant::of(c.role, c.user_id(), &name) }, 60_000);
            done(&json!({ "ok": true, "ticket": ticket, "path": format!("/ws/stats?name={}&ticket={ticket}", enc_component(&name)) }))
        }
        ("/serial-ticket", &Method::POST) => {
            let ticket = tickets::SERIAL.issue(VmTicket { name: name.clone(), hv: hv.name.clone(), grant: Grant::of(c.role, c.user_id(), &name) }, 60_000);
            c.audit("serial", &t, "serial console ticket");
            done(&json!({ "ok": true, "ticket": ticket, "path": format!("/ws/serial?name={}&ticket={ticket}", enc_component(&name)) }))
        }
        ("/history", &Method::GET) => {
            let span = history_span_ms(c.q("range").unwrap_or("live"));
            Ok(Some(crate::error::json(&crate::metrics::vm_history(&hv.name, &name, now_ms() - span)?)))
        }
        ("/schedule", &Method::GET) => done(&json!({ "ok": true, "schedules": scheduler::vm_schedules(&hv.name, &name) })),
        ("/schedule", &Method::PUT) => {
            let b = c.json().await?;
            let Some(list) = b.get("schedules").and_then(|v| v.as_array()) else { return Err(bad("'schedules' field required (array)", 400)) };
            let clean = clean_schedules(list).map_err(|e| bad(e, 400))?;
            let (hn, vm, cl) = (hv.name.clone(), name.clone(), clean.clone());
            scheduler::update_schedules(move |all| {
                all.entry(hn).or_default().insert(vm, cl);
            })
            .map_err(|e| bad(format!("write failed: {e}"), 500))?;
            c.audit("schedule", &t, &format!("{} schedule(s)", clean.len()));
            notify("vm.schedule", json!({ "hv": hv.name, "vm": dname, "count": clean.len() }));
            done(&json!({ "ok": true, "schedules": clean }))
        }
        ("/xml", &Method::GET) => {
            let r = virsh(hv, &["dumpxml", &name]).await;
            if !r.ok() {
                return Err(bad(if r.err.is_empty() { "dumpxml failed".into() } else { r.err }, 500));
            }
            done(&json!({ "ok": true, "xml": r.out }))
        }
        ("/migrate", &Method::POST) => {
            let b = c.json().await?;
            let dest = if b.get("dest").is_some_and(|v| !v.is_null()) { jstr(&b, "dest") } else { cfg().migrate_dest.clone() }.trim().to_string();
            check_migrate_dest(&dest).map_err(|e| bad(e, 400))?;
            if let Some(ip) = udb().and_then(|d| d.public_ip_of_vm(&name).ok().flatten()) {
                return Err(bad(format!("migration refused: the VM has the public IP {} on this node's edge network - release it first", ip.address), 409));
            }
            // Disk volume from libvirt (by path); else the pool recorded at
            // creation (never a guessed "default").
            let located = match storage::main_disk_path(hv, &name).await {
                Ok(p) => storage::vol_of_path(hv, &p).await.ok(),
                Err(_) => None,
            };
            let located = located.or_else(|| udb().and_then(|d| d.vm_pool_row(&name).ok().flatten()).map(|p| (p, format!("{name}.qcow2"))));
            let backed = match located {
                Some((p, v)) => storage::vol_has_backing(hv, &p, &v).await,
                None => false,
            };
            if backed {
                return Err(bad("migration refused: cloud-init overlay disk (full copy required - qemu-img convert, see CLOUD-INIT.md §4)", 400));
            }
            let guard = storage::try_busy(hv, &name).ok_or_else(|| bad(BUSY_MSG, 409))?;
            let id = crate::jobs::new_job(&format!("migration {dname} → {dest}"));
            c.audit("migrate", &t, &dest);
            notify("vm.migrated", json!({ "hv": hv.name, "vm": dname, "dest": dest, "queued": true }));
            let (hv2, name2, dname2, t2, id2, dest2) = (hv.clone(), name.clone(), dname.clone(), t.clone(), id.clone(), dest.clone());
            tokio::spawn(async move {
                let _guard = guard;
                let r = virsh(&hv2, &["migrate", "--live", "--persistent", "--undefinesource", &name2, &dest2]).await;
                let err = if r.ok() { String::new() } else if r.err.is_empty() { "migration failed".into() } else { r.err.clone() };
                crate::jobs::finish_with(&id2, r.ok(), err.clone(), Some(json!({ "dest": dest2 })));
                crate::audit::audit("migrate", &t2, &format!("{dest2} -> {}", if r.ok() { "ok" } else { &err }), None);
                notify("vm.migrated", json!({ "hv": hv2.name, "vm": dname2, "dest": dest2, "ok": r.ok(), "error": err }));
            });
            done(&json!({ "ok": true, "job": id, "message": format!("migration of '{dname}' started (job {id})") }))
        }
        ("/backups", &Method::GET) => {
            let rows = storage::list_backups(hv, &name).await.map_err(|e| bad(format!("backups unavailable: {e}"), 502))?;
            done(&json!({ "ok": true, "backups": rows }))
        }
        ("/backups", &Method::POST) => {
            // Guard first: two concurrent requests can no longer both pass
            // the quota check.
            let guard = storage::try_busy(hv, &name).ok_or_else(|| bad(BUSY_MSG, 409))?;
            if c.role == Role::User {
                let q = require_db()?.vm_quota(&name)?;
                let n = storage::list_backups(hv, &name).await.map_err(|e| bad(format!("backups unavailable: {e}"), 502))?.len() as i64;
                if n >= q {
                    return Err(bad(format!("backup quota reached ({n}/{q}) - ask an admin"), 403));
                }
            }
            let id = crate::jobs::new_job(&format!("backup {dname}"));
            c.audit("backup", &t, "requested");
            notify("vm.backup", json!({ "hv": hv.name, "vm": dname, "queued": true }));
            tokio::spawn(storage::run_backup(hv.clone(), name.clone(), id.clone(), cfg().backup_keep, guard));
            done(&json!({ "ok": true, "job": id, "message": format!("backup of '{dname}' started (job {id})") }))
        }
        _ if rest.starts_with("/backups/") => backup_file_routes(c, &name, &dname, &t, &rest["/backups/".len()..]).await,
        ("/snapshots", &Method::GET) => {
            let r = virsh(hv, &["snapshot-list", &name]).await;
            if !r.ok() {
                return Err(bad(if r.err.is_empty() { "snapshot-list failed".into() } else { r.err }, 500));
            }
            done(&json!({ "ok": true, "snapshots": parse_snapshot_list(&r.out) }))
        }
        ("/snapshots", &Method::POST) => {
            let b = c.json().await?;
            let snap = jstr(&b, "name");
            if !valid_name(&snap) {
                return Err(bad("invalid snapshot name (a-z, 0-9, _ - .)", 400));
            }
            let desc = jstr(&b, "description");
            let mut args: Vec<&str> = vec!["snapshot-create-as", &name, &snap, "--atomic"];
            if !desc.is_empty() {
                args.extend(["--description", &desc]);
            }
            if b.get("diskOnly") != Some(&Value::Bool(false)) {
                args.push("--disk-only");
            }
            let r = virsh(hv, &args).await;
            if !r.ok() {
                return Err(bad(if r.err.is_empty() { "cannot create snapshot".into() } else { r.err }, 500));
            }
            let chk = virsh(hv, &["snapshot-info", &name, &snap]).await;
            if !chk.ok() {
                return Err(bad(format!("snapshot created but unreadable: {}", if chk.err.is_empty() { "cannot verify" } else { &chk.err }), 500));
            }
            c.audit("snapshot", &t, &snap);
            notify("vm.snapshot", json!({ "hv": hv.name, "vm": dname, "snapshot": snap }));
            done(&json!({ "ok": true, "message": format!("snapshot '{snap}' created") }))
        }
        _ if rest.starts_with("/snapshots/") => {
            let parts: Vec<&str> = rest["/snapshots/".len()..].split('/').collect();
            let snap = pct_decode(parts[0]).filter(|s| valid_name(s)).ok_or_else(|| bad("invalid snapshot name", 400))?;
            match (parts.get(1).copied(), &m) {
                (Some("revert"), &Method::POST) => {
                    let guard = storage::try_busy(hv, &name).ok_or_else(|| bad(BUSY_MSG, 409))?;
                    let id = crate::jobs::new_job(&format!("revert {dname}@{snap}"));
                    c.audit("revert", &t, &format!("{snap} (requested)"));
                    notify("vm.reverted", json!({ "hv": hv.name, "vm": dname, "snapshot": snap, "queued": true }));
                    tokio::spawn(storage::run_snapshot_revert(hv.clone(), name.clone(), snap.clone(), id.clone(), guard));
                    done(&json!({ "ok": true, "job": id, "message": format!("restore of '{dname}' to '{snap}' started (job {id})") }))
                }
                (None, &Method::DELETE) => {
                    let r = virsh(hv, &["snapshot-delete", &name, &snap]).await;
                    if !r.ok() {
                        return Err(bad(if r.err.is_empty() { "delete failed".into() } else { r.err }, 500));
                    }
                    c.audit("snapshot-delete", &t, &snap);
                    done(&json!({ "ok": true, "message": format!("snapshot '{snap}' deleted") }))
                }
                _ => Ok(None),
            }
        }
        ("", &Method::DELETE) => delete_vm(c, &name, &dname, &t).await.map(Some),
        _ => Ok(None),
    }
}

async fn backup_file_routes(c: &Ctx, name: &str, dname: &str, t: &str, tail: &str) -> Handled {
    let (seg, sub) = match tail.find('/') {
        Some(i) => (&tail[..i], &tail[i..]),
        None => (tail, ""),
    };
    let file = pct_decode(seg).unwrap_or_default();
    if !storage::valid_backup_file(&file) {
        return Err(bad("invalid backup name", 400));
    }
    // the TS accepted ANY file of BACKUP_DIR here: a "user"
    // account could restore another VM's backup onto its own VM (reading
    // that VM's disk) or delete other VMs' backups.
    if !storage::backup_belongs(name, &file) {
        return Err(bad("backup not found for this VM", 404));
    }
    let hv = &c.hv;
    match (sub, &c.method) {
        ("/restore", &Method::POST) => {
            let guard = storage::try_busy(hv, name).ok_or_else(|| bad(BUSY_MSG, 409))?;
            let id = crate::jobs::new_job(&format!("restore {dname}@{file}"));
            c.audit("restore", t, &file);
            notify("vm.restored", json!({ "hv": hv.name, "vm": dname, "file": file, "queued": true }));
            tokio::spawn(storage::run_restore(hv.clone(), name.to_string(), file.clone(), id.clone(), guard));
            done(&json!({ "ok": true, "job": id, "message": format!("restore started (job {id})") }))
        }
        ("", &Method::DELETE) => {
            if storage::is_busy(hv, name) {
                return Err(bad(BUSY_MSG, 409));
            }
            storage::delete_backup(hv, name, &file).await.map_err(|e| bad(e, 500))?;
            c.audit("backup-delete", t, &file);
            notify("vm.backup", json!({ "hv": hv.name, "vm": dname, "file": file, "deleted": true }));
            done(&json!({ "ok": true, "message": format!("backup '{file}' deleted") }))
        }
        _ => Ok(None),
    }
}

/// Cloud-init seeds attached to a domain (`<uuid>-seed.iso` cdroms) + the
/// historic guess (first writable ISO dir). The TS only used the guess,
/// which misses the seed when REMOTE_ISO_DIRS changed since creation.
async fn seed_paths(hv: &Hv, name: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let blk = virsh(hv, &["domblklist", name, "--details"]).await;
    let suffix = format!("/{name}-seed.iso");
    for d in parse_domblklist(&blk.out) {
        if d.source.ends_with(&suffix) {
            out.push(d.source);
        }
    }
    let guess = if hv.remote { remote_writable_iso_dir(hv).await.ok().map(|d| format!("{d}{suffix}")) } else { Some(format!("{}{suffix}", cfg().iso_dir)) };
    if let Some(g) = guess.filter(|g| !out.contains(g)) {
        out.push(g);
    }
    out
}

async fn rm_on(hv: &Hv, path: &str) {
    if hv.remote {
        let _ = ssh_run(hv, &["rm", "-f", path]).await;
    } else {
        let _ = run(&s(&["rm", "-f", path])).await;
    }
}

async fn delete_vm(c: &Ctx, name: &str, dname: &str, t: &str) -> Result<Response, ApiError> {
    let hv = &c.hv;
    let _guard = storage::try_busy(hv, name).ok_or_else(|| bad(BUSY_MSG, 409))?;
    let del_storage = c.q("deleteStorage") != Some("false");
    let seeds = if del_storage { seed_paths(hv, name).await } else { vec![] };
    let pools = if del_storage { storage::vm_volume_pools(hv, name).await } else { vec![] };
    let _ = virsh(hv, &["destroy", name]).await;
    let mut warnings: Vec<String> = Vec::new();
    // Undefine FIRST: if it fails, no disk has been deleted. Snapshot
    // metadata always goes with the domain (libvirt refuses to undefine a
    // domain that has snapshots, which left the VM destroyed but defined).
    let r = virsh(hv, &["undefine", name, "--nvram", "--snapshots-metadata"]).await;
    if !r.ok() {
        return Err(bad(if r.err.is_empty() { "undefine failed".into() } else { r.err }, 500));
    }
    if del_storage {
        warnings.extend(storage::delete_vm_volumes(hv, name, &pools).await);
    }
    for sp in &seeds {
        rm_on(hv, sp).await;
    }
    warnings.extend(crate::routes::pubip::on_vm_deleted(name).await);
    c.audit("delete", t, if del_storage { "+disk" } else { "" });
    notify("vm.deleted", json!({ "vm": dname }));
    if let Some(d) = udb() {
        let _ = d.unassign_vm(name);
        let _ = d.delete_vm_name(name);
    }
    scheduler::remove_vm_schedules(&hv.name, name);
    Ok(json(&json!({ "ok": true, "message": format!("VM '{dname}' deleted"), "warnings": warnings })))
}

async fn reinstall(c: &Ctx, name: &str, dname: &str) -> Result<Response, ApiError> {
    if c.role != Role::Admin && !c.is_user_session {
        return Err(bad("admin required", 403));
    }
    let d = require_db()?;
    let hv = &c.hv;
    let _guard = storage::try_busy(hv, name).ok_or_else(|| bad(BUSY_MSG, 409))?;
    let info = virsh(hv, &["dominfo", name]).await;
    if !info.ok() {
        return Err(bad("unknown VM", 404));
    }
    let di = parse_dominfo(&info.out);
    let vcpus = di.get("CPU(s)").and_then(|v| v.parse::<i64>().ok()).filter(|n| *n > 0).unwrap_or(1);
    let max_kib = di.get("Max memory").and_then(|v| v.split(' ').next()).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    let mem = Some((max_kib / 1024.0).round() as i64).filter(|m| *m > 0).unwrap_or(512);
    let disks = inspect_file_disks(hv, name).await.map_err(|e| bad(e, 500))?;
    let primary = disks.first().cloned().ok_or_else(|| bad("no file disk found", 400))?;
    let disk = ((primary.virtual_bytes as f64 / 1024f64.powi(3)).round() as i64).max(1);
    let owner = d.vm_owner(name)?.unwrap_or_default();
    let quota = d.vm_quota(name)?;
    let meta = d.get_vm_meta(name).unwrap_or_default();
    if d.get_pending_by_display(dname)?.is_some() {
        return Err(bad(format!("name '{dname}' already reserved (pending setup)"), 409));
    }
    // Networks + MACs (and the public IP) survive the reinstall: read them
    // before anything is destroyed (a public IP that cannot be kept refuses).
    let net = reinstall_net_of(d, hv, name).await?;
    let seeds = seed_paths(hv, name).await;
    let pools = storage::vm_volume_pools(hv, name).await;
    let _ = virsh(hv, &["destroy", name]).await;
    if hv.remote {
        if let (Some(vol), Some(pool)) = (&primary.vol, &primary.pool) {
            let _ = virsh(hv, &["vol-delete", vol, "--pool", pool]).await;
        }
    } else {
        rm_on(hv, &primary.source).await;
    }
    for sp in &seeds {
        rm_on(hv, sp).await;
    }
    let un = virsh(hv, &["undefine", name, "--nvram", "--snapshots-metadata"]).await;
    if !un.ok() {
        return Err(bad(if un.err.is_empty() { "undefine failed".into() } else { un.err }, 500));
    }
    // The primary disk was the active layer: with a snapshot that is an
    // overlay, and its base (plus older overlays) would leak.
    if hv.remote {
        for w in storage::delete_vm_volumes(hv, name, &pools).await {
            c.audit("reinstall", name, &w);
        }
    }
    let _ = d.unassign_vm(name);
    let _ = d.delete_vm_name(name);
    scheduler::remove_vm_schedules(&hv.name, name);
    // From here the domain is gone: a public IP it kept must not stay bound
    // to nothing if no reservation is made (released like on a delete).
    let had_ip = net.as_ref().is_some_and(|n| n.public_ip.is_some());
    let gone = |e: ApiError| async move {
        if had_ip {
            crate::routes::pubip::on_vm_deleted(name).await;
        }
        e
    };
    if d.resolve_vm_id(dname)?.is_some() {
        return Err(gone(bad(format!("name '{dname}' already used"), 409)).await);
    }
    let pid = uuid_v4();
    let pool = primary.pool.clone().unwrap_or_else(|| meta.pool.clone());
    let row = NewPendingVm {
        id: pid.clone(),
        display: dname.to_string(),
        description: meta.description.clone(),
        expires_at: meta.expires_at.clone(),
        owner: owner.clone(),
        cpu: vcpus,
        mem,
        disk,
        pool,
        quota: Some(quota),
        reinstall_net: net.clone(),
    };
    if d.create_pending(&row).is_err() {
        return Err(gone(bad(format!("name '{dname}' already reserved (pending setup)"), 409)).await);
    }
    let specs = format!("{vcpus}c/{mem}M/{disk}G");
    let t = format!("{}{dname}", c.t);
    if let Some(u) = (!owner.is_empty()).then(|| d.get_user_by_id(&owner).ok().flatten()).flatten()
        && let Err(e) = send_pending_mail(&u.email, dname, &specs, &pid).await {
            c.audit("reinstall", &t, &format!("setup mail failed: {e}"));
        }
    let kept = match &net {
        Some(n) => format!(
            ", NICs kept: {}{}",
            if n.nics.is_empty() { "none".to_string() } else { n.nics.iter().map(|x| format!("{} {}", x.source, x.mac)).collect::<Vec<_>>().join(", ") },
            n.public_ip.as_ref().map(|p| format!(", public IP {} kept", p.address)).unwrap_or_default()
        ),
        None => ", NIC on default".to_string(),
    };
    c.audit("reinstall", &t, &format!("destroyed, pending setup reserved ({specs}{kept})"));
    notify("vm.reinstall", json!({ "hv": hv.name, "vm": dname, "pending": pid }));
    Ok(json(&json!({
        "ok": true,
        "pending": pid,
        "setupUrl": format!("{}/#/setup/{pid}", cfg().app_url),
        "publicIp": net.as_ref().and_then(|n| n.public_ip.as_ref()).map(|p| p.address.clone()),
        "message": format!("VM '{dname}' destroyed - reinstall pending, configure the software"),
    })))
}

async fn console(c: &Ctx, name: &str, t: &str) -> Result<Response, ApiError> {
    let conf = cfg();
    if conf.novnc_dir.is_empty() {
        return Err(bad("console disabled (empty NOVNC_DIR)", 404));
    }
    let hv = &c.hv;
    let cb = c.json().await.unwrap_or_else(|_| json!({}));
    let xml = virsh(hv, &["dumpxml", name]).await;
    if !xml.ok() {
        return Err(bad(if xml.err.is_empty() { "dumpxml failed".into() } else { xml.err }, 500));
    }
    let (_, g) = ensure_no_vnc_passwd(hv, name, &xml.out, Some(&c.ip)).await.map_err(|e| bad(e, 500))?;
    let mut g = g.ok_or_else(|| bad("no graphical console on this VM", 400))?;
    if g.kind != "vnc" && g.kind != "spice" {
        return Err(bad(format!("console {} not supported", g.kind), 400));
    }
    if g.port <= 0 {
        let st = virsh(hv, &["domstate", name]).await;
        if !(st.ok() && st.out.trim().to_lowercase().starts_with("running")) {
            return Err(bad("start the VM first (no graphical console while stopped)", 400));
        }
        for _ in 0..4 {
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            let fresh = virsh(hv, &["dumpxml", name]).await;
            if !fresh.ok() {
                break;
            }
            if let Some(gf) = parse_graphics(&fresh.out).filter(|gf| gf.port > 0) {
                g = gf;
                break;
            }
        }
        if g.port <= 0 {
            return Err(bad("graphical console not ready yet - retry in a few seconds", 400));
        }
    }
    // The console is reached from the node itself (ssh -W) on a remote node:
    // a wildcard listen is then the node's loopback, and a 127.0.0.1 listen
    // (the default now) works instead of dialing the panel's own loopback.
    let host = console_host(&g.listen);
    let port = u16::try_from(g.port).map_err(|_| bad("invalid console port", 500))?;
    let view_only = jbool(&cb, "viewOnly");
    if view_only && g.kind != "vnc" {
        return Err(bad("view-only is enforced for VNC consoles only", 400));
    }
    let ttl = if view_only { 600_000 } else { CONSOLE_TOKEN_TTL_MS };
    let via = hv.remote.then(|| hv.clone());
    let grant = Grant::of(c.role, c.user_id(), name);
    let token = tickets::CONSOLE.issue(ConsoleTarget { host, port, via, view_only, grant }, ttl);
    let base = if conf.console_url_base.is_empty() { format!("http://{}:{}", conf.host, conf.port) } else { conf.console_url_base.clone() };
    let url = console_url(base.trim_end_matches('/'), &g.kind, &token, view_only).ok_or_else(|| bad("invalid CONSOLE_URL_BASE", 500))?;
    c.audit("console", t, &format!("{}{}", g.kind, if view_only { " view-only" } else { "" }));
    Ok(json(&json!({ "ok": true, "url": url, "client": g.kind, "viewOnly": view_only, "expiresIn": ttl / 1000 })))
}

/// Address of a VNC/SPICE listener as seen from its own host: a wildcard
/// (or empty) listen is that host's loopback.
pub fn console_host(listen: &str) -> String {
    let l = listen.trim();
    if l.is_empty() || matches!(l, "0.0.0.0" | "::" | "[::]") { "127.0.0.1".into() } else { l.to_string() }
}

/// noVNC / SPICE page URL. noVNC does NOT forward the page query to the WS
/// handshake: the token travels INSIDE `path` (→ /websockify?token=…).
pub fn console_url(base: &str, kind: &str, token: &str, view_only: bool) -> Option<String> {
    let u = reqwest::Url::parse(base).ok()?;
    let https = u.scheme() == "https";
    let port = u.port().map(|p| p.to_string()).unwrap_or_else(|| if https { "443".into() } else { "80".into() });
    let host = u.host_str()?;
    let vnc = kind == "vnc";
    let page = if vnc { "/console/vnc.html" } else { "/spice/console.html" };
    let path_q = if vnc { format!("websockify?token={token}") } else { "websockify".into() };
    let tok_q = if vnc { String::new() } else { format!("&token={token}") };
    let vo_q = if vnc && view_only { "&view_only=true" } else { "" };
    let resize_q = if vnc { "&resize=scale" } else { "" };
    Some(format!(
        "{base}{page}?host={}&port={port}&path={path_q}{tok_q}{vo_q}&encrypt={https}&autoconnect=true&reconnect=true{resize_q}",
        enc_component(host)
    ))
}

/// JS `encodeURIComponent`.
pub fn enc_component(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

// ---------------------------------------------------------------- disks

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileDisk {
    pub target: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool: Option<String>,
    pub virtual_bytes: u64,
    pub disk_bytes: u64,
}

/// File-backed disks with live sizes (remote: vol-info, local: qemu-img info).
async fn inspect_file_disks(hv: &Hv, name: &str) -> Result<Vec<FileDisk>, String> {
    let blk = virsh(hv, &["domblklist", name, "--details"]).await;
    if !blk.ok() {
        return Err(if blk.err.is_empty() { "domblklist failed".into() } else { blk.err });
    }
    let mut out = Vec::new();
    for d in parse_domblklist(&blk.out).into_iter().filter(|x| x.kind == "file" && x.device == "disk") {
        if hv.remote {
            // The pool of each disk comes from libvirt (by path), never from a
            // guessed "default": VMs created outside the panel have no pool
            // row, and a snapshot overlay may sit in another pool.
            let (pool, vol) = storage::vol_of_path(hv, &d.source).await?;
            let vi = virsh(hv, &["vol-info", "--pool", &pool, &vol]).await;
            if !vi.ok() {
                return Err(if vi.err.is_empty() { format!("vol-info failed for {vol}") } else { vi.err });
            }
            let u = parse_pool_info(&vi.out).ok_or_else(|| format!("vol-info unreadable for {vol}"))?;
            out.push(FileDisk { target: d.target, source: d.source, vol: Some(vol), pool: Some(pool), virtual_bytes: u.capacity, disk_bytes: u.allocation });
        } else {
            let qi = run(&s(&["qemu-img", "info", &d.source])).await;
            if !qi.ok() {
                return Err(if qi.err.is_empty() { format!("qemu-img info failed for {}", d.source) } else { qi.err });
            }
            let i = parse_qemu_img_info(&qi.out).ok_or_else(|| format!("qemu-img info unreadable for {}", d.source))?;
            out.push(FileDisk { target: d.target, source: d.source, vol: None, pool: None, virtual_bytes: i.virtual_bytes, disk_bytes: i.disk_bytes });
        }
    }
    Ok(out)
}

/// Disk to resize. the TS fell back to the FIRST disk when the
/// requested target did not exist (`find(...) ?? disks[0]`): a typo in
/// `target` ("vdc" for "vdb") silently grew the system disk instead.
pub fn pick_disk<'a>(disks: &'a [FileDisk], target: &str) -> Result<&'a FileDisk, String> {
    if target.is_empty() {
        return disks.first().ok_or_else(|| "no file disk found".to_string());
    }
    disks.iter().find(|d| d.target == target).ok_or_else(|| format!("no file disk '{target}' on this VM"))
}

fn gib(b: u64) -> String {
    let g = b as f64 / 1024f64.powi(3);
    if b >= 10 * 1024u64.pow(3) { format!("{g:.0} GiB") } else { format!("{g:.1} GiB") }
}

// ---------------------------------------------------------------- misc helpers


pub fn history_span_ms(range: &str) -> i64 {
    match range {
        "7d" => 7 * 86_400_000,
        "24h" => 86_400_000,
        "1h" => 3_600_000,
        _ => 15 * 60_000,
    }
}

/// Keep at most ~`max` points (every n-th).
#[cfg(test)]
pub fn downsample<T>(all: Vec<T>, max: usize) -> Vec<T> {
    let stride = all.len().div_ceil(max).max(1);
    all.into_iter().enumerate().filter(|(i, _)| i % stride == 0).map(|(_, v)| v).collect()
}

/// Migration destination: a libvirt URI. the TS only rejected
/// whitespace, so `dest = "--desturi=…"`/`"--xml=/path"` reached virsh as
/// an OPTION (argument injection into `virsh migrate`).
pub fn check_migrate_dest(dest: &str) -> Result<(), &'static str> {
    let bad_msg = "invalid destination (see MIGRATE_DEST)";
    if dest.is_empty() || dest.len() > 256 || dest.chars().any(|c| c.is_whitespace() || c.is_control()) || dest.starts_with('-') {
        return Err(bad_msg);
    }
    let Some((scheme, rest)) = dest.split_once("://") else { return Err(bad_msg) };
    if scheme.is_empty() || !scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+') || rest.is_empty() {
        return Err(bad_msg);
    }
    Ok(())
}

fn hhmm_ok(at: &str) -> bool {
    let b = at.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && at[..2].parse::<u32>().is_ok_and(|h| h < 24)
        && at[3..].parse::<u32>().is_ok_and(|m| m < 60)
        && b.iter().enumerate().all(|(i, c)| i == 2 || c.is_ascii_digit())
}

/// Validate `PUT /schedule` entries (same rules/messages as the TS).
pub fn clean_schedules(list: &[Value]) -> Result<Vec<ScheduleEntry>, &'static str> {
    let mut out = Vec::new();
    for e in list {
        if !e.is_object() {
            return Err("invalid entry");
        }
        let action = jstr(e, "action");
        let at = jstr(e, "at");
        let days: Vec<i64> = e
            .get("days")
            .and_then(|d| d.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|d| match d {
                        Value::Number(n) => n.as_f64(),
                        Value::String(s) => s.trim().parse::<f64>().ok(),
                        _ => None,
                    })
                    .filter(|f| f.fract() == 0.0 && (0.0..=6.0).contains(f))
                    .map(|f| f as i64)
                    .collect()
            })
            .unwrap_or_default();
        if !crate::parse::SCHED_ACTIONS.contains(&action.as_str()) {
            return Err("invalid action (start|shutdown|reboot|snapshot|backup)");
        }
        if !hhmm_ok(&at) {
            return Err("invalid time (HH:MM)");
        }
        if days.is_empty() {
            return Err("days required (0=Sun … 6=Sat)");
        }
        let keep = match e.get("keep") {
            None => match action.as_str() {
                "snapshot" => Some(7),
                "backup" => Some(3),
                _ => None,
            },
            Some(_) => match jnum(e, "keep") {
                Some(k) if k.fract() == 0.0 && (1.0..=30.0).contains(&k) => Some(k as u32),
                _ => return Err("invalid keep (1-30)"),
            },
        };
        let id = jstr(e, "id");
        let id = if !id.is_empty() && id.len() <= 32 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') { id } else { crate::jobs::short_id()[..8].to_string() };
        out.push(ScheduleEntry { id, action, at, days, enabled: e.get("enabled") != Some(&Value::Bool(false)), keep });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn numeric_names_are_domain_ids() {
        assert!(is_domain_id("3") && is_domain_id("0042"));
        assert!(!is_domain_id("") && !is_domain_id("web-3") && !is_domain_id("0b9e4c1a-0000-4000-8000-000000000001"));
    }

    use super::*;

    #[test]
    fn ssh_user_names() {
        for ok in ["root", "anais", "_svc", "web-admin", "a.b", "user1"] {
            assert!(valid_ssh_user(ok), "{ok}");
        }
        for no in ["", "Root", "1user", "-x", "a b", "a;b", "a@b", "x$(id)", &"a".repeat(33)] {
            assert!(!valid_ssh_user(no), "{no}");
        }
    }

    #[test]
    fn user_scope_on_own_vm() {
        for r in ["/config", "/schedule", "/migrate", "/quota", "/rename", "/meta", "/owner", "/disks", "/disks/resize", "/snapshots", "/snapshots/a/revert"] {
            assert!(user_route_forbidden(r, &Method::POST), "{r}");
            assert!(user_route_forbidden(r, &Method::GET), "{r}");
        }
        assert!(user_route_forbidden("", &Method::DELETE));
        for r in ["/action", "/console", "/stats", "/stats-ticket", "/serial-ticket", "/backups", "/backups/x.qcow2/restore", "/reinstall", "/xml", "/history"] {
            assert!(!user_route_forbidden(r, &Method::POST), "{r}");
        }
    }

    fn fd(t: &str, vb: u64) -> FileDisk {
        FileDisk { target: t.into(), source: format!("/img/{t}.qcow2"), vol: None, pool: None, virtual_bytes: vb, disk_bytes: 0 }
    }

    #[test]
    fn resize_target_must_exist() {
        let d = vec![fd("vda", 1), fd("vdb", 2)];
        assert_eq!(pick_disk(&d, "vdb").unwrap().target, "vdb");
        assert_eq!(pick_disk(&d, "").unwrap().target, "vda");
        assert!(pick_disk(&d, "vdc").is_err(), "no silent fallback to vda");
        assert!(pick_disk(&[], "").is_err());
    }

    #[test]
    fn migrate_destinations() {
        assert!(check_migrate_dest("qemu+ssh://root@hv2/system").is_ok());
        assert!(check_migrate_dest("qemu+tls://hv2.lan/system").is_ok());
        for bad in ["", "--desturi=qemu:///system", "-x", "hv2", "qemu+ssh://", "a b://x", "qemu+ssh://h/system --xml=/etc/x", "://x"] {
            assert!(check_migrate_dest(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn schedule_validation() {
        let ok = clean_schedules(&[json!({"action":"snapshot","at":"02:30","days":[0,"6",7,1.5]})]).unwrap();
        assert_eq!(ok[0].days, vec![0, 6]);
        assert_eq!(ok[0].keep, Some(7));
        assert!(ok[0].enabled);
        assert_eq!(ok[0].id.len(), 8);
        let b = clean_schedules(&[json!({"id":"keep-me","action":"backup","at":"23:59","days":[1],"enabled":false,"keep":"5"})]).unwrap();
        assert_eq!((b[0].id.as_str(), b[0].keep, b[0].enabled), ("keep-me", Some(5), false));
        let st = clean_schedules(&[json!({"action":"start","at":"07:00","days":[1]})]).unwrap();
        assert_eq!(st[0].keep, None);
        assert_eq!(clean_schedules(&[json!(1)]).unwrap_err(), "invalid entry");
        assert!(clean_schedules(&[json!({"action":"destroy","at":"07:00","days":[1]})]).is_err());
        for at in ["24:00", "7:00", "07:60", "07-00", "0a:00"] {
            assert!(clean_schedules(&[json!({"action":"start","at":at,"days":[1]})]).is_err(), "{at}");
        }
        assert!(clean_schedules(&[json!({"action":"start","at":"07:00","days":[]})]).is_err());
        assert!(clean_schedules(&[json!({"action":"backup","at":"07:00","days":[1],"keep":31})]).is_err());
        assert!(clean_schedules(&[json!({"action":"backup","at":"07:00","days":[1],"keep":null})]).is_err());
    }

    #[test]
    fn console_urls() {
        let v = console_url("https://vm.example.org", "vnc", "tok", true).unwrap();
        assert_eq!(v, "https://vm.example.org/console/vnc.html?host=vm.example.org&port=443&path=websockify?token=tok&view_only=true&encrypt=true&autoconnect=true&reconnect=true&resize=scale");
        let s = console_url("http://127.0.0.1:13501", "spice", "tok", true).unwrap();
        assert_eq!(s, "http://127.0.0.1:13501/spice/console.html?host=127.0.0.1&port=13501&path=websockify&token=tok&encrypt=false&autoconnect=true&reconnect=true");
        assert!(console_url("not a url", "vnc", "t", false).is_none());
        assert_eq!(enc_component("[::1]"), "%5B%3A%3A1%5D");
        assert_eq!(enc_component("a b/ø"), "a%20b%2F%C3%B8");
    }

    #[test]
    fn local_cloud_overlay_has_requested_size() {
        let a = cloud_overlay_args("/isos/base-debian13.qcow2", "/img/u.qcow2", "20G");
        assert_eq!(a, ["qemu-img", "create", "-b", "/isos/base-debian13.qcow2", "-F", "qcow2", "-f", "qcow2", "/img/u.qcow2", "20G"]);
    }

    #[test]
    fn history_helpers() {
        assert_eq!(history_span_ms("7d"), 7 * 86_400_000);
        assert_eq!(history_span_ms("weird"), 15 * 60_000);
        assert_eq!(downsample((0..1000).collect::<Vec<_>>(), 400).len(), 334);
        assert_eq!(downsample((0..10).collect::<Vec<_>>(), 400).len(), 10);
        assert!(downsample(Vec::<i32>::new(), 400).is_empty());
        assert_eq!(gib(20 * 1024u64.pow(3)), "20 GiB");
        assert_eq!(gib(1536 * 1024u64.pow(2)), "1.5 GiB");
    }
}
