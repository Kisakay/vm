//! Storage: pools, volumes, backups, snapshot jobs (port of `src/storage.ts`).
//!
//! Every function takes the hypervisor explicitly. In the TS several helpers
//! (`vmState`, `volPath`, `runAutoSnapshot`, `resolvePool`) silently used the
//! "current" node of the async context, i.e. the DEFAULT node when called
//! from the scheduler.

use crate::audit::{audit, notify};
use crate::config::cfg;
use crate::db::{udb, vm_disp};
use crate::exec::virsh;
use crate::hv::audit_prefix;
use crate::jobs;
use crate::parse::{local_now, parse_hv_pool_path, parse_pool_list};
use crate::types::Hv;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

// ---------------------------------------------------------------- busy lock

/// VMs with a disk-level job in flight (backup, restore, snapshot revert),
/// keyed `hv/vm`. nothing prevented two backups of the same VM in the
/// same second (same file name, two `qemu-img convert` into one file), a
/// restore racing a backup, a start during a restore (`qemu-img convert`
/// writing a disk the guest is booting from) or two concurrent quota checks.
static BUSY: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

fn busy_key(hv: &Hv, vm: &str) -> String {
    format!("{}/{vm}", hv.name)
}

/// Held while a disk job runs; released on drop (also on panic).
#[derive(Debug)]
pub struct BusyGuard(String);

impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

pub fn try_busy(hv: &Hv, vm: &str) -> Option<BusyGuard> {
    let k = busy_key(hv, vm);
    // Never build the guard before knowing we own the key: dropping a
    // spare guard would release the holder's lock (and re-lock BUSY).
    let inserted = BUSY.lock().unwrap_or_else(|e| e.into_inner()).insert(k.clone());
    if inserted { Some(BusyGuard(k)) } else { None }
}

pub fn is_busy(hv: &Hv, vm: &str) -> bool {
    BUSY.lock().unwrap_or_else(|e| e.into_inner()).contains(&busy_key(hv, vm))
}

pub const BUSY_MSG: &str = "a backup/restore/snapshot job is running on this VM - retry when it is done";

// ---------------------------------------------------------------- pools / volumes

/// Pool recorded for `vm`, if any. No "default" fallback: that pool does not
/// exist on every node (h2 has images/iso/isos), and guessing it produced
/// errors and false "disk may have been kept" warnings for VMs created
/// outside the panel (audit 2026-12-25). Ask libvirt where a disk lives
/// (`vol_of_path`) instead.
fn vm_pool(vm: &str) -> Option<String> {
    udb().and_then(|d| d.vm_pool_row(vm).ok().flatten())
}

/// Pool directory (dir/fs) via `pool-dumpxml`.
pub async fn pool_dir_path(hv: &Hv, pool: &str) -> Option<String> {
    let r = virsh(hv, &["pool-dumpxml", pool]).await;
    if !r.ok() {
        return None;
    }
    parse_hv_pool_path(&r.out)
}

/// Rescan a pool after a file was dropped outside libvirt. Best-effort.
pub async fn refresh_pool(hv: &Hv, pool: &str) -> bool {
    let r = virsh(hv, &["pool-refresh", "--pool", pool]).await;
    if !r.ok() {
        audit("cloud-fetch", pool, &format!("pool-refresh: {}", if r.err.is_empty() { format!("exit {}", r.code) } else { r.err.clone() }), None);
    }
    r.ok()
}

/// True if the volume has a backing store (cloud-init overlay).
pub async fn vol_has_backing(hv: &Hv, pool: &str, vol: &str) -> bool {
    let r = virsh(hv, &["vol-dumpxml", "--pool", pool, vol]).await;
    r.ok() && has_backing_store(&r.out)
}

/// `<backingStore><path>…</path>` present in `vol-dumpxml`.
pub fn has_backing_store(xml: &str) -> bool {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"<backingStore>\s*<path>[^<]+</path>").expect("re"));
    RE.is_match(xml)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PoolPick {
    pub pool: String,
    pub auto: bool,
}

/// Resolve the storage pool before any volume creation: existence, active
/// state (pool-start attempted), auto-fallback to the first active pool when
/// the caller did not ask for one.
pub async fn resolve_pool(hv: &Hv, requested: Option<&str>) -> Result<PoolPick, String> {
    let req = requested.map(str::trim).filter(|s| !s.is_empty());
    let want = req.map(str::to_string).unwrap_or_else(|| hv.pool.clone());
    let lp = virsh(hv, &["pool-list", "--all"]).await;
    if !lp.ok() {
        return Err(if lp.err.is_empty() { "pool-list failed".into() } else { lp.err });
    }
    let pools = parse_pool_list(&lp.out);
    let active = |st: &str| st.to_ascii_lowercase().starts_with("active");
    if let Some(p) = pools.iter().find(|p| p.name == want) {
        if active(&p.state) {
            return Ok(PoolPick { pool: want, auto: false });
        }
        let st = virsh(hv, &["pool-start", &want]).await;
        if !st.ok() {
            return Err(format!("pool '{want}' inactive (pool-start: {})", if st.err.is_empty() { "failed" } else { &st.err }));
        }
        return Ok(PoolPick { pool: want, auto: false });
    }
    if req.is_none()
        && let Some(p) = pools.iter().find(|p| active(&p.state)) {
            return Ok(PoolPick { pool: p.name.clone(), auto: true });
        }
    let names: Vec<&str> = pools.iter().map(|p| p.name.as_str()).collect();
    let avail = if names.is_empty() { "(none)".to_string() } else { names.join(", ") };
    Err(format!("pool '{want}' not found on hypervisor (pools: {avail})"))
}

// ---------------------------------------------------------------- backups
//
// Everything goes through libvirt's storage API, i.e. runs as root inside
// libvirtd on the node. The previous version ran `qemu-img`/`ls`/`rm` over
// SSH as the node user: on a node where that user is not root (h2: kisakay)
// it could neither read the disks (root 0600) nor create the backup
// directory, and failures were listed as "no backup" (audit 2026-12-25).
// It also copied `<vm>.qcow2` while an external snapshot had moved the
// guest's writes to an overlay `<vm>.<snap>`: backups missed everything
// since the snapshot, and a restore rewrote the base under the overlay.

/// libvirt dir pool holding the backups (target `BACKUP_DIR`), created on
/// first use.
pub const BACKUP_POOL: &str = "kisavm-backups";
/// Limit of a copy (whole disk through qemu-img convert).
const COPY_TIMEOUT: Duration = Duration::from_secs(6 * 3600);

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Backup {
    pub name: String,
    pub size: u64,
}

/// `YYYYMMDD-HHMMSS` (local time).
pub fn ts_tag() -> String {
    let d = local_now();
    format!("{:04}{:02}{:02}-{:02}{:02}{:02}", d.year, d.month, d.day, d.hour, d.minute, d.second)
}

/// True when `file` is a backup OF `vm`: exactly `<vm>-YYYYMMDD-HHMMSS.qcow2`.
///
/// the TS selected backups with `startsWith(name + "-")`, so for a VM
/// named `web` the files of `web-prod` (`web-prod-2024….qcow2`) were listed
/// as its backups, counted in its quota, offered for restore, and - worst -
/// deleted by `web`'s rotation.
pub fn backup_belongs(vm: &str, file: &str) -> bool {
    let Some(rest) = file.strip_prefix(vm).and_then(|r| r.strip_prefix('-')).and_then(|r| r.strip_suffix(".qcow2")) else { return false };
    let b = rest.as_bytes();
    b.len() == 15 && b[8] == b'-' && b.iter().enumerate().all(|(i, c)| i == 8 || c.is_ascii_digit())
}

/// Backup file name validation for routes (no path, no traversal).
pub fn valid_backup_file(file: &str) -> bool {
    crate::config::valid_name(file) && file.ends_with(".qcow2") && !file.starts_with('-') && !file.starts_with('.')
}

/// Volume names of `virsh vol-list <pool>` (`Name  Path` table).
pub fn parse_vol_names(out: &str) -> Vec<String> {
    out.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("Name") && !l.starts_with('-'))
        .filter_map(|l| l.split_whitespace().next().map(str::to_string))
        .collect()
}

/// `Allocation:` of `virsh vol-info --bytes` (bytes actually used on disk).
pub fn parse_vol_allocation(out: &str) -> u64 {
    out.lines()
        .find_map(|l| l.trim().strip_prefix("Allocation:").map(|v| v.split_whitespace().next().unwrap_or("").parse().unwrap_or(0)))
        .unwrap_or(0)
}

/// Backups of `vm`, newest first.
pub fn select_backups(all: Vec<Backup>, vm: &str) -> Vec<Backup> {
    let mut rows: Vec<Backup> = all.into_iter().filter(|b| backup_belongs(vm, &b.name)).collect();
    rows.sort_by(|a, b| b.name.cmp(&a.name));
    rows
}

/// Files to delete so that the `keep` newest remain (keep ≥ 1).
pub fn rotation_victims(rows: &[Backup], keep: u32) -> Vec<String> {
    let mut v: Vec<&Backup> = rows.iter().collect();
    v.sort_by(|a, b| b.name.cmp(&a.name));
    v.into_iter().skip(keep.max(1) as usize).map(|b| b.name.clone()).collect()
}

fn err_of(o: &crate::exec::Out, what: &str) -> String {
    format!("{what}: {}", exit_msg(o))
}

async fn virsh_long(hv: &Hv, args: &[&str]) -> crate::exec::Out {
    crate::exec::run_timeout(&crate::exec::virsh_cmd(hv, args), COPY_TIMEOUT).await
}

/// The backup pool, defined, built (directory created by libvirt, as root)
/// and started if needed.
pub async fn ensure_backup_pool(hv: &Hv) -> Result<(), String> {
    let info = virsh(hv, &["pool-info", BACKUP_POOL]).await;
    if !info.ok() {
        let dir = cfg().backup_dir.clone();
        let d = virsh(hv, &["pool-define-as", BACKUP_POOL, "dir", "--target", &dir]).await;
        if !d.ok() {
            return Err(err_of(&d, &format!("cannot define the backup pool {BACKUP_POOL} ({dir})")));
        }
        let b = virsh(hv, &["pool-build", BACKUP_POOL]).await;
        if !b.ok() {
            return Err(err_of(&b, &format!("cannot create {dir} (pool-build)")));
        }
        let _ = virsh(hv, &["pool-autostart", BACKUP_POOL]).await;
    } else if info.out.lines().any(|l| l.trim().starts_with("State:") && l.contains("running")) {
        return Ok(());
    }
    let s = virsh(hv, &["pool-start", BACKUP_POOL]).await;
    if !s.ok() && !s.err.contains("already active") {
        return Err(err_of(&s, &format!("cannot start the backup pool {BACKUP_POOL}")));
    }
    Ok(())
}

/// Backups of `vm` (newest first), with their size on disk. Errors are
/// reported: an unreadable backup store is not "no backup".
pub async fn list_backups(hv: &Hv, vm: &str) -> Result<Vec<Backup>, String> {
    ensure_backup_pool(hv).await?;
    let _ = virsh(hv, &["pool-refresh", BACKUP_POOL]).await;
    let l = virsh(hv, &["vol-list", BACKUP_POOL]).await;
    if !l.ok() {
        return Err(err_of(&l, "vol-list"));
    }
    let mut rows = Vec::new();
    for name in parse_vol_names(&l.out).into_iter().filter(|n| backup_belongs(vm, n)) {
        let i = virsh(hv, &["vol-info", "--bytes", "--pool", BACKUP_POOL, &name]).await;
        rows.push(Backup { size: if i.ok() { parse_vol_allocation(&i.out) } else { 0 }, name });
    }
    Ok(select_backups(rows, vm))
}

/// VM power state, lowercased (`running`, `shut off`, …).
pub async fn vm_state(hv: &Hv, vm: &str) -> Result<String, String> {
    crate::vms::vm_state(hv, vm).await
}

/// Only a fully stopped domain has a quiescent disk. the TS refused
/// backup/restore only when the state *contained* "running": a `paused`,
/// `pmsuspended` or `in shutdown` guest (disk opened by QEMU) was copied -
/// or, for a restore, overwritten under the live QEMU process.
pub fn disk_quiescent(state: &str) -> bool {
    state.trim().eq_ignore_ascii_case("shut off")
}

fn exit_msg(o: &crate::exec::Out) -> String {
    if o.err.is_empty() { format!("exit {}", o.code) } else { o.err.trim().to_string() }
}

/// Source file of the VM's first `disk` device: the ACTIVE layer, i.e. the
/// newest snapshot overlay when there is one.
pub(crate) async fn main_disk_path(hv: &Hv, vm: &str) -> Result<String, String> {
    let r = virsh(hv, &["domblklist", vm, "--details"]).await;
    if !r.ok() {
        return Err(err_of(&r, "domblklist"));
    }
    crate::parse::parse_domblklist(&r.out)
        .into_iter()
        .find(|d| d.device == "disk" && d.source.starts_with('/'))
        .map(|d| d.source)
        .ok_or_else(|| "the VM has no disk file".to_string())
}

/// (pool, volume name) of a file, refreshing the pools once if libvirt does
/// not know it yet (snapshot overlays are created outside the storage driver).
pub(crate) async fn vol_of_path(hv: &Hv, path: &str) -> Result<(String, String), String> {
    for attempt in 0..2 {
        let p = virsh(hv, &["vol-pool", path]).await;
        let n = virsh(hv, &["vol-name", path]).await;
        if p.ok() && n.ok() {
            let first = |o: &crate::exec::Out| o.out.lines().next().unwrap_or("").trim().to_string();
            return Ok((first(&p), first(&n)));
        }
        if attempt == 0 {
            let lp = virsh(hv, &["pool-list", "--name"]).await;
            for pool in lp.out.lines().map(str::trim).filter(|s| !s.is_empty()) {
                let _ = virsh(hv, &["pool-refresh", pool]).await;
            }
        }
    }
    Err(format!("{path} is not a libvirt storage volume (not created by this panel?)"))
}

/// Pool whose target directory holds `path` (the file itself may be gone).
async fn pool_of_dir(hv: &Hv, path: &str) -> Option<String> {
    let dir = path.rsplit_once('/')?.0.trim_end_matches('/').to_string();
    let lp = virsh(hv, &["pool-list", "--name"]).await;
    for pool in lp.out.lines().map(str::trim).filter(|s| !s.is_empty()) {
        if pool_dir_path(hv, pool).await.is_some_and(|p| p.trim_end_matches('/') == dir) {
            return Some(pool.to_string());
        }
    }
    None
}

/// Volume XML for `vol-create-from` (capacity taken from the source).
fn qcow2_vol_xml(name: &str) -> String {
    format!("<volume><name>{name}</name><target><format type='qcow2'/></target></volume>")
}

/// Backup job (`keep` newest kept). The busy guard is taken by the caller.
pub async fn run_backup(hv: Hv, vm: String, id: String, keep: u32, _guard: BusyGuard) {
    let t = audit_prefix(&hv);
    let dname = vm_disp(&vm);
    let r = backup_inner(&hv, &vm, keep).await;
    match r {
        Ok(file) => {
            jobs::finish(&id, Ok(Some(serde_json::json!({ "file": file, "dir": cfg().backup_dir }))));
            audit("backup", &format!("{t}{dname}"), &format!("{file} ok"), None);
            notify("vm.backup", serde_json::json!({ "hv": hv.name, "vm": dname, "ok": true, "file": file }));
        }
        Err(e) => {
            jobs::finish(&id, Err(e.clone()));
            audit("backup", &format!("{t}{dname}"), &format!("failed: {e}"), None);
            notify("vm.backup", serde_json::json!({ "hv": hv.name, "vm": dname, "ok": false, "error": e }));
        }
    }
}

/// Full copy of the active disk layer, flattened (libvirt runs
/// `qemu-img convert` without `-b`: the whole backing chain is read, so the
/// backup holds every write, snapshots included, and stands alone).
async fn backup_inner(hv: &Hv, vm: &str, keep: u32) -> Result<String, String> {
    if !disk_quiescent(&vm_state(hv, vm).await?) {
        return Err("power off the VM first (disk is being written)".into());
    }
    ensure_backup_pool(hv).await?;
    let src = main_disk_path(hv, vm).await?;
    let (pool, vol) = vol_of_path(hv, &src).await?;
    let file = format!("{vm}-{}.qcow2", ts_tag());
    // Names have a one-second resolution: never reuse (and above all never
    // clean up) an existing backup of the same name.
    if virsh(hv, &["vol-info", "--pool", BACKUP_POOL, &file]).await.ok() {
        return Err(format!("a backup named {file} already exists: retry in a second"));
    }
    let xml = crate::pubip::TmpXml::new(&qcow2_vol_xml(&file))?;
    let x = xml.path();
    let r = virsh_long(hv, &["vol-create-from", BACKUP_POOL, x.as_str(), &vol, "--inputpool", &pool]).await;
    if !r.ok() {
        // Never leave a partial copy that would be listed and restorable
        // (the name was free before the copy: this file is ours).
        let _ = virsh(hv, &["pool-refresh", BACKUP_POOL]).await;
        let _ = virsh(hv, &["vol-delete", "--pool", BACKUP_POOL, &file]).await;
        return Err(err_of(&r, "copy (vol-create-from)"));
    }
    if let Ok(rows) = list_backups(hv, vm).await {
        for old in rotation_victims(&rows, keep) {
            let _ = virsh(hv, &["vol-delete", "--pool", BACKUP_POOL, &old]).await;
        }
    }
    Ok(file)
}

/// Restore job: `file` must be a backup of `vm` (checked again here).
pub async fn run_restore(hv: Hv, vm: String, file: String, id: String, _guard: BusyGuard) {
    let t = audit_prefix(&hv);
    let dname = vm_disp(&vm);
    let r = restore_inner(&hv, &vm, &file).await;
    match r {
        Ok(()) => {
            jobs::finish(&id, Ok(Some(serde_json::json!({ "file": file }))));
            audit("restore", &format!("{t}{dname}"), &format!("{file} ok"), None);
            notify("vm.restored", serde_json::json!({ "hv": hv.name, "vm": dname, "file": file, "ok": true }));
        }
        Err(e) => {
            jobs::finish(&id, Err(e.clone()));
            audit("restore", &format!("{t}{dname}"), &format!("{file} failed: {e}"), None);
            notify("vm.restored", serde_json::json!({ "hv": hv.name, "vm": dname, "file": file, "ok": false, "error": e }));
        }
    }
}

/// Base file of a snapshot overlay of `vm`, if `path` is one: libvirt names
/// an external snapshot `<path without extension>.<snapshot>` next to it
/// (`<vm>.qcow2` → `<vm>.<snap>`, `<vm>-seed.iso` → `<vm>-seed.<snap>`).
pub fn overlay_base(vm: &str, path: &str) -> Option<String> {
    let (dir, file) = path.rsplit_once('/')?;
    let disk = format!("{vm}.qcow2");
    let seed = format!("{vm}-seed.iso");
    if file != disk && file.starts_with(&format!("{vm}.")) {
        return Some(format!("{dir}/{disk}"));
    }
    if file != seed && file.starts_with(&format!("{vm}-seed.")) {
        return Some(format!("{dir}/{seed}"));
    }
    None
}

/// `xml` without any `<tag>` element, self-closing (`<tag/>`) or not, nested
/// occurrences included (a backing chain is `<backingStore>` inside
/// `<backingStore>`).
pub fn remove_elements(xml: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(xml.len());
    let mut i = 0;
    while let Some(rel) = xml[i..].find(&open) {
        let s = i + rel;
        let after = xml[s + open.len()..].chars().next();
        if !matches!(after, Some(c) if c == '>' || c == '/' || c.is_whitespace()) {
            out.push_str(&xml[i..s + open.len()]);
            i = s + open.len();
            continue;
        }
        out.push_str(&xml[i..s]);
        let Some(gt) = xml[s..].find('>').map(|g| s + g) else { return out };
        if xml[..gt].ends_with('/') {
            i = gt + 1;
            continue;
        }
        // Walk to the matching close tag, counting nested opens.
        let (mut depth, mut j) = (1usize, gt + 1);
        while depth > 0 {
            let no = xml[j..].find(&open).map(|x| j + x);
            let Some(nc) = xml[j..].find(&close).map(|x| j + x) else { return out };
            match no {
                Some(o) if o < nc => {
                    let g = xml[o..].find('>').map(|g| o + g).unwrap_or(o);
                    if !xml[..g].ends_with('/') {
                        depth += 1;
                    }
                    j = g + 1;
                }
                _ => {
                    depth -= 1;
                    j = nc + close.len();
                }
            }
        }
        i = j;
    }
    out.push_str(&xml[i..]);
    out
}

/// Domain XML with every disk that points at a snapshot overlay of `vm`
/// pointed back at its base file, backing chain elements removed. Returns
/// the new XML and the overlay paths it dropped.
pub fn strip_overlays(xml: &str, vm: &str) -> (String, Vec<String>) {
    let mut out = String::with_capacity(xml.len());
    let mut dropped = Vec::new();
    let mut rest = xml;
    while let Some(s) = rest.find("<disk ") {
        let Some(e) = rest[s..].find("</disk>").map(|i| s + i + "</disk>".len()) else { break };
        out.push_str(&rest[..s]);
        let mut block = rest[s..e].to_string();
        let src = block
            .find("<source file=")
            .and_then(|i| {
                let q = block[i + 13..].chars().next()?;
                let v = &block[i + 14..];
                v.find(q).map(|j| v[..j].to_string())
            });
        if let Some(p) = src
            && let Some(base) = overlay_base(vm, &p)
        {
            block = remove_elements(&block.replacen(&p, &base, 1), "backingStore");
            dropped.push(p);
        }
        out.push_str(&block);
        rest = &rest[e..];
    }
    out.push_str(rest);
    (out, dropped)
}

/// Volumes of `pool` that are snapshot overlays of `vm` (never the base
/// disk, the seed ISO or a shared base image).
pub fn overlay_vols(vm: &str, names: &[String]) -> Vec<String> {
    names.iter().filter(|n| overlay_base(vm, &format!("/x/{n}")).is_some()).cloned().collect()
}

/// Drop the external snapshots of `vm`: metadata, then the domain pointed
/// back at its base files, then the overlay volumes. Used before a restore
/// and when the VM is deleted or reinstalled (overlays used to leak).
pub async fn drop_snapshots(hv: &Hv, vm: &str) -> Result<Vec<String>, String> {
    let mut warnings = Vec::new();
    let sl = virsh(hv, &["snapshot-list", vm, "--name"]).await;
    if sl.ok() {
        for snap in sl.out.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let d = virsh(hv, &["snapshot-delete", vm, snap, "--metadata"]).await;
            if !d.ok() {
                warnings.push(err_of(&d, &format!("snapshot {snap} metadata")));
            }
        }
    }
    let x = virsh(hv, &["dumpxml", "--inactive", vm]).await;
    if !x.ok() {
        return Err(err_of(&x, "dumpxml"));
    }
    let (xml, dropped) = strip_overlays(&x.out, vm);
    if !dropped.is_empty() {
        let t = crate::pubip::TmpXml::new(&xml)?;
        let p = t.path();
        let d = virsh(hv, &["define", p.as_str()]).await;
        if !d.ok() {
            return Err(err_of(&d, "cannot point the disks back at their base files (define)"));
        }
    }
    // Overlays are next to their base: refresh and clean the pools involved.
    let mut pools: HashSet<String> = HashSet::new();
    pools.extend(vm_pool(vm));
    for p in &dropped {
        if let Some(base) = overlay_base(vm, p)
            && let Ok((pool, _)) = vol_of_path(hv, &base).await
        {
            pools.insert(pool);
        }
    }
    for pool in pools {
        let _ = virsh(hv, &["pool-refresh", &pool]).await;
        let l = virsh(hv, &["vol-list", &pool]).await;
        if !l.ok() {
            continue;
        }
        for v in overlay_vols(vm, &parse_vol_names(&l.out)) {
            let d = virsh(hv, &["vol-delete", "--pool", &pool, &v]).await;
            if !d.ok() {
                warnings.push(err_of(&d, &format!("overlay {pool}/{v}")));
            }
        }
    }
    Ok(warnings)
}

/// Pools holding the files of `vm` (every disk/cdrom source, plus its pool
/// row), read while the domain still exists.
pub async fn vm_volume_pools(hv: &Hv, vm: &str) -> Vec<String> {
    let mut pools: Vec<String> = vm_pool(vm).into_iter().collect();
    let r = virsh(hv, &["domblklist", vm, "--details"]).await;
    if r.ok() {
        for d in crate::parse::parse_domblklist(&r.out).into_iter().filter(|d| d.source.starts_with('/')) {
            if let Ok((pool, _)) = vol_of_path(hv, &d.source).await
                && !pools.contains(&pool)
            {
                pools.push(pool);
            }
        }
    }
    pools
}

/// After the domain is undefined: delete its disk `<vm>.qcow2` and every
/// snapshot overlay of it (`<vm>.<snap>`, `<vm>-seed.<snap>`) in `pools`.
/// Deleting only `<vm>.qcow2` leaked the overlays - or, when a snapshot was
/// active, deleted the overlay and leaked the base.
pub async fn delete_vm_volumes(hv: &Hv, vm: &str, pools: &[String]) -> Vec<String> {
    let mut warnings = Vec::new();
    let disk = format!("{vm}.qcow2");
    for pool in pools {
        let _ = virsh(hv, &["pool-refresh", pool]).await;
        let l = virsh(hv, &["vol-list", pool]).await;
        if !l.ok() {
            warnings.push(err_of(&l, &format!("vol-list {pool}")));
            continue;
        }
        let names = parse_vol_names(&l.out);
        let mut victims = overlay_vols(vm, &names);
        if names.contains(&disk) {
            victims.push(disk.clone());
        }
        for v in victims {
            let d = virsh(hv, &["vol-delete", "--pool", pool, &v]).await;
            if !d.ok() {
                warnings.push(err_of(&d, &format!("disk {pool}/{v}")));
            }
        }
    }
    warnings
}

/// Restore = snapshots dropped (their overlays would sit on top of the
/// restored disk), then the disk volume recreated from the backup by
/// libvirt. The backup is never touched: if the copy fails after the old
/// disk was removed, restoring again finishes the job.
async fn restore_inner(hv: &Hv, vm: &str, file: &str) -> Result<(), String> {
    if !valid_backup_file(file) || !backup_belongs(vm, file) {
        return Err("not a backup of this VM".into());
    }
    if !disk_quiescent(&vm_state(hv, vm).await?) {
        return Err("power off the VM first".into());
    }
    ensure_backup_pool(hv).await?;
    let i = virsh(hv, &["vol-info", "--pool", BACKUP_POOL, file]).await;
    if !i.ok() {
        return Err(format!("backup {file} not found"));
    }
    drop_snapshots(hv, vm).await?;
    let disk = main_disk_path(hv, vm).await?;
    let (pool, vol) = match vol_of_path(hv, &disk).await {
        Ok(pv) => pv,
        // Left without a disk by an interrupted restore: recreate it in the
        // pool whose directory holds that path.
        Err(e) => (pool_of_dir(hv, &disk).await.ok_or(e)?, disk.rsplit('/').next().unwrap_or_default().to_string()),
    };
    let _ = virsh(hv, &["vol-delete", "--pool", &pool, &vol]).await;
    let xml = crate::pubip::TmpXml::new(&qcow2_vol_xml(&vol))?;
    let x = xml.path();
    let r = virsh_long(hv, &["vol-create-from", &pool, x.as_str(), file, "--inputpool", BACKUP_POOL]).await;
    if !r.ok() {
        return Err(format!("{} - the backup {file} is intact: restore it again", err_of(&r, "copy (vol-create-from)")));
    }
    Ok(())
}

/// Delete one backup of `vm`.
pub async fn delete_backup(hv: &Hv, vm: &str, file: &str) -> Result<(), String> {
    if !valid_backup_file(file) || !backup_belongs(vm, file) {
        return Err("not a backup of this VM".into());
    }
    ensure_backup_pool(hv).await?;
    let r = virsh(hv, &["vol-delete", "--pool", BACKUP_POOL, file]).await;
    if r.ok() { Ok(()) } else { Err(err_of(&r, "vol-delete")) }
}

// ---------------------------------------------------------------- snapshot revert

/// Clean snapshot restore (job): graceful shutdown → wait "shut off" →
/// revert (retry `--force`) → verify → restart if it was running.
pub async fn run_snapshot_revert(hv: Hv, vm: String, snap: String, id: String, _guard: BusyGuard) {
    let t = audit_prefix(&hv);
    let dname = vm_disp(&vm);
    match revert_inner(&hv, &vm, &snap).await {
        Ok((restarted, warnings)) => {
            jobs::finish(&id, Ok(Some(serde_json::json!({ "snapshot": snap, "restarted": restarted, "warnings": warnings }))));
            let detail = if warnings.is_empty() { format!("{snap} ok") } else { format!("{snap} (warnings: {})", warnings.join("; ")) };
            audit("revert", &format!("{t}{dname}"), &detail, None);
            notify("vm.reverted", serde_json::json!({ "hv": hv.name, "vm": dname, "snapshot": snap, "ok": true, "warnings": warnings }));
        }
        Err(e) => {
            jobs::finish(&id, Err(e.clone()));
            audit("revert", &format!("{t}{dname}"), &format!("{snap} failed: {e}"), None);
            notify("vm.reverted", serde_json::json!({ "hv": hv.name, "vm": dname, "snapshot": snap, "ok": false, "error": e }));
        }
    }
}

async fn revert_inner(hv: &Hv, vm: &str, snap: &str) -> Result<(bool, Vec<String>), String> {
    let state = vm_state(hv, vm).await?;
    if state.is_empty() {
        return Err("VM not found".into());
    }
    if state.contains("crashed") {
        return Err("VM is crashed - force it off first, then restore".into());
    }
    let was_up = state.contains("running") || state.contains("paused") || state.contains("pmsuspended");
    let mut warnings: Vec<String> = Vec::new();
    if was_up {
        let sd = virsh(hv, &["shutdown", vm]).await;
        if !sd.ok() {
            return Err(format!("graceful shutdown failed: {}", exit_msg(&sd)));
        }
        let mut off = false;
        for _ in 0..60 {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if vm_state(hv, vm).await.unwrap_or_default().contains("shut off") {
                off = true;
                break;
            }
        }
        if !off {
            return Err("VM did not shut down within 60s - stop it manually (or force-off) and retry the restore".into());
        }
    }
    let mut r = virsh(hv, &["snapshot-revert", vm, snap]).await;
    let mut forced = false;
    if !r.ok() {
        r = virsh(hv, &["snapshot-revert", vm, snap, "--force"]).await;
        forced = r.ok();
    }
    if !r.ok() {
        if was_up {
            let _ = virsh(hv, &["start", vm]).await;
        }
        return Err(if r.err.is_empty() { "snapshot-revert failed".into() } else { r.err });
    }
    if forced {
        warnings.push("memory state not restored (disk only)".into());
    }
    let cur = virsh(hv, &["snapshot-current", vm, "--name"]).await;
    let current = if cur.ok() { cur.out.lines().next().unwrap_or("").trim().to_string() } else { String::new() };
    if !current.is_empty() && current != snap {
        warnings.push(format!("libvirt reports current snapshot '{current}'"));
    }
    if was_up {
        let st = virsh(hv, &["start", vm]).await;
        if !st.ok() {
            warnings.push(format!("restored, but restart failed: {}", exit_msg(&st)));
        } else {
            let mut up = false;
            for _ in 0..30 {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if vm_state(hv, vm).await.unwrap_or_default().contains("running") {
                    up = true;
                    break;
                }
            }
            if !up {
                warnings.push("VM started but not running yet".into());
            }
        }
    }
    Ok((was_up, warnings))
}

// ---------------------------------------------------------------- scheduled snapshots

/// `auto-YYYYMMDD-HHMM`, exactly. the TS rotation treated EVERY name
/// starting with `auto-` as automatic, so a manual `auto-before-upgrade`
/// (sorting after the digits) was counted as the newest automatic snapshot
/// and real ones were deleted to make room for it - or it was deleted itself
/// ("manual ones are sacred").
pub fn is_auto_snapshot(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("auto-") else { return false };
    let b = rest.as_bytes();
    b.len() == 13 && b[8] == b'-' && b.iter().enumerate().all(|(i, c)| i == 8 || c.is_ascii_digit())
}

/// Automatic snapshots to delete so that `keep` newest remain.
pub fn auto_snapshot_victims(names: &[String], keep: u32) -> Vec<String> {
    let mut auto: Vec<&String> = names.iter().filter(|n| is_auto_snapshot(n)).collect();
    auto.sort();
    auto.reverse();
    auto.into_iter().skip(keep.max(1) as usize).cloned().collect()
}

/// `virsh snapshot-list <vm> --parent`: (name, parent). Rows are
/// `name  YYYY-MM-DD HH:MM:SS +ZZZZ  state  [parent]`.
pub fn parse_snapshot_parents(out: &str) -> Vec<(String, Option<String>)> {
    out.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let date_ok = f.get(1).is_some_and(|d| d.len() == 10 && d.as_bytes()[4] == b'-');
            (date_ok && (5..=6).contains(&f.len())).then(|| (f[0].to_string(), f.get(5).map(|p| p.to_string())))
        })
        .collect()
}

/// Auto snapshots to delete, in a deletable order. After a revert, the
/// snapshot reverted to has two children and libvirt refuses to delete it
/// ("deletion of external disk snapshot with multiple children snapshots not
/// supported", seen on h2): the rotation failed on it every day for good
/// while auto snapshots piled up. The abandoned branch's auto snapshots go
/// first (newest first: leaves before parents), then `keep` applies to the
/// current lineage. Manual snapshots are never touched.
pub fn rotation_plan(rows: &[(String, Option<String>)], current: Option<&str>, keep: u32) -> Vec<String> {
    let parent: HashMap<&str, &str> = rows.iter().filter_map(|(n, p)| p.as_deref().map(|p| (n.as_str(), p))).collect();
    let mut lineage: HashSet<&str> = HashSet::new();
    let mut cur = current;
    while let Some(c) = cur {
        if !lineage.insert(c) {
            break;
        }
        cur = parent.get(c).copied();
    }
    let all: Vec<String> = rows.iter().map(|(n, _)| n.clone()).collect();
    if current.is_none() || lineage.is_empty() {
        return auto_snapshot_victims(&all, keep);
    }
    let mut dead: Vec<String> = all.iter().filter(|n| is_auto_snapshot(n) && !lineage.contains(n.as_str())).cloned().collect();
    dead.sort();
    dead.reverse();
    let live: Vec<String> = all.iter().filter(|n| lineage.contains(n.as_str())).cloned().collect();
    dead.into_iter().chain(auto_snapshot_victims(&live, keep)).collect()
}

pub fn auto_snapshot_name() -> String {
    let d = local_now();
    format!("auto-{:04}{:02}{:02}-{:02}{:02}", d.year, d.month, d.day, d.hour, d.minute)
}

/// Scheduled disk-only atomic snapshot + retention of auto-* only.
pub async fn run_auto_snapshot(hv: &Hv, vm: &str, keep: u32) {
    let snap = auto_snapshot_name();
    let t = audit_prefix(hv);
    let dname = vm_disp(vm);
    let target = format!("{t}{dname}");
    if !virsh(hv, &["dominfo", vm]).await.ok() {
        audit("snapshot", &target, "scheduled snapshot skipped: unknown VM", None);
        return;
    }
    let r = virsh(hv, &["snapshot-create-as", vm, &snap, "--disk-only", "--atomic", "--description", "auto (scheduled)"]).await;
    if !r.ok() {
        audit("snapshot", &target, &format!("scheduled {snap} failed: {}", r.err), None);
        notify("vm.snapshot", serde_json::json!({ "hv": hv.name, "vm": dname, "snapshot": snap, "ok": false, "error": r.err }));
        return;
    }
    audit("snapshot", &target, &format!("scheduled {snap} ok"), None);
    notify("vm.snapshot", serde_json::json!({ "hv": hv.name, "vm": dname, "snapshot": snap, "ok": true, "scheduled": true }));
    let ls = virsh(hv, &["snapshot-list", vm, "--parent"]).await;
    if !ls.ok() {
        return;
    }
    let cur = virsh(hv, &["snapshot-current", vm, "--name"]).await;
    let current = cur.ok().then(|| cur.out.trim().to_string()).filter(|c| !c.is_empty());
    for old in rotation_plan(&parse_snapshot_parents(&ls.out), current.as_deref(), keep) {
        let del = virsh(hv, &["snapshot-delete", vm, &old]).await;
        audit("snapshot-delete", &target, &format!("{old} (auto rotation) -> {}", if del.ok() { "ok".to_string() } else { del.err }), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(n: &str) -> Backup {
        Backup { name: n.into(), size: 1 }
    }

    #[test]
    fn rotation_after_a_revert() {
        // Real `snapshot-list --parent` layout (h2): a1 reverted to, a2 abandoned.
        let out = " Name                   Creation Time               State           Parent\n\
-----------------------------------------------------------------------------------------\n \
auto-20261201-0300   2026-12-01 03:00:00 +0100   disk-snapshot\n \
auto-20261202-0300   2026-12-02 03:00:00 +0100   disk-snapshot   auto-20261201-0300\n \
manual               2026-12-02 12:00:00 +0100   disk-snapshot   auto-20261202-0300\n \
auto-20261203-0300   2026-12-03 03:00:00 +0100   disk-snapshot   auto-20261201-0300\n \
auto-20261204-0300   2026-12-04 03:00:00 +0100   disk-snapshot   auto-20261203-0300\n";
        let rows = parse_snapshot_parents(out);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0], ("auto-20261201-0300".to_string(), None));
        assert_eq!(rows[4].1.as_deref(), Some("auto-20261203-0300"));
        // Abandoned branch: its auto snapshot first (manual kept), then the
        // oldest of the current lineage beyond keep=2.
        assert_eq!(rotation_plan(&rows, Some("auto-20261204-0300"), 2), ["auto-20261202-0300", "auto-20261201-0300"]);
        assert_eq!(rotation_plan(&rows, Some("auto-20261204-0300"), 7), ["auto-20261202-0300"]);
        // No current snapshot known: the old rule.
        assert_eq!(rotation_plan(&rows, None, 3), ["auto-20261201-0300"]);
    }

    #[test]
    fn backups_belong_only_to_their_vm() {
        assert!(backup_belongs("web", "web-20240101-120000.qcow2"));
        assert!(!backup_belongs("web", "web-prod-20240101-120000.qcow2"), "other VM");
        assert!(!backup_belongs("web", "web-2024-0101-120000.qcow2"));
        assert!(!backup_belongs("web", "web-20240101-120000.qcow2.part"));
        assert!(!backup_belongs("web", "webx-20240101-120000.qcow2"));
        let u = "0b9e7f3c-6f1d-4c1e-9a7a-2f8d1c3b4a5e";
        assert!(backup_belongs(u, &format!("{u}-20250102-030405.qcow2")));
    }

    #[test]
    fn rotation_keeps_newest_of_this_vm_only() {
        let all = vec![
            b("web-20240101-000000.qcow2"),
            b("web-prod-20250101-000000.qcow2"),
            b("web-20240301-000000.qcow2"),
            b("web-20240201-000000.qcow2"),
            b("web-prod-20200101-000000.qcow2"),
        ];
        let mine = select_backups(all, "web");
        assert_eq!(mine.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(), ["web-20240301-000000.qcow2", "web-20240201-000000.qcow2", "web-20240101-000000.qcow2"]);
        assert_eq!(rotation_victims(&mine, 2), vec!["web-20240101-000000.qcow2"]);
        assert_eq!(rotation_victims(&mine, 0).len(), 2, "keep is at least 1");
        assert!(rotation_victims(&mine, 30).is_empty());
    }

    #[test]
    fn libvirt_volume_listing() {
        let out = " Name                                      Path\n-------------------------------------------------------------------------------\n web-20240101-000000.qcow2   /var/lib/libvirt/backups/web-20240101-000000.qcow2\n web-prod-20240101-000000.qcow2   /var/lib/libvirt/backups/web-prod-20240101-000000.qcow2\n\n";
        assert_eq!(parse_vol_names(out), vec!["web-20240101-000000.qcow2", "web-prod-20240101-000000.qcow2"]);
        let info = "Name:           web-20240101-000000.qcow2\nType:           file\nCapacity:       21474836480 bytes\nAllocation:     2516582400 bytes\n";
        assert_eq!(parse_vol_allocation(info), 2516582400);
        assert_eq!(parse_vol_allocation("garbage"), 0);
    }

    const U: &str = "2d773bf4-8808-4504-8bb1-b448a941081f";

    #[test]
    fn snapshot_overlays_of_a_vm() {
        // libvirt: `<path without extension>.<snapshot>` next to the base.
        assert_eq!(overlay_base(U, &format!("/img/{U}.auto-20261225")).as_deref(), Some(format!("/img/{U}.qcow2").as_str()));
        assert_eq!(overlay_base(U, &format!("/img/{U}.1792709720")).as_deref(), Some(format!("/img/{U}.qcow2").as_str()));
        assert_eq!(overlay_base(U, &format!("/iso/{U}-seed.snap1")).as_deref(), Some(format!("/iso/{U}-seed.iso").as_str()));
        assert_eq!(overlay_base(U, &format!("/img/{U}.qcow2")), None, "the base itself");
        assert_eq!(overlay_base(U, &format!("/iso/{U}-seed.iso")), None);
        assert_eq!(overlay_base(U, "/img/base-debian13.qcow2"), None, "shared base images are never ours");
        assert_eq!(overlay_base(U, &format!("/b/{U}-20261225-120000.qcow2")), None, "a backup is not an overlay");
        let names: Vec<String> = [format!("{U}.qcow2"), format!("{U}.s1"), format!("{U}-seed.iso"), format!("{U}-seed.s1"), "base-debian13.qcow2".into(), "other.s1".into()].into();
        assert_eq!(overlay_vols(U, &names), vec![format!("{U}.s1"), format!("{U}-seed.s1")]);
    }

    #[test]
    fn disks_pointed_back_at_their_base() {
        let xml = format!(
            "<domain><devices>\
<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/img/{U}.s2'/><backingStore type='file'><format type='qcow2'/><source file='/img/{U}.s1'/><backingStore type='file'><format type='qcow2'/><source file='/img/{U}.qcow2'/><backingStore/></backingStore></backingStore><target dev='hda' bus='ide'/></disk>\
<disk type='file' device='cdrom'><source file='/iso/{U}-seed.s2'/><backingStore/><target dev='hdb' bus='ide'/><readonly/></disk>\
<disk type='file' device='disk'><source file='/img/other.qcow2'/><backingStore/><target dev='hdc'/></disk>\
</devices></domain>"
        );
        let (out, dropped) = strip_overlays(&xml, U);
        assert_eq!(dropped, vec![format!("/img/{U}.s2"), format!("/iso/{U}-seed.s2")]);
        assert!(out.contains(&format!("<source file='/img/{U}.qcow2'/><target dev='hda'")), "{out}");
        assert!(out.contains(&format!("<source file='/iso/{U}-seed.iso'/><target dev='hdb'")), "{out}");
        assert!(out.contains("<source file='/img/other.qcow2'/><backingStore/>"), "foreign disks untouched: {out}");
        assert_eq!(out.matches("<backingStore").count(), 1, "{out}");
        assert_eq!(remove_elements("<a><bs><x/><bs>in</bs></bs><bs/><bsx/></a>", "bs"), "<a><bsx/></a>");
    }
    #[test]
    fn backup_file_validation() {
        assert!(valid_backup_file("web-20240101-000000.qcow2"));
        for bad in ["../x.qcow2", "a/b.qcow2", "x.img", ".qcow2", "-rf.qcow2", "a b.qcow2", ""] {
            assert!(!valid_backup_file(bad), "{bad}");
        }
    }

    #[test]
    fn quiescence() {
        assert!(disk_quiescent("shut off"));
        for st in ["running", "paused", "pmsuspended", "in shutdown", "idle", "crashed", ""] {
            assert!(!disk_quiescent(st), "{st}");
        }
    }

    #[test]
    fn auto_snapshot_rotation_spares_manual_names() {
        let names: Vec<String> = ["auto-20240101-0100", "auto-before-upgrade", "auto-20240102-0100", "manual", "auto-20240103-0100"].iter().map(|s| s.to_string()).collect();
        assert!(!is_auto_snapshot("auto-before-upgrade"));
        assert!(is_auto_snapshot("auto-20240101-0100"));
        assert_eq!(auto_snapshot_victims(&names, 1), vec!["auto-20240102-0100", "auto-20240101-0100"]);
        assert_eq!(auto_snapshot_victims(&names, 2), vec!["auto-20240101-0100"]);
        assert!(is_auto_snapshot(&auto_snapshot_name()));
    }

    #[test]
    fn busy_guard_is_exclusive_and_released() {
        let hv = Hv { id: "x".into(), name: "n1".into(), uri: String::new(), ssh: String::new(), pool: "default".into(), remote: false };
        let g = try_busy(&hv, "vm-busy-test").unwrap();
        assert!(is_busy(&hv, "vm-busy-test"));
        assert!(try_busy(&hv, "vm-busy-test").is_none());
        let other = Hv { name: "n2".into(), ..hv.clone() };
        assert!(try_busy(&other, "vm-busy-test").is_some(), "per hypervisor");
        drop(g);
        assert!(!is_busy(&hv, "vm-busy-test"));
        assert!(try_busy(&hv, "vm-busy-test").is_some());
    }

    #[test]
    fn ts_tag_shape() {
        let t = ts_tag();
        assert!(backup_belongs("x", &format!("x-{t}.qcow2")), "{t}");
    }
}
