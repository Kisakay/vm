//! Storage: pools, volumes, backups, snapshot jobs (port of `src/storage.ts`).
//!
//! Every function takes the hypervisor explicitly. In the TS several helpers
//! (`vmState`, `volPath`, `runAutoSnapshot`, `resolvePool`) silently used the
//! "current" node of the async context, i.e. the DEFAULT node when called
//! from the scheduler.

use crate::audit::{audit, notify};
use crate::config::cfg;
use crate::db::{udb, vm_disp};
use crate::exec::{run, s, ssh_run, virsh};
use crate::hv::audit_prefix;
use crate::jobs;
use crate::parse::{local_now, parse_hv_pool_path, parse_pool_list, parse_snapshot_list};
use crate::types::Hv;
use serde::Serialize;
use std::collections::HashSet;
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

fn vm_pool(vm: &str) -> String {
    udb().and_then(|d| d.vm_pool(vm).ok()).unwrap_or_else(|| "default".into())
}

pub async fn ensure_backup_dir(hv: &Hv) {
    let dir = &cfg().backup_dir;
    if hv.remote {
        let _ = ssh_run(hv, &["mkdir", "-p", dir]).await;
    } else {
        let _ = tokio::fs::create_dir_all(dir).await;
    }
}

pub async fn vol_path(hv: &Hv, pool: &str, vol: &str) -> Result<String, String> {
    let r = virsh(hv, &["vol-path", "--pool", pool, vol]).await;
    if !r.ok() {
        return Err(if r.err.is_empty() { "volume not found".into() } else { r.err });
    }
    Ok(r.out.lines().next().unwrap_or("").trim().to_string())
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
    if req.is_none() {
        if let Some(p) = pools.iter().find(|p| active(&p.state)) {
            return Ok(PoolPick { pool: p.name.clone(), auto: true });
        }
    }
    let names: Vec<&str> = pools.iter().map(|p| p.name.as_str()).collect();
    let avail = if names.is_empty() { "(none)".to_string() } else { names.join(", ") };
    Err(format!("pool '{want}' not found on hypervisor (pools: {avail})"))
}

// ---------------------------------------------------------------- backups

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

/// Parse `ls -l --block-size=1 --time-style=+%s` output: regular files only.
pub fn parse_backup_ls(out: &str) -> Vec<Backup> {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^-\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\d+\s+(.+)$").expect("re"));
    out.lines()
        .filter_map(|l| RE.captures(l))
        .map(|c| Backup { name: c[2].to_string(), size: c[1].parse().unwrap_or(0) })
        .collect()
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

/// Backups of `vm` (newest first). The time column is forced to an epoch
/// (`--time-style=+%s`) so the parser does not depend on the host locale.
pub async fn list_backups(hv: &Hv, vm: &str) -> Vec<Backup> {
    ensure_backup_dir(hv).await;
    let dir = cfg().backup_dir.clone();
    let args = ["ls", "-l", "--block-size=1", "--time-style=+%s", dir.as_str()];
    let r = if hv.remote {
        match ssh_run(hv, &args).await {
            Ok(o) => o,
            Err(_) => return vec![],
        }
    } else {
        run(&s(&args)).await
    };
    if !r.ok() {
        return vec![];
    }
    select_backups(parse_backup_ls(&r.out), vm)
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

async fn run_on(hv: &Hv, args: &[&str]) -> crate::exec::Out {
    if hv.remote {
        match ssh_run(hv, args).await {
            Ok(o) => o,
            Err(e) => crate::exec::Out { code: 1, out: String::new(), err: e.msg },
        }
    } else {
        run(&s(args)).await
    }
}

fn exit_msg(o: &crate::exec::Out) -> String {
    if o.err.is_empty() { format!("exit {}", o.code) } else { o.err.clone() }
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

async fn backup_inner(hv: &Hv, vm: &str, keep: u32) -> Result<String, String> {
    if !disk_quiescent(&vm_state(hv, vm).await?) {
        return Err("power off the VM first (disk is being written)".into());
    }
    let pool = vm_pool(vm);
    let src = vol_path(hv, &pool, &format!("{vm}.qcow2"))
        .await
        .map_err(|_| format!("volume {pool}/{vm}.qcow2 not found (VM not created by this panel?)"))?;
    ensure_backup_dir(hv).await;
    let file = format!("{vm}-{}.qcow2", ts_tag());
    let dst = format!("{}/{file}", cfg().backup_dir);
    let r = run_on(hv, &["qemu-img", "convert", "-O", "qcow2", &src, &dst]).await;
    if !r.ok() {
        return Err(format!("qemu-img: {}", exit_msg(&r)));
    }
    let rows = list_backups(hv, vm).await;
    for old in rotation_victims(&rows, keep) {
        let _ = run_on(hv, &["rm", "-f", &format!("{}/{old}", cfg().backup_dir)]).await;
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

async fn restore_inner(hv: &Hv, vm: &str, file: &str) -> Result<(), String> {
    if !valid_backup_file(file) || !backup_belongs(vm, file) {
        return Err("not a backup of this VM".into());
    }
    if !disk_quiescent(&vm_state(hv, vm).await?) {
        return Err("power off the VM first".into());
    }
    let dst = vol_path(hv, &vm_pool(vm), &format!("{vm}.qcow2")).await.map_err(|_| "target volume not found".to_string())?;
    let src = format!("{}/{file}", cfg().backup_dir);
    let r = run_on(hv, &["qemu-img", "convert", "-O", "qcow2", &src, &dst]).await;
    if !r.ok() {
        return Err(format!("qemu-img: {}", exit_msg(&r)));
    }
    Ok(())
}

/// Delete one backup file of `vm`.
pub async fn delete_backup(hv: &Hv, vm: &str, file: &str) -> Result<(), String> {
    if !valid_backup_file(file) || !backup_belongs(vm, file) {
        return Err("not a backup of this VM".into());
    }
    let r = run_on(hv, &["rm", "-f", &format!("{}/{file}", cfg().backup_dir)]).await;
    if r.ok() { Ok(()) } else { Err(if r.err.is_empty() { "delete failed".into() } else { r.err }) }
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
    let ls = virsh(hv, &["snapshot-list", vm]).await;
    if !ls.ok() {
        return;
    }
    let names: Vec<String> = parse_snapshot_list(&ls.out).into_iter().map(|s| s.name).collect();
    for old in auto_snapshot_victims(&names, keep) {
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
    fn ls_parsing_is_locale_independent() {
        let out = "total 12\n-rw-r--r-- 1 root root 4096 1700000000 web-20240101-000000.qcow2\n-rw-r--r--. 1 qemu qemu 10 1700000001 my file.qcow2\ndrwxr-xr-x 2 root root 4096 1700000000 sub\n";
        let v = parse_backup_ls(out);
        assert_eq!(v, vec![Backup { name: "web-20240101-000000.qcow2".into(), size: 4096 }, Backup { name: "my file.qcow2".into(), size: 10 }]);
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
