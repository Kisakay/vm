//! Persisted metrics (port of `src/metrics.ts`): sqlite `STATS_DB_FILE`.
//! Recording loop + host net history - TODO port (group C).

use crate::config::cfg;
use std::sync::{Mutex, OnceLock};

static MDB: OnceLock<Option<Mutex<rusqlite::Connection>>> = OnceLock::new();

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
    let cols: Vec<String> = c.prepare("PRAGMA table_info(samples)")?.query_map([], |r| r.get::<_, String>(1))?.filter_map(Result::ok).collect();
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

/// Start the recording loop - TODO (group C).
pub fn start() {}

#[cfg(test)]
mod tests {
    use super::*;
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
}
