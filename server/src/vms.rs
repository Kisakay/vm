//! VM inventory & lifecycle helpers (port of `src/vms.ts`).
//!
//! Interface used by other groups (keep signatures):
//! - `parse_dominfo` (pure)
//! - `vms_payload(hv, role, user_id)` → `{ vms: [...], pending?: [...], containers: [...] }`

use crate::audit::{audit, notify};
use crate::config::{cfg, valid_name};
use crate::ctx::{Ctx, jnum, jstr};
use crate::db::{NewPendingVm, udb, vm_disp};
use crate::error::{ApiError, bad, json};
use crate::exec::{pool_map, virsh};
use crate::parse::{Graphics, check_vm_description, detect_os, parse_domblklist, parse_expiry_date, parse_graphics, strip_graphics_passwd, today_str_now};
use crate::types::{Hv, Role};
use axum::response::Response;
use std::collections::{HashMap, HashSet};

/// `virsh dominfo` → key/value map (first ':' splits).
pub fn parse_dominfo(text: &str) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for line in text.lines() {
        if let Some((k, v)) = line.split_once(':') {
            m.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    m
}

/// Lowercased `State` of a domain on `hv` (Err = unknown VM / virsh error).
pub async fn vm_state(hv: &Hv, name: &str) -> Result<String, String> {
    let r = virsh(hv, &["dominfo", name]).await;
    if !r.ok() {
        return Err(if r.err.is_empty() { "unknown VM".into() } else { r.err });
    }
    Ok(parse_dominfo(&r.out).get("State").cloned().unwrap_or_default().to_lowercase())
}

// ---------------------------------------------------------------- sizes

/// `^\d+(\.\d+)?$` - the TS `[\d.]+` + `parseFloat` accepted `.` (NaN) and
/// `1.2.3` (silently 1.2).
fn strict_number(s: &str) -> Option<f64> {
    let (int, frac) = s.split_once('.').unwrap_or((s, "0"));
    if int.is_empty() || frac.is_empty() || !int.bytes().all(|b| b.is_ascii_digit()) || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<f64>().ok().filter(|f| f.is_finite())
}

/// `4G`, `4096M`, `4096` (MiB), `512MiB`, `1048576K` → MiB (≥ 1).
///
/// the TS returned `NaN` for `"."` and `0` for `"0"`/`"0.1M"`, which
/// reached `virt-install --memory NaN` / `setmaxmem 0`, and threw (500) on
/// garbage instead of answering 400.
pub fn parse_mem_to_mib(s: &str) -> Result<i64, String> {
    let t: String = s.trim().to_uppercase().chars().filter(|c| !c.is_whitespace()).collect();
    let err = || format!("invalid memory size: {t} (e.g. 4G, 4096M)");
    let split = t.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(t.len());
    let (num, unit) = t.split_at(split);
    let n = strict_number(num).ok_or_else(err)?;
    let mib = match unit {
        "" | "M" | "MB" | "MIB" => n,
        "K" | "KB" | "KIB" => n / 1024.0,
        "G" | "GB" | "GIB" => n * 1024.0,
        _ => return Err(err()),
    }
    .round();
    if mib < 1.0 || mib > (1u64 << 32) as f64 {
        return Err(err());
    }
    Ok(mib as i64)
}

/// `140G` / `512M` / `1048576K` / `20` (= G) → normalized string (> 0).
pub fn parse_disk_to_g(s: &str) -> Result<String, String> {
    let t: String = s.trim().to_uppercase().chars().filter(|c| !c.is_whitespace()).collect();
    let err = || format!("invalid disk size: {t} (e.g. 140G)");
    let (num, unit) = match t.chars().last() {
        Some(u @ ('G' | 'M' | 'K')) => (&t[..t.len() - 1], Some(u)),
        _ => (t.as_str(), None),
    };
    let n = strict_number(num).ok_or_else(err)?;
    if n <= 0.0 {
        return Err(err());
    }
    // Whole MiB, written as G when exact: virsh and qemu-img take integers
    // only, so `1.5G` used to reach `vol-create-as … 1.5G` and fail (500).
    let mib = match unit {
        Some('G') | None => n * 1024.0,
        Some('M') => n,
        _ => n / 1024.0,
    }
    .ceil();
    if !(1.0..=(64u64 << 20) as f64).contains(&mib) {
        return Err(format!("invalid disk size: {t} (1M to 64T)"));
    }
    let mib = mib as u64;
    Ok(if mib % 1024 == 0 { format!("{}G", mib / 1024) } else { format!("{mib}M") })
}

/// Bytes of a normalized size (`20G`, `512M`, `64K`).
pub fn size_bytes(norm: &str) -> u64 {
    let (num, mult) = match norm.chars().last() {
        Some('G') => (&norm[..norm.len() - 1], 1024f64.powi(3)),
        Some('M') => (&norm[..norm.len() - 1], 1024f64.powi(2)),
        Some('K') => (&norm[..norm.len() - 1], 1024f64),
        _ => (norm, 1024f64.powi(3)),
    };
    (num.parse::<f64>().unwrap_or(0.0) * mult).round() as u64
}

/// Whole GiB (≥ 1) of a normalized size - pending reservations store a number.
pub fn disk_gb(norm: &str) -> i64 {
    ((size_bytes(norm) as f64 / 1024f64.powi(3)).round() as i64).max(1)
}

/// Random RFC 4122 v4 UUID (libvirt domain names, pending ids).
pub fn uuid_v4() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex::encode(b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

// ---------------------------------------------------------------- inventory

/// One inventory row (same JSON as the TS `listVMs()`).
async fn vm_row(hv: &Hv, lib: String) -> serde_json::Value {
    let (a1, a2, a3) = (["dominfo", lib.as_str()], ["domblklist", lib.as_str(), "--details"], ["dumpxml", lib.as_str()]);
    let (info, blk, xml) = tokio::join!(virsh(hv, &a1), virsh(hv, &a2), virsh(hv, &a3));
    let d = parse_dominfo(&info.out);
    let name = vm_disp(&lib);
    let first_num = |k: &str| d.get(k).and_then(|v| v.split(' ').next()).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    serde_json::json!({
        "name": name,
        "uuid": lib,
        "state": d.get("State").cloned().unwrap_or_else(|| "unknown".into()),
        "autostart": d.get("Autostart").is_some_and(|a| a.to_lowercase().contains("en")),
        "cpu": d.get("CPU(s)").and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0),
        "maxMemKiB": first_num("Max memory"),
        "usedMemKiB": first_num("Used memory"),
        "disks": parse_domblklist(&blk.out),
        "id": d.get("Id").cloned().unwrap_or_else(|| "-".into()),
        "os": detect_os(&xml.out, &name),
        "graphics": parse_graphics(&xml.out),
    })
}

pub async fn list_vms(hv: &Hv) -> Result<Vec<serde_json::Value>, ApiError> {
    let v = virsh(hv, &["list", "--all", "--name"]).await;
    if v.code == 127 {
        return Err(bad("virsh binary not found (even in remote mode, the virsh client is required locally)", 500));
    }
    if !v.ok() {
        return Err(bad(if v.err.is_empty() { "virsh list failed".to_string() } else { v.err }, 500));
    }
    let names: Vec<String> = v.out.lines().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    let (mut rows, ds) = tokio::join!(pool_map(names, 4, |n| vm_row(hv, n)), virsh(hv, &["domstats", "--list-running", "--balloon"]));
    // Best effort: without domstats the dominfo figure stays.
    if ds.ok() {
        let stats: HashMap<String, crate::parse::DomStats> =
            crate::metrics::split_domstats(&ds.out).into_iter().map(|(n, b)| (n, crate::parse::parse_domstats(&b))).collect();
        for (n, s) in &stats {
            crate::metrics::ensure_guest_mem_stats(hv, n, s);
        }
        apply_used_mem(&mut rows, &stats);
    }
    Ok(rows)
}

/// `dominfo`'s "Used memory" is `balloon.current`, the RAM *allocated* to
/// the VM: the tiles read 10 GiB / 10 GiB forever. Running VMs get the RAM
/// really in use (guest view, see `parse::virsh::mem_used`) instead.
pub fn apply_used_mem(rows: &mut [serde_json::Value], stats: &HashMap<String, crate::parse::DomStats>) {
    for r in rows {
        let Some(s) = r["uuid"].as_str().and_then(|u| stats.get(u)) else { continue };
        if s.mem_used_kib > 0 {
            r["usedMemKiB"] = s.mem_used_kib.into();
            r["memFromGuest"] = s.mem_from_guest.into();
        }
    }
}

fn with_meta(mut v: serde_json::Value) -> serde_json::Value {
    if let (Some(d), Some(uuid)) = (udb(), v["uuid"].as_str().map(str::to_string))
        && let Ok(m) = d.get_vm_meta(&uuid) {
            v["description"] = m.description.into();
            v["expiresAt"] = m.expires_at.into();
            v["sshUser"] = m.ssh_user.into();
        }
    // Public IP relayed by an edge (docs/public-ips.md): address + internal.
    if let (Some(d), Some(uuid)) = (udb(), v["uuid"].as_str().map(str::to_string)) {
        v["publicIp"] = match d.public_ip_of_vm(&uuid) {
            Ok(Some(ip)) => serde_json::json!({ "address": ip.address, "internal": ip.internal }),
            _ => serde_json::Value::Null,
        };
    }
    v
}

/// Keep only the rows whose libvirt uuid is owned. the TS matched on
/// the DISPLAY name, so an unmanaged domain (no `vm_names` row → display =
/// its libvirt name) called like one of the user's VMs leaked into the
/// user's inventory (state, disk paths, console port).
pub fn filter_owned(rows: Vec<serde_json::Value>, owned: &HashSet<String>) -> Vec<serde_json::Value> {
    rows.into_iter().filter(|v| v["uuid"].as_str().is_some_and(|u| owned.contains(u))).collect()
}

/// VM inventory + pendings (same filtering as GET /api/vms): HTTP and live channel.
pub async fn vms_payload(hv: &Hv, role: Role, user_id: Option<&str>) -> Result<serde_json::Value, ApiError> {
    let all = list_vms(hv).await?;
    let db = udb();
    let pend_all = db.map(|d| d.list_pending()).transpose()?.unwrap_or_default();
    if role == Role::User {
        let (Some(uid), Some(d)) = (user_id, db) else { return Err(bad("user session required", 403)) };
        let owned: HashSet<String> = d.owned_vms(uid)?.into_iter().collect();
        let vms: Vec<_> = filter_owned(all, &owned).into_iter().map(with_meta).collect();
        let pending: Vec<_> = pend_all.into_iter().filter(|p| p.owner == uid).collect();
        let containers = crate::routes::containers::live_containers(hv, role, user_id).await;
        return Ok(serde_json::json!({ "vms": vms, "pending": pending, "containers": containers }));
    }
    let containers = crate::routes::containers::live_containers(hv, role, user_id).await;
    let Some(d) = db else { return Ok(serde_json::json!({ "vms": all, "containers": containers })) };
    let mut cache: HashMap<String, String> = HashMap::new();
    let vms: Vec<_> = all
        .into_iter()
        .map(|v| {
            let uuid = v["uuid"].as_str().unwrap_or("").to_string();
            let owner = d.vm_owner(&uuid).ok().flatten().and_then(|oid| {
                let e = cache.entry(oid.clone()).or_insert_with(|| d.get_user_by_id(&oid).ok().flatten().map(|u| u.email).unwrap_or_default());
                (!e.is_empty()).then(|| e.clone())
            });
            let mut v = with_meta(v);
            v["owner"] = owner.into();
            v["quota"] = d.vm_quota(&uuid).unwrap_or(crate::db::DEFAULT_QUOTA).into();
            v
        })
        .collect();
    Ok(serde_json::json!({ "vms": vms, "pending": pend_all, "containers": containers }))
}

// ---------------------------------------------------------------- owner / quota

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Owner {
    /// (id, email)
    pub user: Option<(String, String)>,
    pub quota: Option<i64>,
}

/// Validate `{owner, backupQuota}` (P3: admin creates VMs for users).
pub fn check_owner(b: &serde_json::Value) -> Result<Owner, ApiError> {
    let o = jstr(b, "owner").trim().to_lowercase();
    if o.is_empty() {
        return Ok(Owner::default());
    }
    let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
    let u = if o.contains('@') { d.get_user_by_email(&o)? } else { d.get_user_by_id(&o)? };
    let Some(u) = u.filter(|u| u.is_active()) else { return Err(bad("recipient account not found or disabled", 400)) };
    let quota = match b.get("backupQuota") {
        None | Some(serde_json::Value::Null) => None,
        Some(_) => Some(check_quota(jnum(b, "backupQuota"))?),
    };
    Ok(Owner { user: Some((u.id, u.email)), quota })
}

/// Integer 0–100.
pub fn check_quota(n: Option<f64>) -> Result<i64, ApiError> {
    match n {
        Some(q) if q.fract() == 0.0 && (0.0..=100.0).contains(&q) => Ok(q as i64),
        _ => Err(bad("invalid quota (0-100)", 400)),
    }
}

/// Assign + quota + audit + best-effort mail (never blocking).
pub fn apply_owner(vm: &str, own: &Owner, note: &str, ip: Option<&str>) {
    let (Some((uid, email)), Some(d)) = (&own.user, udb()) else { return };
    if let Err(e) = d.assign_vm(vm, uid) {
        audit("assign", vm, &format!("{note} -> {email} FAILED: {e}"), ip);
        return;
    }
    if let Some(q) = own.quota {
        let _ = d.set_vm_quota(vm, q);
    }
    let q = own.quota.map(|q| format!(" quota={q}")).unwrap_or_default();
    audit("assign", vm, &format!("{note} -> {email}{q}"), ip);
    let (vm, email, ip) = (vm.to_string(), email.clone(), ip.map(str::to_string));
    tokio::spawn(async move {
        let mailed = crate::mailer::send_assigned(email.clone(), vec![vm_disp(&vm)]).await;
        audit("assign", &vm, &format!("assignment mail {} -> {email}", if mailed { "sent" } else { "not sent (SMTP down)" }), ip.as_deref());
    });
}

/// Best-effort "pending setup" mail. Ok(true) = sent, Ok(false) = SMTP off.
pub async fn send_pending_mail(email: &str, display: &str, specs: &str, id: &str) -> Result<bool, String> {
    let Some(sc) = crate::smtp::smtp_config_from_env() else { return Ok(false) };
    let m = crate::smtp::pending_mail(&cfg().app_url, email, display, specs, id);
    crate::smtp::send_mail(&sc, email, &m.subject, &m.text, &m.html).await?;
    Ok(true)
}

// ---------------------------------------------------------------- XML / VNC

/// Write `xml` to a private temp file (0600), run `virsh define`, remove it.
pub async fn define_xml(hv: &Hv, xml: &str) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = std::env::temp_dir().join(format!("vm-define-{}.xml", crate::jobs::short_id()));
    let tmp_s = tmp.to_string_lossy().to_string();
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(xml.as_bytes()))
        .map_err(|e| e.to_string())?;
    let r = virsh(hv, &["define", &tmp_s]).await;
    let _ = std::fs::remove_file(&tmp);
    if r.ok() { Ok(()) } else { Err(if r.err.is_empty() { "define failed".into() } else { r.err }) }
}

/// Enforce passwordless VNC (the noVNC token replaces it): strip `passwd`
/// from the persistent XML and clear it live on a running VNC guest.
pub async fn ensure_no_vnc_passwd(hv: &Hv, name: &str, xml: &str, ip: Option<&str>) -> Result<(String, Option<Graphics>), String> {
    let cur = parse_graphics(xml);
    let Some(g) = cur.as_ref().filter(|g| g.passwd) else { return Ok((xml.to_string(), cur)) };
    define_xml(hv, &strip_graphics_passwd(xml).xml).await?;
    let running = vm_state(hv, name).await.is_ok_and(|s| s.starts_with("running"));
    if running && g.kind == "vnc" {
        let hmp = virsh(hv, &["qemu-monitor-command", name, "--hmp", "change vnc password \"\""]).await;
        if !hmp.ok() {
            return Err(format!("password removed from XML, but restart the VM (live clear failed: {})", if hmp.err.is_empty() { "monitor unavailable" } else { &hmp.err }));
        }
    }
    let dname = vm_disp(name);
    audit("vnc-nopasswd", &dname, &format!("passwd removed (XML{})", if running { " + live" } else { "" }), ip);
    notify("vm.vnc-nopasswd", serde_json::json!({ "vm": dname, "live": running }));
    let fresh = virsh(hv, &["dumpxml", name]).await;
    if !fresh.ok() {
        return Err(if fresh.err.is_empty() { "dumpxml failed".into() } else { fresh.err });
    }
    let g = parse_graphics(&fresh.out).ok_or("no graphics console left after cleanup")?;
    Ok((fresh.out, Some(g)))
}

// ---------------------------------------------------------------- creation helpers

/// ISO path for an install. Always: non-empty, no shell/control characters
/// (TS rule). `dirs = Some(..)` (user sessions finishing a pending setup):
/// absolute, directly inside one of the ISO library directories, `.iso`,
/// not a cloud-init seed.
///
/// the TS accepted ANY path from the owner of a pending reservation, so
/// a "user" account could attach `/var/lib/libvirt/images/<other-vm>.qcow2`
/// (or any file readable by QEMU) as the CD-ROM of its own VM and read it.
pub fn check_iso_path(iso: &str, dirs: Option<&[String]>) -> Result<(), &'static str> {
    if iso.is_empty() || iso.contains([';', '|', '$']) || iso.chars().any(|c| c.is_control()) {
        return Err("invalid ISO path");
    }
    let Some(dirs) = dirs else { return Ok(()) };
    let (dir, file) = iso.rsplit_once('/').ok_or("ISO must be in the ISO library")?;
    if !iso.starts_with('/') || iso.split('/').any(|seg| seg == ".." || seg == ".") || iso.contains("//") {
        return Err("ISO must be in the ISO library");
    }
    if !dirs.iter().any(|d| d.trim_end_matches('/') == dir) {
        return Err("ISO must be in the ISO library");
    }
    if !file.to_lowercase().ends_with(".iso") || crate::parse::is_seed_iso(iso) || file.starts_with('-') {
        return Err("ISO must be in the ISO library");
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq)]
pub enum Media {
    /// Manual install from an ISO.
    Cdrom(String),
    /// Cloud image overlay + NoCloud seed (persistent cdrom).
    CloudSeed(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct InstallSpec {
    /// `--connect` URI (remote mode).
    pub connect: Option<String>,
    pub name: String,
    pub mem_mib: i64,
    pub vcpus: i64,
    /// `vol=pool/vol` (remote) or `path=…,format=qcow2` (local).
    pub disk: String,
    pub media: Media,
    pub vnc_listen: String,
    /// One `--network` value per NIC (`network=default,model=virtio` unless
    /// the admin picked a network or a reinstall restores the old NICs).
    /// Empty = `--network none` (a reinstalled VM that had no NIC).
    pub nets: Vec<String>,
}

/// `--network` value of a creation without saved NICs.
pub fn default_net_arg(network: &str) -> String {
    format!("network={network},model=virtio")
}

/// Does the guest need a virtual TPM? Only Windows (11 refuses to install
/// without one). virt-install adds an emulated TPM to every UEFI guest on
/// its own, and swtpm then writes the libvirt VM id (`<name>:<uuid>`) as
/// the CN of the EK certificate: KisaVM names domains by uuid, so that is
/// 73 characters, over the X.509 limit of 64 — `swtpm_localca` fails
/// ("string too long") and the whole creation with it. Cloud images are
/// Linux; an ISO counts as Windows when its file name says so.
pub fn wants_tpm(media: &Media) -> bool {
    match media {
        Media::CloudSeed(_) => false,
        Media::Cdrom(iso) => {
            let f = iso.rsplit('/').next().unwrap_or(iso).to_ascii_lowercase();
            f.contains("win")
        }
    }
}

/// virt-install argv (spawned directly, no shell).
pub fn virt_install_args(s: &InstallSpec) -> Vec<String> {
    let mut a: Vec<String> = vec!["virt-install".into()];
    if let Some(c) = &s.connect {
        a.extend(["--connect".into(), c.clone()]);
    }
    a.extend([
        "--name".into(),
        s.name.clone(),
        "--memory".into(),
        s.mem_mib.to_string(),
        "--vcpus".into(),
        s.vcpus.to_string(),
        "--disk".into(),
        // A cloud image has no installer for virt-install to detect: the OS
        // stayed "unknown", hence an i440fx machine and an emulated IDE disk
        // (slow, no discard: freed blocks never went back to the pool).
        // Every cloud image KisaVM imports is a modern Linux.
        match s.media {
            Media::CloudSeed(_) => format!("{},bus=virtio,discard=unmap", s.disk),
            Media::Cdrom(_) => s.disk.clone(),
        },
    ]);
    if matches!(s.media, Media::CloudSeed(_)) {
        a.extend(["--machine".into(), "q35".into()]);
    }
    match &s.media {
        Media::Cdrom(iso) => a.extend(["--cdrom".into(), iso.clone()]),
        Media::CloudSeed(seed) => a.extend(["--import".into(), "--disk".into(), format!("path={seed},device=cdrom")]),
    }
    if !wants_tpm(&s.media) {
        a.extend(["--tpm".into(), "none".into()]);
    }
    for x in [
        // Free page reporting: the guest hands RAM it frees back to the host
        // (Linux guests ≥ 5.7). Without it, every page a guest touched once
        // stayed allocated on the hypervisor until the VM stopped.
        "--memballoon",
        // stats.period: the guest reports its own MemAvailable every 10 s
        // (`balloon.usable`), else the panel only sees the allocation.
        "model=virtio,freePageReporting=on,stats.period=10",
        "--os-variant",
        // An ISO is detected (Windows keeps its SATA disk); a cloud image is
        // a generic recent Linux (virtio devices).
        if matches!(s.media, Media::CloudSeed(_)) { "linux2024" } else { "detect=on,require=off" },
        "--graphics",
        &format!("vnc,listen={}", s.vnc_listen),
        "--video",
        "qxl",
        "--serial",
        "pty",
        "--channel",
        "unix,target.type=virtio,name=org.qemu.guest_agent.0",
        "--console",
        "pty,target.type=serial",
        "--boot",
        "uefi",
        "--noautoconsole",
    ] {
        a.push(x.to_string());
    }
    // Before `--boot uefi --noautoconsole` (kept last).
    let at = a.len() - 3;
    let nets: Vec<String> = if s.nets.is_empty() { vec!["none".into()] } else { s.nets.clone() };
    for (i, n) in nets.into_iter().enumerate() {
        a.insert(at + 2 * i, "--network".into());
        a.insert(at + 2 * i + 1, n);
    }
    a
}

/// vCPU count 1–64 (default 2).
pub fn check_cpu(b: &serde_json::Value) -> Result<i64, ApiError> {
    let n = if b.get("cpu").is_none_or(|v| v.is_null()) { Some(2.0) } else { jnum(b, "cpu") };
    match n {
        Some(n) if n.fract() == 0.0 && (1.0..=64.0).contains(&n) => Ok(n as i64),
        _ => Err(bad("invalid cpu (1-64)", 400)),
    }
}

/// Optional `pool` (validated name).
pub fn check_pool_name(b: &serde_json::Value) -> Result<Option<String>, ApiError> {
    let p = jstr(b, "pool").trim().to_string();
    if p.is_empty() {
        return Ok(None);
    }
    if !valid_name(&p) {
        return Err(bad("invalid pool (a-z, 0-9, _ - .)", 400));
    }
    Ok(Some(p))
}

/// Description + expiry (`expiresAt`) of a creation body.
pub fn check_meta(b: &serde_json::Value) -> Result<(String, Option<String>), ApiError> {
    let description = check_vm_description(&jstr(b, "description"))?;
    let expires_at = parse_expiry_date(&jstr(b, "expiresAt"), &today_str_now())?;
    Ok((description, expires_at))
}

/// Body string field with a default when absent/null (`b.memory ?? "4G"`).
pub fn jstr_or(b: &serde_json::Value, k: &str, dflt: &str) -> String {
    match b.get(k) {
        None | Some(serde_json::Value::Null) => dflt.to_string(),
        _ => jstr(b, k),
    }
}

/// `POST /api/vms {pending:true}`: reserve identity + hardware + owner,
/// WITHOUT a libvirt domain; the owner configures the software later.
/// Network of a reservation, from the body (admin only):
/// - `publicIp` (+ `dedicated`): the address is assigned to the reservation
///   right away (MAC, DHCP reservation, edge mapping), so the owner installs
///   with Internet through it; its edge's network is the VM's network;
/// - `network` alone: a non-edge network (an edge network without its public
///   IP would have no Internet at all during the install: refused);
/// - neither: `None`, the historical single NIC on `default`.
async fn pending_net(c: &Ctx, d: &crate::db::Db, b: &serde_json::Value, id: &str) -> Result<Option<crate::db::ReinstallNet>, ApiError> {
    let addr = jstr(b, "publicIp").trim().to_string();
    let net = jstr(b, "network").trim().to_string();
    let net = if net == "default" { String::new() } else { net };
    if addr.is_empty() && net.is_empty() {
        return Ok(None);
    }
    if !c.is_admin() {
        return Err(bad("only an admin can choose the network or the public IP", 403));
    }
    if !addr.is_empty() {
        let ip = d.get_public_ip(&addr)?.ok_or_else(|| bad(format!("unknown public IP {addr}"), 404))?;
        let e = d.get_edge(&ip.edge_id)?.ok_or_else(|| bad("the edge of this address is gone", 409))?;
        if !net.is_empty() && net != e.network {
            return Err(bad(format!("public IP {addr} is served on network {}, not {net}", e.network), 400));
        }
        let rn = crate::pubip::reserve_for_pending(d, &c.hv, &e, &ip, id, crate::ctx::jbool(b, "dedicated")).await?;
        audit("pubip-assign", &format!("{}(pending {id})", c.t), &format!("{addr} reserved for the pending setup, mac {}", rn.public_ip.as_ref().map(|p| p.mac.as_str()).unwrap_or("")), None);
        return Ok(Some(rn));
    }
    if !crate::pubip::valid_net_name(&net) {
        return Err(bad("invalid network name", 400));
    }
    if !virsh(&c.hv, &["net-info", &net]).await.ok() {
        return Err(bad(format!("network '{net}' not found on node {}", c.hv.name), 400));
    }
    if d.list_edges()?.iter().any(|e| e.node == c.hv.name && e.network == net) {
        return Err(bad(format!("{net} is an edge network: choose its public IP too (without it the VM has no Internet, even to install)"), 400));
    }
    let nic = crate::db::SavedNic { kind: "network".into(), source: net, mac: crate::pubip::random_mac(), model: Some("virtio".into()), filter: None, filter_ip: None };
    Ok(Some(crate::db::ReinstallNet { prev_vm: id.to_string(), nics: vec![nic], public_ip: None }))
}

/// ` · pub-m 46.105.43.240` for the audit / mail summary.
fn net_summary(n: &crate::db::ReinstallNet) -> String {
    let nets: Vec<&str> = n.nics.iter().map(|x| x.source.as_str()).collect();
    match &n.public_ip {
        Some(p) => format!(" · {} {}", nets.join("+"), p.address),
        None => format!(" · {}", nets.join("+")),
    }
}

pub async fn create_pending_vm(c: &Ctx, b: &serde_json::Value) -> Result<Response, ApiError> {
    let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
    let display = jstr(b, "name").trim().to_string();
    if !valid_name(&display) {
        return Err(bad("invalid name (a-z, 0-9, _ - .)", 400));
    }
    if d.resolve_vm_id(&display)?.is_some() {
        return Err(bad(format!("name '{display}' already used"), 409));
    }
    if d.pending_display_exists(&display)? {
        return Err(bad(format!("name '{display}' already reserved (pending setup)"), 409));
    }
    if virsh(&c.hv, &["dominfo", &display]).await.ok() {
        let _ = d.set_vm_name(&display, &display);
        return Err(bad(format!("name '{display}' already used"), 409));
    }
    let mem = parse_mem_to_mib(&jstr_or(b, "memory", "4G")).map_err(|e| bad(e, 400))?;
    let disk = disk_gb(&parse_disk_to_g(&jstr_or(b, "diskSize", "40G")).map_err(|e| bad(e, 400))?);
    let cpu = check_cpu(b)?;
    let pool_req = check_pool_name(b)?;
    let rp = crate::storage::resolve_pool(&c.hv, pool_req.as_deref()).await.map_err(|e| bad(e, 400))?;
    let own = check_owner(b)?;
    let Some((uid, email)) = own.user.clone() else {
        return Err(bad("pending setup requires an assigned account (who will configure the VM)", 400));
    };
    let (description, expires_at) = check_meta(b)?;
    let id = uuid_v4();
    // Network / public IP chosen now: kept on the row like a reinstall's,
    // the owner's setup recreates exactly these NICs.
    let pg = if jstr(b, "publicIp").trim().is_empty() { None } else { Some(crate::pubip::op_lock().await) };
    let net = pending_net(c, d, b, &id).await?;
    let net_note = net.as_ref().map(net_summary).unwrap_or_default();
    let has_ip = net.as_ref().is_some_and(|n| n.public_ip.is_some());
    let row = NewPendingVm { id: id.clone(), display: display.clone(), description, expires_at, owner: uid, cpu, mem, disk, pool: rp.pool, quota: own.quota, reinstall_net: net };
    let created = d.create_pending(&row);
    drop(pg); // on_vm_deleted takes the public-IP lock itself
    if let Err(e) = created {
        if has_ip {
            let _ = crate::routes::pubip::on_vm_deleted(&id).await;
        }
        return Err(if crate::db::is_unique_violation(&e) { bad(format!("name '{display}' already reserved (pending setup)"), 409) } else { e.into() });
    }
    let specs = format!("{cpu}c/{mem}M/{disk}G{net_note}");
    c.audit("pending", &format!("{}{display}", c.t), &format!("reserved for {email} ({specs})"));
    notify("vm.pending", serde_json::json!({ "hv": c.hv.name, "vm": display, "owner": email }));
    let mailed = match send_pending_mail(&email, &display, &specs, &id).await {
        Ok(m) => m,
        Err(e) => {
            c.audit("pending", &format!("{}{display}", c.t), &format!("setup mail failed: {e}"));
            false
        }
    };
    let app = &cfg().app_url;
    Ok(json(&serde_json::json!({
        "ok": true,
        "pending": true,
        "id": id,
        "mailed": mailed,
        "setupUrl": format!("{app}/#/setup/{id}"),
        "message": format!("VM '{display}' pending setup ({email} will configure the software{})", if mailed { "" } else { " - mail not sent, forward the link" }),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tpm_only_for_windows() {
        // uuid-named domains overflow the EK certificate CN (73 > 64 chars): no TPM unless needed.
        assert!(!wants_tpm(&Media::CloudSeed("/isos/x-seed.iso".into())));
        assert!(!wants_tpm(&Media::Cdrom("/isos/debian-13.0.0-amd64-netinst.iso".into())));
        assert!(!wants_tpm(&Media::Cdrom("/srv/windows/debian.iso".into())), "the directory does not count");
        assert!(wants_tpm(&Media::Cdrom("/isos/Win11_24H2_French_x64.iso".into())));
        assert!(wants_tpm(&Media::Cdrom("/isos/windows-server-2025.iso".into())));
        let a = |m: Media| {
            let s = InstallSpec { connect: None, name: "n".into(), mem_mib: 1, vcpus: 1, disk: "d".into(), media: m, vnc_listen: "0.0.0.0".into(), nets: vec![] };
            virt_install_args(&s).join(" ")
        };
        assert!(a(Media::Cdrom("/isos/debian.iso".into())).contains("--tpm none"));
        assert!(!a(Media::Cdrom("/isos/win11.iso".into())).contains("--tpm"), "Windows: virt-install's default TPM");
    }

    #[test]
    fn tiles_show_used_ram_not_allocation() {
        let mut rows = vec![
            serde_json::json!({ "uuid": "a", "maxMemKiB": 10485760.0, "usedMemKiB": 10485760.0 }),
            serde_json::json!({ "uuid": "off", "maxMemKiB": 2097152.0, "usedMemKiB": 2097152.0 }),
        ];
        let mut st = HashMap::new();
        st.insert("a".to_string(), crate::parse::DomStats { mem_current_kib: 10485760, mem_used_kib: 2097152, mem_from_guest: true, ..Default::default() });
        apply_used_mem(&mut rows, &st);
        assert_eq!(rows[0]["usedMemKiB"], 2097152, "2 GiB used out of 10 GiB, not 10/10");
        assert_eq!(rows[0]["memFromGuest"], true);
        assert_eq!(rows[1]["usedMemKiB"], 2097152.0, "not running (no domstats): untouched");
    }

    #[test]
    fn dominfo() {
        let m = parse_dominfo("Id:             3\nName:           web\nState:          running\nCPU time:       1.2s\ngarbage\n");
        assert_eq!(m["State"], "running");
        assert_eq!(m["CPU time"], "1.2s");
        assert_eq!(m.len(), 4);
    }

    #[test]
    fn mem_sizes() {
        assert_eq!(parse_mem_to_mib("4G"), Ok(4096));
        assert_eq!(parse_mem_to_mib(" 4 gib "), Ok(4096));
        assert_eq!(parse_mem_to_mib("4096"), Ok(4096));
        assert_eq!(parse_mem_to_mib("512MiB"), Ok(512));
        assert_eq!(parse_mem_to_mib("1048576K"), Ok(1024));
        assert_eq!(parse_mem_to_mib("1.5G"), Ok(1536));
        assert_eq!(parse_mem_to_mib("2GB"), Ok(2048));
        for bad in [".", "0", "0.1M", "1.2.3G", "G", "", "4T", "-4G", "4 G B x", "1e3"] {
            assert!(parse_mem_to_mib(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn disk_sizes() {
        assert_eq!(parse_disk_to_g("140G").as_deref(), Ok("140G"));
        assert_eq!(parse_disk_to_g("20").as_deref(), Ok("20G"));
        assert_eq!(parse_disk_to_g("1.5G").as_deref(), Ok("1536M"), "virsh/qemu-img take integers only");
        assert_eq!(parse_disk_to_g("1048576K").as_deref(), Ok("1G"));
        assert_eq!(parse_disk_to_g("0.1M").as_deref(), Ok("1M"), "rounded up, never to 0");
        assert_eq!(parse_disk_to_g("2048M").as_deref(), Ok("2G"));
        for bad in [".", ".G", "0", "0G", "1.2.3G", "G", "", "10T", "-1G", "70000G"] {
            assert!(parse_disk_to_g(bad).is_err(), "{bad}");
        }
        assert_eq!(size_bytes("2G"), 2 * 1024 * 1024 * 1024);
        assert_eq!(size_bytes("512M"), 512 * 1024 * 1024);
        assert_eq!(disk_gb("512M"), 1);
        assert_eq!(disk_gb("20G"), 20);
        assert_eq!(disk_gb("1048576K"), 1);
    }

    #[test]
    fn quota_and_cpu() {
        assert_eq!(check_quota(Some(0.0)).unwrap(), 0);
        assert_eq!(check_quota(Some(100.0)).unwrap(), 100);
        assert!(check_quota(Some(101.0)).is_err());
        assert!(check_quota(Some(1.5)).is_err());
        assert!(check_quota(None).is_err());
        assert_eq!(check_cpu(&serde_json::json!({})).unwrap(), 2);
        assert_eq!(check_cpu(&serde_json::json!({"cpu":"4"})).unwrap(), 4);
        assert!(check_cpu(&serde_json::json!({"cpu":0})).is_err());
        assert!(check_cpu(&serde_json::json!({"cpu":65})).is_err());
        assert!(check_cpu(&serde_json::json!({"cpu":1.5})).is_err());
        assert!(check_cpu(&serde_json::json!({"cpu":"x"})).is_err());
    }

    #[test]
    fn owned_filter_uses_uuid() {
        let rows = vec![
            serde_json::json!({"name":"web","uuid":"11111111-aaaa"}),
            serde_json::json!({"name":"web","uuid":"web"}), // unmanaged domain with the same display
        ];
        let owned: HashSet<String> = ["11111111-aaaa".to_string()].into();
        let v = filter_owned(rows, &owned);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0]["uuid"], "11111111-aaaa");
    }

    #[test]
    fn iso_paths() {
        let dirs = vec!["/var/lib/libvirt/isos".to_string(), "/srv/isos/".to_string()];
        assert!(check_iso_path("/var/lib/libvirt/isos/debian-13.iso", None).is_ok());
        assert!(check_iso_path("/anything/at/all.img", None).is_ok(), "admins keep the TS freedom");
        assert!(check_iso_path("/x/a;b.iso", None).is_err());
        assert!(check_iso_path("/x/a\nb.iso", None).is_err());
        assert!(check_iso_path("", None).is_err());
        let d = Some(dirs.as_slice());
        assert!(check_iso_path("/var/lib/libvirt/isos/debian-13.iso", d).is_ok());
        assert!(check_iso_path("/srv/isos/Fedora 41.ISO", d).is_ok());
        for bad in [
            "/var/lib/libvirt/images/0b9e7f3c-other-vm.qcow2",
            "/etc/shadow",
            "/var/lib/libvirt/isos/../images/x.iso",
            "/var/lib/libvirt/isos/sub/x.iso",
            "/var/lib/libvirt/isos/0b9e7f3c-seed.iso",
            "var/lib/libvirt/isos/x.iso",
            "/var/lib/libvirt/isos//x.iso",
            "/var/lib/libvirt/isos/x.qcow2",
        ] {
            assert!(check_iso_path(bad, d).is_err(), "{bad}");
        }
    }

    #[test]
    fn virt_install_argv() {
        let spec = InstallSpec {
            connect: Some("qemu+ssh://root@h/system?keyfile=/k".into()),
            name: "0b9e".into(),
            mem_mib: 2048,
            vcpus: 2,
            disk: "vol=default/0b9e.qcow2".into(),
            media: Media::Cdrom("/isos/debian 13.iso".into()),
            vnc_listen: "0.0.0.0".into(),
            nets: vec![default_net_arg("default")],
        };
        let a = virt_install_args(&spec);
        let n = a.iter().position(|x| x == "--network").expect("network");
        assert_eq!(a[n + 1], "network=default,model=virtio");
        assert_eq!(&a[a.len() - 3..], ["--boot", "uefi", "--noautoconsole"]);
        let pubm = virt_install_args(&InstallSpec { nets: vec![default_net_arg("pub-m")], ..spec.clone() });
        assert!(pubm.contains(&"network=pub-m,model=virtio".to_string()));
        // Saved NICs (reinstall): one --network each, in order, before --boot.
        let two = virt_install_args(&InstallSpec { nets: vec!["network=pub-m,mac=52:54:00:aa:bb:cc".into(), "bridge=br0,mac=52:54:00:00:00:01".into()], ..spec.clone() });
        let ix: Vec<usize> = two.iter().enumerate().filter(|(_, x)| *x == "--network").map(|(i, _)| i).collect();
        assert_eq!(ix.len(), 2);
        assert_eq!((two[ix[0] + 1].as_str(), two[ix[1] + 1].as_str()), ("network=pub-m,mac=52:54:00:aa:bb:cc", "bridge=br0,mac=52:54:00:00:00:01"));
        assert_eq!(&two[two.len() - 3..], ["--boot", "uefi", "--noautoconsole"]);
        let none = virt_install_args(&InstallSpec { nets: vec![], ..spec.clone() });
        let n = none.iter().position(|x| x == "--network").expect("network");
        assert_eq!(none[n + 1], "none", "a VM that had no NIC gets none back");
        assert_eq!(&a[..11], ["virt-install", "--connect", "qemu+ssh://root@h/system?keyfile=/k", "--name", "0b9e", "--memory", "2048", "--vcpus", "2", "--disk", "vol=default/0b9e.qcow2"]);
        assert_eq!(&a[11..13], ["--cdrom", "/isos/debian 13.iso"], "path with a space stays ONE argument");
        assert!(a.contains(&"vnc,listen=0.0.0.0".to_string()));
        let mb = a.iter().position(|x| x == "--memballoon").expect("memballoon");
        assert_eq!(a[mb + 1], "model=virtio,freePageReporting=on,stats.period=10", "unused guest RAM goes back to the host, the guest reports its memory use");
        assert_eq!(a.last().unwrap(), "--noautoconsole");
        let local = InstallSpec { connect: None, media: Media::CloudSeed("/isos/0b9e-seed.iso".into()), disk: "path=/img/0b9e.qcow2,format=qcow2".into(), ..spec };
        let b = virt_install_args(&local);
        assert_eq!(b[1], "--name");
        assert_eq!(b[8], "path=/img/0b9e.qcow2,format=qcow2,bus=virtio,discard=unmap", "cloud disk: virtio + discard, never IDE");
        assert_eq!(&b[9..11], ["--machine", "q35"]);
        assert_eq!(&b[11..14], ["--import", "--disk", "path=/isos/0b9e-seed.iso,device=cdrom"]);
        let ov = b.iter().position(|x| x == "--os-variant").unwrap();
        assert_eq!(b[ov + 1], "linux2024", "cloud image: nothing to detect, generic modern Linux");
        let ov = a.iter().position(|x| x == "--os-variant").unwrap();
        assert_eq!(a[ov + 1], "detect=on,require=off", "ISO: detected (Windows keeps SATA)");
        assert!(!a.contains(&"q35".to_string()));
        assert!(!b.contains(&"--cdrom".to_string()));
    }

    #[test]
    fn uuids() {
        let u = uuid_v4();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
        assert!(valid_name(&u));
        assert_ne!(u, uuid_v4());
    }

    #[test]
    fn meta_checks() {
        assert_eq!(check_meta(&serde_json::json!({})).unwrap(), (String::new(), None));
        assert!(check_meta(&serde_json::json!({"expiresAt":"2000-01-01"})).is_err());
        assert!(check_meta(&serde_json::json!({"description":"a\u{1}b"})).is_err());
        assert_eq!(jstr_or(&serde_json::json!({"memory":null}), "memory", "4G"), "4G");
        assert_eq!(jstr_or(&serde_json::json!({"memory":2048}), "memory", "4G"), "2048");
    }
}
