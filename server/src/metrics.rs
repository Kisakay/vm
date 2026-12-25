//! Persisted metrics (port of `src/metrics.ts`): sqlite `STATS_DB_FILE`.
//!
//! A background loop records, for every node, one row per running VM
//! (`samples`: rates derived from consecutive libvirt counters) and raw host
//! interface counters (`host_net`: rates derived at read time).
//!
//! Differences with the TS (bug fixes):
//! - CPU % used `Δns / (dt·1e6)` - nanoseconds over *milli*seconds - so
//!   every sample was 1000× too high and clamped to 100 %.
//! - the first tick after a (re)start, a VM boot or a counter reset
//!   recorded fake zero samples; it now only (re)establishes the baseline.
//! - overlapping ticks (slow remote node: one `virsh domstats` per VM
//!   over SSH > interval) piled up concurrently; now one run per node at a
//!   time, one `virsh domstats` call for all VMs, and a timeout.
//! - retention purge ran a full-table scan on every tick for every node;
//!   it now runs hourly on a `t` index.

use crate::config::cfg;
use crate::error::{ApiError, bad};
use crate::exec::{run_timeout, virsh_cmd};
use crate::parse::{DomStats, parse_domstats};
use crate::types::Hv;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::Duration;

static MDB: OnceLock<Option<Mutex<rusqlite::Connection>>> = OnceLock::new();

/// Max points returned by a history query (per series).
pub const MAX_POINTS: usize = 400;
/// Limit of one `virsh` call of the recorder.
const RECORD_TIMEOUT: Duration = Duration::from_secs(60);
/// Retention purge period.
const PURGE_EVERY_MS: i64 = 3_600_000;

/// Open (once) and migrate the metrics DB. Schema identical to the Bun one.
pub fn open_metrics(path: &str) -> rusqlite::Result<rusqlite::Connection> {
    if let Some(parent) = std::path::Path::new(path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let c = rusqlite::Connection::open(path)?;
    init_schema(&c)?;
    Ok(c)
}

pub fn init_schema(c: &rusqlite::Connection) -> rusqlite::Result<()> {
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    let _ = c.pragma_update(None, "journal_mode", "WAL");
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS samples (t INTEGER, vm TEXT, cpu REAL, mem INTEGER, rx REAL, tx REAL, rd REAL, wr REAL, vcpus INTEGER);
         CREATE INDEX IF NOT EXISTS idx_samples ON samples (vm, t);
         CREATE TABLE IF NOT EXISTS host_net (t INTEGER, hv TEXT, iface TEXT, rx INTEGER, tx INTEGER);
         CREATE INDEX IF NOT EXISTS idx_host_net ON host_net (hv, iface, t);",
    )?;
    let has_hv: bool = c
        .prepare("PRAGMA table_info(samples)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .filter_map(Result::ok)
        .any(|n| n == "hv");
    if !has_hv {
        c.execute_batch("ALTER TABLE samples ADD COLUMN hv TEXT DEFAULT 'default'")?;
    }
    // Queries filter on (hv, vm, t): the historic (vm, t) index forced a
    // scan of every node's rows for the same VM name.
    c.execute_batch("CREATE INDEX IF NOT EXISTS idx_samples_hv ON samples (hv, vm, t)")?;
    // the retention purge (`t < ?`) could use none of the indexes.
    c.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_samples_t ON samples (t);
         CREATE INDEX IF NOT EXISTS idx_host_net_t ON host_net (t);",
    )?;
    let cols: Vec<String> =
        c.prepare("PRAGMA table_info(samples)")?.query_map([], |r| r.get::<_, String>(1))?.filter_map(Result::ok).collect();
    for need in ["t", "vm", "cpu", "mem", "rx", "tx", "rd", "wr", "vcpus", "hv"] {
        if !cols.iter().any(|x| x == need) {
            return Err(rusqlite::Error::InvalidColumnName(format!("incomplete schema (missing column {need})")));
        }
    }
    Ok(())
}

/// Shared metrics connection (None when `STATS_DB_FILE` is empty or broken).
pub fn metrics_db() -> Option<&'static Mutex<rusqlite::Connection>> {
    MDB.get_or_init(|| {
        let p = &cfg().stats_db;
        if p.is_empty() {
            return None;
        }
        match open_metrics(p) {
            Ok(c) => Some(Mutex::new(c)),
            Err(e) => {
                tracing::error!("[stats] sqlite unavailable: {e}");
                None
            }
        }
    })
    .as_ref()
}

fn lock(m: &Mutex<rusqlite::Connection>) -> std::sync::MutexGuard<'_, rusqlite::Connection> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------- sampling

/// Raw cumulative counters of one VM at one instant.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Counters {
    pub t_ms: i64,
    pub cpu_ns: u64,
    pub rx: u64,
    pub tx: u64,
    pub rd: u64,
    pub wr: u64,
}

impl Counters {
    pub fn of(t_ms: i64, s: &DomStats) -> Counters {
        Counters {
            t_ms,
            cpu_ns: s.cpu_time_ns,
            rx: s.net.iter().map(|n| n.rx_bytes).sum(),
            tx: s.net.iter().map(|n| n.tx_bytes).sum(),
            rd: s.block.iter().map(|b| b.rd_bytes).sum(),
            wr: s.block.iter().map(|b| b.wr_bytes).sum(),
        }
    }
}

/// One persisted row (units of the TS: cpu %, mem MiB, rx/tx kbit/s,
/// rd/wr KiB/s).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rates {
    pub cpu: f64,
    pub rx: f64,
    pub tx: f64,
    pub rd: f64,
    pub wr: f64,
}

/// CPU % of the VM's allocated capacity: `cpu.time` is cumulative
/// nanoseconds over all vCPUs, so busy fraction = Δns / (Δs · 1e9 · vcpus).
pub fn cpu_pct(delta_ns: u64, dt_s: f64, vcpus: u64) -> f64 {
    if !(dt_s > 0.0) {
        return 0.0;
    }
    (delta_ns as f64 / (dt_s * 1e9) / vcpus.max(1) as f64 * 100.0).clamp(0.0, 100.0)
}

/// Rates between two counter snapshots. None = no usable baseline (first
/// sample, or any counter went backwards: VM rebooted / re-created) - the
/// caller stores `cur` as the new baseline and records nothing.
pub fn rates(prev: Option<&Counters>, cur: &Counters, vcpus: u64) -> Option<Rates> {
    let p = prev?;
    if cur.cpu_ns < p.cpu_ns || cur.rx < p.rx || cur.tx < p.tx || cur.rd < p.rd || cur.wr < p.wr {
        return None;
    }
    // Same floor as the TS (a clock hiccup must not explode the rates).
    let dt = ((cur.t_ms - p.t_ms) as f64 / 1000.0).max(1.0);
    Some(Rates {
        cpu: cpu_pct(cur.cpu_ns - p.cpu_ns, dt, vcpus),
        rx: (cur.rx - p.rx) as f64 / dt * 8.0 / 1000.0,
        tx: (cur.tx - p.tx) as f64 / dt * 8.0 / 1000.0,
        rd: (cur.rd - p.rd) as f64 / dt / 1024.0,
        wr: (cur.wr - p.wr) as f64 / dt / 1024.0,
    })
}

/// Split the output of a multi-domain `virsh domstats` into
/// `(domain, block)` pairs (`Domain: 'name'` headers).
pub fn split_domstats(out: &str) -> Vec<(String, String)> {
    let mut res: Vec<(String, String)> = Vec::new();
    for line in out.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("Domain:") {
            let name = rest.trim().trim_matches(|c| c == '\'' || c == '"').to_string();
            res.push((name, String::new()));
        } else if let Some((_, block)) = res.last_mut() {
            block.push_str(line);
            block.push('\n');
        }
    }
    res.retain(|(n, _)| !n.is_empty());
    res
}

static PREV: LazyLock<Mutex<HashMap<String, Counters>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static RUNNING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
static LAST_PURGE: Mutex<i64> = Mutex::new(0);

fn now_ms() -> i64 {
    crate::tickets::now_ms()
}

/// Turn one domstats snapshot of a node into rows, updating `prev`
/// (keys `hv/vm`). VMs that are no longer running are forgotten.
pub fn sample_rows(
    prev: &mut HashMap<String, Counters>,
    hv_name: &str,
    now: i64,
    doms: &[(String, DomStats)],
) -> Vec<(String, Rates, u64, u64)> {
    let mut rows = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (name, s) in doms {
        let key = format!("{hv_name}/{name}");
        let cur = Counters::of(now, s);
        if let Some(r) = rates(prev.get(&key), &cur, s.vcpus) {
            rows.push((name.clone(), r, (s.mem_used_kib as f64 / 1024.0).round() as u64, s.vcpus));
        }
        prev.insert(key.clone(), cur);
        seen.insert(key);
    }
    let pre = format!("{hv_name}/");
    prev.retain(|k, _| !k.starts_with(&pre) || seen.contains(k));
    rows
}

// ------------------------------------------------------- guest memory stats

/// Guest memory stats period (s) set on VMs that do not report any.
pub const BALLOON_PERIOD_S: u32 = 10;

/// Domains (`hv/vm`) already asked for a stats period by this process.
static PERIOD_ASKED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// Should the balloon stats period be (re)requested for `key`? Only for a
/// running VM whose balloon reports no guest view, once per process (a guest
/// without the driver will never answer: no virsh call every tick).
pub fn needs_period(asked: &mut HashSet<String>, key: &str, s: &DomStats) -> bool {
    !s.mem_from_guest && s.mem_current_kib > 0 && asked.insert(key.to_string())
}

/// VMs created before `stats.period` was set report only `balloon.current`
/// (the allocation): the panel showed 10 GiB used out of 10 GiB forever.
/// Turn the guest stats on, live and in the persistent definition, so the
/// next samples carry the guest's own MemAvailable. Harmless for the guest
/// (one virtio message every period); transient domains get `--live` only.
pub fn ensure_guest_mem_stats(hv: &Hv, vm: &str, s: &DomStats) {
    let key = format!("{}/{vm}", hv.name);
    if !needs_period(&mut PERIOD_ASKED.lock().unwrap_or_else(|e| e.into_inner()), &key, s) {
        return;
    }
    let (hv, vm) = (hv.clone(), vm.to_string());
    tokio::spawn(async move {
        let p = BALLOON_PERIOD_S.to_string();
        let mut o = run_timeout(&virsh_cmd(&hv, &["dommemstat", &vm, "--period", &p, "--live", "--config"]), RECORD_TIMEOUT).await;
        if !o.ok() {
            o = run_timeout(&virsh_cmd(&hv, &["dommemstat", &vm, "--period", &p, "--live"]), RECORD_TIMEOUT).await;
        }
        if o.ok() {
            tracing::info!("[stats] {}/{vm}: guest memory stats enabled (period {p} s)", hv.name);
        } else {
            tracing::warn!("[stats] {}/{vm}: cannot enable guest memory stats: {}", hv.name, o.msg());
        }
    });
}

/// One recording pass for `hv` (VM samples).
/// Err = the node could not be read (drives the recorder's backoff).
pub async fn record_metrics(hv: &Hv) -> Result<(), String> {
    let Some(db) = metrics_db() else { return Ok(()) };
    let o = run_timeout(
        &virsh_cmd(hv, &["domstats", "--list-running", "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"]),
        RECORD_TIMEOUT,
    )
    .await;
    if !o.ok() {
        return Err(o.msg());
    }
    let doms: Vec<(String, DomStats)> = split_domstats(&o.out).into_iter().map(|(n, b)| (n, parse_domstats(&b))).collect();
    for (name, s) in &doms {
        ensure_guest_mem_stats(hv, name, s);
    }
    let now = now_ms();
    let rows = {
        let mut prev = PREV.lock().unwrap_or_else(|e| e.into_inner());
        sample_rows(&mut prev, &hv.name, now, &doms)
    };
    if let Err(e) = insert_samples(&lock(db), &hv.name, now, &rows) {
        tracing::error!("[stats] INSERT failed: {e}");
    }
    Ok(())
}

/// Per-node backoff of the recorder: (consecutive failures, next allowed
/// pass in ms). A node that keeps failing (unreachable, key refused) was hit
/// with two SSH connections every 10 s forever, which also got the panel's
/// address penalised by the node's sshd and flooded the journal.
static BACKOFF: LazyLock<Mutex<HashMap<String, (u32, i64)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const BACKOFF_MAX_MS: i64 = 600_000;

/// Delay before the next pass after `failures` consecutive failures.
pub fn backoff_ms(failures: u32, interval_ms: i64) -> i64 {
    if failures == 0 {
        return 0;
    }
    interval_ms.saturating_mul(1i64 << failures.min(16)).min(BACKOFF_MAX_MS)
}

fn backoff_due(node: &str, now: i64) -> bool {
    BACKOFF.lock().unwrap_or_else(|e| e.into_inner()).get(node).is_none_or(|(_, next)| now >= *next)
}

fn backoff_note(node: &str, res: &Result<(), String>, now: i64) {
    let mut m = BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
    match res {
        Ok(()) => {
            if let Some((n, _)) = m.remove(node) {
                tracing::info!("[stats] {node}: reachable again after {n} failed pass(es)");
            }
        }
        Err(e) => {
            let n = m.get(node).map_or(0, |(n, _)| *n) + 1;
            let wait = backoff_ms(n, cfg().stats_interval_ms as i64);
            // Logged on the first failure and when the delay reaches its cap.
            if n == 1 || (wait == BACKOFF_MAX_MS && backoff_ms(n - 1, cfg().stats_interval_ms as i64) < BACKOFF_MAX_MS) {
                tracing::warn!("[stats] {node}: domstats failed ({e}); next try in {}s", wait / 1000);
            }
            m.insert(node.to_string(), (n, now + wait));
        }
    }
}

pub fn insert_samples(c: &rusqlite::Connection, hv_name: &str, now: i64, rows: &[(String, Rates, u64, u64)]) -> rusqlite::Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let tx = c.unchecked_transaction()?;
    {
        let mut st = tx.prepare_cached("INSERT INTO samples (t,vm,cpu,mem,rx,tx,rd,wr,vcpus,hv) VALUES (?,?,?,?,?,?,?,?,?,?)")?;
        for (vm, r, mem, vcpus) in rows {
            st.execute(rusqlite::params![now, vm, r.cpu, *mem as i64, r.rx, r.tx, r.rd, r.wr, *vcpus as i64, hv_name])?;
        }
    }
    tx.commit()
}

/// Background capture of per-interface byte counters.
pub async fn record_host_net(hv: &Hv) {
    let Some(db) = metrics_db() else { return };
    let ifaces = crate::host::read_net(hv).await;
    if ifaces.is_empty() {
        return;
    }
    let now = now_ms();
    let c = lock(db);
    let res = (|| -> rusqlite::Result<()> {
        let tx = c.unchecked_transaction()?;
        {
            let mut st = tx.prepare_cached("INSERT INTO host_net (t,hv,iface,rx,tx) VALUES (?,?,?,?,?)")?;
            for n in &ifaces {
                st.execute(rusqlite::params![now, hv.name, n.name, n.rx as i64, n.tx as i64])?;
            }
        }
        tx.commit()
    })();
    if let Err(e) = res {
        tracing::error!("[stats] host net failed: {e}");
    }
}

/// Delete rows older than the retention (all nodes: the retention is global).
pub fn purge(c: &rusqlite::Connection, now: i64, retention_days: u64) -> rusqlite::Result<usize> {
    let cutoff = now - (retention_days as i64) * 86_400_000;
    let a = c.execute("DELETE FROM samples WHERE t < ?", [cutoff])?;
    let b = c.execute("DELETE FROM host_net WHERE t < ?", [cutoff])?;
    Ok(a + b)
}

fn purge_if_due() {
    let Some(db) = metrics_db() else { return };
    let now = now_ms();
    {
        let mut last = LAST_PURGE.lock().unwrap_or_else(|e| e.into_inner());
        if now - *last < PURGE_EVERY_MS {
            return;
        }
        *last = now;
    }
    if let Err(e) = purge(&lock(db), now, cfg().stats_retention_days) {
        tracing::error!("[stats] purge failed: {e}");
    }
}

/// Claim the per-node "recording" slot; false if a pass is still running.
fn try_claim(hv: &str) -> bool {
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).insert(hv.to_string())
}

struct Claim(String);
impl Drop for Claim {
    fn drop(&mut self) {
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

/// Start the recording loop (no-op when `STATS_DB_FILE` is empty).
pub fn start() {
    let c = cfg();
    if c.stats_db.is_empty() || c.stats_interval_ms == 0 || metrics_db().is_none() {
        return;
    }
    tracing::info!(
        "[stats] sqlite persistence {} (every {}s, retention {}d)",
        c.stats_db,
        c.stats_interval_ms / 1000,
        c.stats_retention_days
    );
    tokio::spawn(async move {
        let mut iv = tokio::time::interval(Duration::from_millis(cfg().stats_interval_ms));
        iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            iv.tick().await;
            tokio::task::spawn_blocking(purge_if_due);
            for node in crate::hv::hvs() {
                if !backoff_due(&node.name, now_ms()) {
                    continue;
                }
                if !try_claim(&node.name) {
                    tracing::debug!("[stats] {}: previous pass still running, tick skipped", node.name);
                    continue;
                }
                tokio::spawn(async move {
                    let _claim = Claim(node.name.clone());
                    let (res, _) = tokio::join!(record_metrics(&node), record_host_net(&node));
                    backoff_note(&node.name, &res, now_ms());
                });
            }
        }
    });
}

// ---------------------------------------------------------------- queries

/// `?range=` → window length in ms (default "live" = 15 min).
pub fn range_span_ms(range: &str) -> i64 {
    match range {
        "7d" => 7 * 86_400_000,
        "24h" => 86_400_000,
        "1h" => 3_600_000,
        _ => 15 * 60_000,
    }
}

/// Keep every `ceil(len/max)`-th element (TS `filter((_, i) => i % stride === 0)`).
pub fn downsample<T: Clone>(v: &[T], max: usize) -> Vec<T> {
    let stride = v.len().div_ceil(max.max(1)).max(1);
    v.iter().step_by(stride).cloned().collect()
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct VmPoint {
    pub t: i64,
    pub cpu: Option<f64>,
    pub mem: Option<i64>,
    pub rx: Option<f64>,
    pub tx: Option<f64>,
    pub rd: Option<f64>,
    pub wr: Option<f64>,
    pub vcpus: Option<i64>,
}

#[allow(dead_code)]
pub fn vm_points(c: &rusqlite::Connection, hv_name: &str, vm: &str, since_ms: i64) -> rusqlite::Result<Vec<VmPoint>> {
    let mut st = c.prepare_cached("SELECT t,cpu,mem,rx,tx,rd,wr,vcpus FROM samples WHERE vm = ? AND hv = ? AND t >= ? ORDER BY t")?;
    let rows = st.query_map(rusqlite::params![vm, hv_name, since_ms], |r| {
        Ok(VmPoint {
            t: r.get(0)?,
            cpu: r.get(1)?,
            mem: r.get(2)?,
            rx: r.get(3)?,
            tx: r.get(4)?,
            rd: r.get(5)?,
            wr: r.get(6)?,
            vcpus: r.get(7)?,
        })
    })?;
    let all: Vec<VmPoint> = rows.collect::<rusqlite::Result<_>>()?;
    Ok(downsample(&all, MAX_POINTS))
}

/// Called by `routes/vms.rs` (VM group) - unused until that route is wired.
#[allow(dead_code)]
/// `GET /api/vms/:name/history` body: `{ ok: true, points: [...] }`
/// (404 when history is disabled). `vm` = libvirt name (uuid).
pub fn vm_history(hv_name: &str, vm: &str, since_ms: i64) -> Result<serde_json::Value, ApiError> {
    let db = metrics_db().ok_or_else(|| bad("history disabled (empty STATS_DB_FILE)", 404))?;
    let points = vm_points(&lock(db), hv_name, vm, since_ms)?;
    Ok(serde_json::json!({ "ok": true, "points": points }))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct HostNetSeries {
    pub name: String,
    pub rx: Vec<f64>,
    pub tx: Vec<f64>,
    pub times: Vec<i64>,
}

/// Raw counter rows → per-iface kbit/s series (consecutive-sample rates,
/// counter resets skipped), downsampled, busiest (last point) first.
pub fn shape_host_net(rows: &[(i64, String, i64, i64)]) -> Vec<HostNetSeries> {
    let mut by: Vec<(String, Vec<(i64, i64, i64)>)> = Vec::new();
    for (t, iface, rx, tx) in rows {
        match by.iter_mut().find(|(n, _)| n == iface) {
            Some((_, v)) => v.push((*t, *rx, *tx)),
            None => by.push((iface.clone(), vec![(*t, *rx, *tx)])),
        }
    }
    let mut out: Vec<HostNetSeries> = by
        .into_iter()
        .map(|(name, mut pts)| {
            pts.sort_by_key(|p| p.0);
            let (mut rx, mut tx, mut times) = (Vec::new(), Vec::new(), Vec::new());
            for w in pts.windows(2) {
                let (a, b) = (w[0], w[1]);
                let dt = (b.0 - a.0) as f64 / 1000.0;
                if !(dt > 0.0) {
                    continue;
                }
                let (drx, dtx) = (b.1 - a.1, b.2 - a.2);
                if drx < 0 || dtx < 0 {
                    continue;
                }
                rx.push(drx as f64 / dt * 8.0 / 1000.0);
                tx.push(dtx as f64 / dt * 8.0 / 1000.0);
                times.push(b.0);
            }
            HostNetSeries { name, rx: downsample(&rx, MAX_POINTS), tx: downsample(&tx, MAX_POINTS), times: downsample(&times, MAX_POINTS) }
        })
        .collect();
    let last = |s: &HostNetSeries| s.rx.last().copied().unwrap_or(0.0) + s.tx.last().copied().unwrap_or(0.0);
    out.sort_by(|a, b| last(b).partial_cmp(&last(a)).unwrap_or(std::cmp::Ordering::Equal));
    out
}

pub fn host_net_history_in(c: &rusqlite::Connection, hv_name: &str, since_ms: i64) -> rusqlite::Result<Vec<HostNetSeries>> {
    let mut st = c.prepare_cached("SELECT t,iface,rx,tx FROM host_net WHERE hv = ? AND t >= ? ORDER BY iface,t")?;
    let rows: Vec<(i64, String, i64, i64)> = st
        .query_map(rusqlite::params![hv_name, since_ms], |r| {
            Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, Option<i64>>(3)?))
        })?
        .filter_map(|r| match r {
            Ok((Some(t), Some(i), Some(rx), Some(tx))) => Some(Ok((t, i, rx, tx))),
            Ok(_) => None,
            Err(e) => Some(Err(e)),
        })
        .collect::<rusqlite::Result<_>>()?;
    Ok(shape_host_net(&rows))
}

/// Per-iface throughput history of a node (empty when history is disabled).
pub fn host_net_history(hv_name: &str, since_ms: i64) -> Result<Vec<HostNetSeries>, ApiError> {
    let Some(db) = metrics_db() else { return Ok(vec![]) };
    Ok(host_net_history_in(&lock(db), hv_name, since_ms)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_db() -> rusqlite::Connection {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        c
    }

    #[test]
    fn schema_idempotent_and_migrates_old() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE samples (t INTEGER, vm TEXT, cpu REAL, mem INTEGER, rx REAL, tx REAL, rd REAL, wr REAL, vcpus INTEGER)").unwrap();
        init_schema(&c).unwrap();
        init_schema(&c).unwrap();
        c.execute("INSERT INTO samples (t, vm, cpu, mem, rx, tx, rd, wr, vcpus) VALUES (1,'a',0,0,0,0,0,0,1)", []).unwrap();
        let hv: String = c.query_row("SELECT hv FROM samples", [], |r| r.get(0)).unwrap();
        assert_eq!(hv, "default");
    }

    #[test]
    fn cpu_formula_ns_to_percent() {
        // 1 vCPU fully busy for 10 s = 10e9 ns → 100 %.
        assert_eq!(cpu_pct(10_000_000_000, 10.0, 1), 100.0);
        // 2 vCPUs, 1 s of CPU over 10 s → 5 %. (TS formula gave 100 %, clamped.)
        assert!((cpu_pct(1_000_000_000, 10.0, 2) - 5.0).abs() < 1e-9);
        // 0.5 % on 1 vCPU: TS gave 500 % → clamped 100 %.
        assert!((cpu_pct(50_000_000, 10.0, 1) - 0.5).abs() < 1e-9);
        assert_eq!(cpu_pct(1, 0.0, 1), 0.0);
        assert_eq!(cpu_pct(1, f64::NAN, 1), 0.0);
        assert!(cpu_pct(1_000_000_000, 1.0, 0) <= 100.0);
    }

    #[test]
    fn failing_node_backoff() {
        assert_eq!(backoff_ms(0, 10_000), 0);
        assert_eq!(backoff_ms(1, 10_000), 20_000);
        assert_eq!(backoff_ms(2, 10_000), 40_000);
        assert_eq!(backoff_ms(5, 10_000), 320_000);
        assert_eq!(backoff_ms(6, 10_000), 600_000, "capped at 10 min");
        assert_eq!(backoff_ms(99, 10_000), 600_000);
        backoff_note("bo-node", &Err("refused".into()), 1_000);
        assert!(!backoff_due("bo-node", 1_001), "skipped while backing off");
        assert!(backoff_due("bo-node", 1_000 + backoff_ms(1, cfg().stats_interval_ms as i64)));
        backoff_note("bo-node", &Ok(()), 2_000);
        assert!(backoff_due("bo-node", 2_001), "reset after a good pass");
    }

    #[test]
    fn guest_stats_period_asked_once_and_only_when_missing() {
        let mut asked = HashSet::new();
        let alloc_only = DomStats { mem_current_kib: 10 << 20, mem_used_kib: 10 << 20, ..Default::default() };
        let guest = DomStats { mem_current_kib: 10 << 20, mem_used_kib: 2 << 20, mem_from_guest: true, ..Default::default() };
        assert!(needs_period(&mut asked, "h/a", &alloc_only));
        assert!(!needs_period(&mut asked, "h/a", &alloc_only), "never a virsh call every tick");
        assert!(!needs_period(&mut asked, "h/b", &guest), "already reporting");
        assert!(!needs_period(&mut asked, "h/c", &DomStats::default()), "no balloon at all");
    }

    #[test]
    fn recorded_memory_is_the_used_ram() {
        let mut prev = HashMap::new();
        let s = |cpu: u64| DomStats { cpu_time_ns: cpu, vcpus: 1, mem_current_kib: 10 << 20, mem_used_kib: 2 << 20, mem_from_guest: true, ..Default::default() };
        assert!(sample_rows(&mut prev, "h", 0, &[("a".into(), s(0))]).is_empty());
        let rows = sample_rows(&mut prev, "h", 10_000, &[("a".into(), s(1_000_000_000))]);
        assert_eq!(rows[0].2, 2048, "2 GiB used, not the 10 GiB allocated");
    }

    fn ctr(t: i64, cpu: u64, rx: u64) -> Counters {
        Counters { t_ms: t, cpu_ns: cpu, rx, tx: 0, rd: 0, wr: 0 }
    }

    #[test]
    fn rates_need_baseline_and_skip_resets() {
        assert_eq!(rates(None, &ctr(0, 5, 5), 1), None);
        let r = rates(Some(&ctr(0, 0, 0)), &ctr(10_000, 2_000_000_000, 12_500), 2).unwrap();
        assert!((r.cpu - 10.0).abs() < 1e-9);
        assert!((r.rx - 10.0).abs() < 1e-9); // 1250 B/s = 10 kbit/s
        // VM rebooted: counters went backwards → no fake zero row.
        assert_eq!(rates(Some(&ctr(0, 9_000, 0)), &ctr(10_000, 10, 0), 1), None);
        // Zero interval floored to 1 s (no division by zero).
        let z = rates(Some(&ctr(5, 0, 0)), &ctr(5, 0, 1000), 1).unwrap();
        assert_eq!(z.rx, 8.0);
    }

    #[test]
    fn domstats_split_and_rows() {
        let out = "Domain: 'a'\n  cpu.time=1000000000\n  vcpu.current=1\n  balloon.current=2097152\n\nDomain: 'b'\n  cpu.time=5\n  vcpu.current=2\n";
        let parts = split_domstats(out);
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].0, "a");
        let doms: Vec<(String, DomStats)> = parts.into_iter().map(|(n, b)| (n, parse_domstats(&b))).collect();
        assert_eq!(doms[0].1.cpu_time_ns, 1_000_000_000);
        let mut prev = HashMap::new();
        prev.insert("other/a".to_string(), ctr(0, 0, 0));
        prev.insert("n1/gone".to_string(), ctr(0, 0, 0));
        // First pass: baseline only.
        assert!(sample_rows(&mut prev, "n1", 0, &doms).is_empty());
        assert!(!prev.contains_key("n1/gone"), "stopped VM forgotten");
        assert!(prev.contains_key("other/a"), "other node untouched");
        let mut doms2 = doms.clone();
        doms2[0].1.cpu_time_ns = 6_000_000_000;
        doms2[1].1.cpu_time_ns = 5;
        let rows = sample_rows(&mut prev, "n1", 10_000, &doms2);
        assert_eq!(rows.len(), 2);
        assert!((rows[0].1.cpu - 50.0).abs() < 1e-9);
        assert_eq!(rows[0].2, 2048);
        assert_eq!(rows[1].1.cpu, 0.0);
    }

    #[test]
    fn insert_query_downsample_and_purge() {
        let c = mem_db();
        let r = Rates { cpu: 1.5, rx: 2.0, tx: 3.0, rd: 4.0, wr: 5.0 };
        for i in 0..1000i64 {
            insert_samples(&c, "n1", i * 1000, &[("vm".into(), r, 512, 2)]).unwrap();
        }
        insert_samples(&c, "n2", 5000, &[("vm".into(), r, 1, 1)]).unwrap();
        let pts = vm_points(&c, "n1", "vm", 0).unwrap();
        assert_eq!(pts.len(), 334); // stride ceil(1000/400)=3
        assert_eq!(pts[0], VmPoint { t: 0, cpu: Some(1.5), mem: Some(512), rx: Some(2.0), tx: Some(3.0), rd: Some(4.0), wr: Some(5.0), vcpus: Some(2) });
        assert_eq!(vm_points(&c, "n1", "vm", 999_000).unwrap().len(), 1);
        assert_eq!(vm_points(&c, "n2", "vm", 0).unwrap().len(), 1, "per-node isolation");
        let j = serde_json::to_value(&pts[0]).unwrap();
        assert_eq!(j["mem"], 512);
        // Purge: retention 1 day at now = 1 day + 500 s → rows t < 500 000 go.
        let removed = purge(&c, 86_400_000 + 500_000, 1).unwrap();
        // Retention is global: n1's 500 old rows and n2's one (t=5000).
        assert_eq!(removed, 501);
        assert_eq!(vm_points(&c, "n1", "vm", 0).unwrap()[0].t, 500_000);
    }

    #[test]
    fn host_net_shaping() {
        let c = mem_db();
        let ins = |t: i64, i: &str, rx: i64, tx: i64| {
            c.execute("INSERT INTO host_net (t,hv,iface,rx,tx) VALUES (?,?,?,?,?)", rusqlite::params![t, "n1", i, rx, tx]).unwrap();
        };
        ins(0, "eth0", 0, 0);
        ins(1000, "eth0", 1000, 0); // 8 kbit/s
        ins(2000, "eth0", 10, 0); // reset → skipped
        ins(3000, "eth0", 1010, 500);
        ins(0, "lo", 0, 0);
        ins(1000, "lo", 125_000, 0); // 1000 kbit/s
        ins(1000, "lo", 125_000, 0); // dt = 0 → skipped
        let s = host_net_history_in(&c, "n1", 0).unwrap();
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].name, "lo", "busiest first");
        assert_eq!(s[0].rx, vec![1000.0]);
        assert_eq!(s[1].rx, vec![8.0, 8.0]);
        assert_eq!(s[1].tx, vec![0.0, 4.0]);
        assert_eq!(s[1].times, vec![1000, 3000]);
        assert!(host_net_history_in(&c, "other", 0).unwrap().is_empty());
    }

    #[test]
    fn ranges_and_downsample() {
        assert_eq!(range_span_ms("7d"), 604_800_000);
        assert_eq!(range_span_ms("bogus"), 900_000);
        assert_eq!(downsample(&[1, 2, 3, 4, 5], 2), vec![1, 4]);
        assert_eq!(downsample::<i32>(&[], 400), Vec::<i32>::new());
        assert_eq!(downsample(&[1, 2], 400), vec![1, 2]);
    }

    #[test]
    fn single_run_per_node() {
        assert!(try_claim("node-x"));
        assert!(!try_claim("node-x"));
        drop(Claim("node-x".into()));
        assert!(try_claim("node-x"));
        drop(Claim("node-x".into()));
    }
}
