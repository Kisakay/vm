//! Scheduled actions + expirations (port of `src/scheduler.ts`).
//!
//! Persisted file (`SCHEDULE_FILE`): `{ "<hv name>": { "<vm uuid>": [ScheduleEntry…] } }`
//! (the legacy single-node format `{ "<vm>": [...] }` is read as the default node).

use crate::audit::{audit, notify};
use crate::config::cfg;
use crate::db::{udb, vm_disp};
use crate::exec::virsh;
use crate::hv::{default_hv, hv_by_name, hvs};
use crate::parse::{LocalTime, ScheduleEntry, is_expired, local_from_unix, schedule_due, today_str};
use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

pub type SchedFile = BTreeMap<String, BTreeMap<String, Vec<ScheduleEntry>>>;

/// Serializes read-modify-write cycles of the schedule file.
static FILE_LOCK: Mutex<()> = Mutex::new(());

fn entries_of(v: &serde_json::Value) -> Vec<ScheduleEntry> {
    v.as_array().map(|a| a.iter().filter_map(|e| serde_json::from_value(e.clone()).ok()).collect()).unwrap_or_default()
}

/// Parse the file content (`Err` = corrupt JSON).
pub fn parse_schedules(text: &str, default_hv_name: &str) -> Result<SchedFile, String> {
    if text.trim().is_empty() {
        return Ok(SchedFile::new());
    }
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("corrupt schedule file: {e}"))?;
    let Some(o) = v.as_object() else { return Err("corrupt schedule file: not an object".into()) };
    let mut out = SchedFile::new();
    if o.values().next().is_some_and(|f| f.is_array()) {
        out.insert(default_hv_name.to_string(), o.iter().map(|(vm, l)| (vm.clone(), entries_of(l))).collect());
        return Ok(out);
    }
    for (hv, by_vm) in o {
        if let Some(m) = by_vm.as_object() {
            out.insert(hv.clone(), m.iter().map(|(vm, l)| (vm.clone(), entries_of(l))).collect());
        }
    }
    Ok(out)
}

fn read_strict_at(file: &str, default_hv_name: &str) -> Result<SchedFile, String> {
    match std::fs::read_to_string(file) {
        Ok(t) => parse_schedules(&t, default_hv_name),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SchedFile::new()),
        Err(e) => Err(format!("schedule file unreadable: {e}")),
    }
}

/// Lenient read (corrupt / unreadable → empty, logged).
pub fn read_schedules() -> SchedFile {
    read_strict_at(&cfg().schedule_file, &default_hv().name).unwrap_or_else(|e| {
        tracing::error!("[sched] {e}");
        SchedFile::new()
    })
}

/// Atomic write (temp file + rename): a crash mid-write used to leave a
/// truncated JSON file.
fn write_atomic(f: &str, all: &SchedFile) -> Result<(), String> {
    let p = std::path::Path::new(f);
    if let Some(d) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let tmp = format!("{f}.{}.tmp", crate::jobs::short_id());
    let body = serde_json::to_string_pretty(all).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, f).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Read-modify-write under a lock. the TS read a corrupt/unreadable
/// file as `{}` and the next PUT wrote back ONLY the edited VM - silently
/// wiping every other VM's schedules on every node. A corrupt file is now an
/// error (500) and is left untouched for the admin to fix.
pub fn update_schedules_at(file: &str, default_hv_name: &str, f: impl FnOnce(&mut SchedFile)) -> Result<(), String> {
    let _g = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = read_strict_at(file, default_hv_name)?;
    f(&mut all);
    write_atomic(file, &all)
}

pub fn update_schedules(f: impl FnOnce(&mut SchedFile)) -> Result<(), String> {
    update_schedules_at(&cfg().schedule_file, &default_hv().name, f)
}

/// Drop one VM's entries (empty node maps removed).
pub fn drop_vm(all: &mut SchedFile, hv_name: &str, vm: &str) {
    if let Some(m) = all.get_mut(hv_name) {
        m.remove(vm);
        if m.is_empty() {
            all.remove(hv_name);
        }
    }
}

/// Schedules of one VM on one node.
pub fn vm_schedules(hv_name: &str, vm: &str) -> Vec<ScheduleEntry> {
    read_schedules().get(hv_name).and_then(|m| m.get(vm)).cloned().unwrap_or_default()
}

/// Forget a deleted VM's schedules. VM deletion/reinstall left them in
/// the file; they kept firing (audit noise every slot) and a later domain
/// reusing the libvirt name (XML import keeps names) inherited them.
pub fn remove_vm_schedules(hv_name: &str, vm: &str) {
    let r = update_schedules(|all| drop_vm(all, hv_name, vm));
    if let Err(e) = r {
        tracing::error!("[sched] cannot drop schedules of {hv_name}/{vm}: {e}");
    }
}

// ---------------------------------------------------------------- loop

/// Local minute key `YYYY-MM-DD HH:MM`: identifies a wall-clock slot.
pub fn minute_key(t: &LocalTime) -> String {
    format!("{} {:02}:{:02}", today_str(t), t.hour, t.minute)
}

/// Epoch minutes to evaluate after `last` up to `now` (catch-up bounded).
pub fn minutes_to_run(last: i64, now: i64, max_catchup: i64) -> std::ops::RangeInclusive<i64> {
    let start = (last + 1).max(now - max_catchup + 1);
    start..=now
}

/// Due `(hv, vm, entry)` for one local minute. Entries of an unknown
/// hypervisor are skipped (the TS fell back to the DEFAULT node, so
/// after removing a node its VMs' schedules ran against same-named domains
/// of the default node).
pub fn due_at<'a>(all: &'a SchedFile, t: &LocalTime, known_hv: &dyn Fn(&str) -> bool) -> Vec<(&'a str, &'a str, &'a ScheduleEntry)> {
    let mut out = Vec::new();
    for (hv, by_vm) in all {
        if !known_hv(hv) {
            continue;
        }
        for (vm, list) in by_vm {
            for e in schedule_due(list, t) {
                out.push((hv.as_str(), vm.as_str(), e));
            }
        }
    }
    out
}

/// "Already fired" memory, bounded (entries older than 2 days dropped).
#[derive(Default)]
pub struct Fired {
    m: HashMap<String, i64>,
}

impl Fired {
    /// True the first time `key` is seen.
    pub fn first(&mut self, key: String, now_min: i64) -> bool {
        if self.m.len() > 10_000 || self.m.values().any(|t| now_min - *t > 2 * 1440) {
            self.m.retain(|_, t| now_min - *t <= 2 * 1440);
        }
        if self.m.contains_key(&key) {
            return false;
        }
        self.m.insert(key, now_min);
        true
    }
    /// Forget `key` (retry later, e.g. node unreachable).
    pub fn forget(&mut self, key: &str) {
        self.m.remove(key);
    }
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.m.len()
    }
}

static FIRED: LazyLock<Mutex<Fired>> = LazyLock::new(|| Mutex::new(Fired::default()));

fn now_secs() -> i64 {
    crate::tickets::now_ms() / 1000
}

/// Spawn the scheduler loop (every 15 s).
///
/// the TS deduplicated on the UTC ISO minute while matching on LOCAL
/// time: on the autumn DST change the repeated local hour has new UTC
/// stamps, so every 02:xx schedule fired TWICE; and a 30 s `setInterval`
/// that drifted or was blocked > 60 s skipped minutes for good. Here each
/// epoch minute since the last tick is evaluated (bounded catch-up) and the
/// dedup key is the LOCAL wall-clock slot.
pub fn start() {
    tokio::spawn(async {
        let mut last = now_secs() / 60 - 1;
        loop {
            let now_min = now_secs() / 60;
            for m in minutes_to_run(last, now_min, 10) {
                fire_minute(m);
            }
            last = last.max(now_min);
            expiry_pass().await;
            tokio::time::sleep(std::time::Duration::from_secs(15)).await;
        }
    });
}

fn fire_minute(epoch_min: i64) {
    let t = local_from_unix(epoch_min * 60);
    let slot = minute_key(&t);
    let all = read_schedules();
    let known = |h: &str| hv_by_name(Some(h)).is_some_and(|x| x.name == h);
    for (hv_name, vm, e) in due_at(&all, &t, &known) {
        let key = format!("{hv_name}/{vm}/{}/{slot}", e.id);
        if !FIRED.lock().unwrap_or_else(|x| x.into_inner()).first(key, epoch_min) {
            continue;
        }
        let Some(hv) = hv_by_name(Some(hv_name)) else { continue };
        let (vm, e) = (vm.to_string(), e.clone());
        tokio::spawn(async move { run_entry(hv, vm, e).await });
    }
}

/// Retention of a scheduled backup. the TS ignored the entry's `keep`
/// (validated 1-30, stored, shown in the UI) and always rotated with the
/// global BACKUP_KEEP.
pub fn backup_keep(e: &ScheduleEntry, global: u32) -> u32 {
    e.keep.unwrap_or(global).max(1)
}

async fn run_entry(hv: crate::types::Hv, vm: String, e: ScheduleEntry) {
    let dvm = vm_disp(&vm);
    let target = format!("{}/{dvm}", hv.name);
    match e.action.as_str() {
        "snapshot" => crate::storage::run_auto_snapshot(&hv, &vm, e.keep.unwrap_or(7)).await,
        "backup" => {
            let Some(guard) = crate::storage::try_busy(&hv, &vm) else {
                audit("schedule", &target, "scheduled backup skipped: another disk job is running", None);
                return;
            };
            let id = crate::jobs::new_job(&format!("scheduled backup {target}"));
            audit("schedule", &target, &format!("scheduled backup started (job {id})"), None);
            let keep = backup_keep(&e, cfg().backup_keep);
            crate::storage::run_backup(hv, vm, id, keep, guard).await;
        }
        action => {
            if matches!(action, "start" | "reboot") && crate::storage::is_busy(&hv, &vm) {
                audit("schedule", &target, &format!("{action} ({}) skipped: disk job running", e.at), None);
                return;
            }
            let r = virsh(&hv, &[action, &vm]).await;
            audit("schedule", &target, &format!("{action} ({}) -> {}", e.at, if r.ok() { "ok".to_string() } else { r.err.clone() }), None);
            notify("vm.scheduled", serde_json::json!({ "hv": hv.name, "vm": dvm, "action": action, "ok": r.ok() }));
        }
    }
}

/// Expired pendings cancelled, expired running VMs shut down and expired
/// containers stopped (once a day).
/// the TS looked expired VMs up on the DEFAULT node only: on any other
/// node they were never powered off (and `dominfo` was retried every 30 s).
async fn expiry_pass() {
    let Some(d) = udb() else { return };
    let today = today_str(&local_from_unix(now_secs()));
    let now_min = now_secs() / 60;
    let first = |k: String| FIRED.lock().unwrap_or_else(|x| x.into_inner()).first(k, now_min);
    for pd in d.list_pending().unwrap_or_default() {
        if !is_expired(pd.expires_at.as_deref(), &today) || !first(format!("exp-pending/{}/{today}", pd.id)) {
            continue;
        }
        let w = crate::routes::pubip::on_pending_dropped(&pd).await;
        let _ = d.delete_pending(&pd.id);
        audit("expiry", &pd.display, &format!("pending cancelled (expired){}", if w.is_empty() { String::new() } else { format!(" - {}", w.join("; ")) }), None);
        notify("vm.expired", serde_json::json!({ "vm": pd.display, "pending": true }));
    }
    for m in d.list_vm_meta().unwrap_or_default() {
        let key = format!("exp-vm/{}/{today}", m.vm);
        if !is_expired(m.expires_at.as_deref(), &today) || !first(key.clone()) {
            continue;
        }
        let found = if crate::incus::is_ct_id(&m.vm) { expire_container(&m.vm).await } else { expire_vm(&m.vm).await };
        if !found {
            // Not found on any node right now (node down?): retry in 10 min,
            // not every tick like the TS.
            let k = key.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(600)).await;
                FIRED.lock().unwrap_or_else(|x| x.into_inner()).forget(&k);
            });
        }
    }
}

/// Expired container: stopped (cleanly) on the node that holds it. False
/// when no Incus node knows it right now.
async fn expire_container(id: &str) -> bool {
    for hv in hvs() {
        if !crate::incus::available(&hv).await {
            continue;
        }
        let Ok(Some(ct)) = crate::incus::get(&hv, id).await else { continue };
        let state = crate::incus::map_state(&ct.status);
        if state != "running" && state != "frozen" {
            return true;
        }
        // A frozen container cannot stop cleanly: thaw it first.
        if state == "frozen" {
            let _ = crate::incus::incus(&hv, &["resume", id]).await;
        }
        // Clean stop first, bounded (the server default waits 600 s and then
        // fails, leaving an expired container running for good when its init
        // ignores SIGPWR), then forced.
        let mut r = crate::incus::incus(&hv, &["stop", "--timeout", "120", id]).await;
        if !r.ok() {
            r = crate::incus::incus(&hv, &["stop", "--force", id]).await;
        }
        let dv = vm_disp(id);
        audit("expiry", &dv, &if r.ok() { "container stopped (expired)".to_string() } else { format!("incus stop failed: {}", r.msg()) }, None);
        notify("ct.expired", serde_json::json!({ "hv": hv.name, "container": dv, "id": id, "ok": r.ok() }));
        return true;
    }
    false
}

/// Expired VM: shut down if running. False when no node knows it.
async fn expire_vm(vm: &str) -> bool {
    for hv in hvs() {
        let st = virsh(&hv, &["dominfo", vm]).await;
        if !st.ok() {
            continue;
        }
        let state = crate::vms::parse_dominfo(&st.out).get("State").cloned().unwrap_or_default().to_lowercase();
        if state != "running" {
            return true;
        }
        let r = virsh(&hv, &["shutdown", vm]).await;
        let dv = vm_disp(vm);
        audit("expiry", &dv, &if r.ok() { "powered off (expired)".to_string() } else { format!("shutdown failed: {}", r.err) }, None);
        notify("vm.expired", serde_json::json!({ "vm": dv, "ok": r.ok() }));
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lt(hour: u32, minute: u32, weekday: u32) -> LocalTime {
        LocalTime { year: 2025, month: 10, day: 26, hour, minute, second: 0, weekday }
    }

    fn entry(id: &str, at: &str, days: &[i64]) -> ScheduleEntry {
        ScheduleEntry { id: id.into(), action: "snapshot".into(), at: at.into(), days: days.to_vec(), enabled: true, keep: Some(3) }
    }

    #[test]
    fn legacy_and_current_formats() {
        let legacy = r#"{"web":[{"id":"a","action":"start","at":"07:00","days":[1]}]}"#;
        let f = parse_schedules(legacy, "node1").unwrap();
        assert_eq!(f["node1"]["web"][0].id, "a");
        assert!(f["node1"]["web"][0].enabled);
        let cur = r#"{"n2":{"vm":[{"id":"b","action":"backup","at":"01:00","days":[0],"keep":2},{"bogus":1}]}}"#;
        let f = parse_schedules(cur, "node1").unwrap();
        assert_eq!(f["n2"]["vm"].len(), 1, "invalid entries skipped");
        assert_eq!(f["n2"]["vm"][0].keep, Some(2));
        assert!(parse_schedules("", "n").unwrap().is_empty());
    }

    #[test]
    fn corrupt_file_is_an_error_not_empty() {
        assert!(parse_schedules("{\"n\":{\"vm\":[", "n").is_err());
        assert!(parse_schedules("[1,2]", "n").is_err());
    }

    #[test]
    fn dst_fall_back_fires_once() {
        // 02:30 local happens twice on the autumn change: same wall-clock
        // slot → same key → one run (the TS keyed on UTC and ran twice).
        let all: SchedFile = [("n".to_string(), [("vm".to_string(), vec![entry("s1", "02:30", &[0])])].into())].into();
        let mut fired = Fired::default();
        let known = |_: &str| true;
        let mut runs = 0;
        for (epoch_min, t) in [(1000, lt(2, 30, 0)), (1060, lt(2, 30, 0))] {
            for (h, v, e) in due_at(&all, &t, &known) {
                if fired.first(format!("{h}/{v}/{}/{}", e.id, minute_key(&t)), epoch_min) {
                    runs += 1;
                }
            }
        }
        assert_eq!(runs, 1);
    }

    #[test]
    fn missed_minutes_are_caught_up_bounded() {
        assert_eq!(minutes_to_run(100, 101, 10).collect::<Vec<_>>(), vec![101]);
        assert_eq!(minutes_to_run(100, 104, 10).collect::<Vec<_>>(), vec![101, 102, 103, 104], "a 4-minute stall replays the 3 skipped minutes");
        assert_eq!(minutes_to_run(100, 100, 10).count(), 0, "same minute twice: nothing new");
        assert_eq!(minutes_to_run(0, 1000, 10).collect::<Vec<_>>(), (991..=1000).collect::<Vec<_>>());
    }

    #[test]
    fn unknown_hypervisor_entries_are_skipped() {
        let all: SchedFile = [
            ("gone".to_string(), [("web".to_string(), vec![entry("x", "03:00", &[1])])].into()),
            ("here".to_string(), [("web".to_string(), vec![entry("y", "03:00", &[1]), entry("z", "04:00", &[1])])].into()),
        ]
        .into();
        let known = |h: &str| h == "here";
        let due = due_at(&all, &lt(3, 0, 1), &known);
        assert_eq!(due.len(), 1);
        assert_eq!((due[0].0, due[0].2.id.as_str()), ("here", "y"));
    }

    #[test]
    fn corrupt_file_is_never_overwritten_and_delete_drops_vm() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("s.json").to_string_lossy().to_string();
        std::fs::write(&f, "{\"n\":{\"other\":[").unwrap();
        assert!(update_schedules_at(&f, "n", |all| {
            all.entry("n".into()).or_default().insert("vm".into(), vec![]);
        })
        .is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "{\"n\":{\"other\":[", "other VMs' schedules not wiped");
        std::fs::remove_file(&f).unwrap();
        update_schedules_at(&f, "n", |all| {
            all.entry("n".into()).or_default().insert("a".into(), vec![entry("x", "01:00", &[1])]);
            all.entry("n".into()).or_default().insert("b".into(), vec![entry("y", "01:00", &[1])]);
        })
        .unwrap();
        update_schedules_at(&f, "n", |all| drop_vm(all, "n", "a")).unwrap();
        let back = parse_schedules(&std::fs::read_to_string(&f).unwrap(), "n").unwrap();
        assert!(!back["n"].contains_key("a") && back["n"].contains_key("b"));
        update_schedules_at(&f, "n", |all| drop_vm(all, "n", "b")).unwrap();
        assert!(parse_schedules(&std::fs::read_to_string(&f).unwrap(), "n").unwrap().is_empty());
    }

    #[test]
    fn scheduled_backup_uses_entry_keep() {
        let mut e = entry("b", "01:00", &[1]);
        e.action = "backup".into();
        e.keep = Some(7);
        assert_eq!(backup_keep(&e, 3), 7);
        e.keep = None;
        assert_eq!(backup_keep(&e, 3), 3);
        assert_eq!(backup_keep(&e, 0), 1);
    }

    #[test]
    fn fired_memory_is_bounded() {
        let mut f = Fired::default();
        assert!(f.first("a".into(), 0));
        assert!(!f.first("a".into(), 1));
        assert!(f.first("b".into(), 3 * 1440));
        assert_eq!(f.len(), 1, "old keys pruned");
    }
}
