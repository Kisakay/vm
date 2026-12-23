//! Users/accounts SQLite database - port of `src/users.ts` + `src/store.ts`.
//!
//! The production file is an EXISTING `users.db` created by the Bun version:
//! table/column names, types, defaults and PRAGMAs are kept identical, and
//! every additive migration (`ALTER TABLE … ADD COLUMN`) is replayed
//! idempotently. The `CREATE TABLE` texts are copied verbatim from the TS so a
//! fresh Rust-created database has the same `sqlite_master` as a Bun one.
//!
//! Differences with the TS are all bug fixes.
#![allow(dead_code)]

mod api_tokens;
mod hypervisors;
mod pubip;
mod sessions;
mod ssh_keys;
mod tokens;
mod users;
mod vms;

#[cfg(test)]
mod tests;

// Public API for the route modules (unused until they are ported).
pub use api_tokens::ApiTokenRow;
#[allow(unused_imports)]
pub use hypervisors::{HypervisorPatch, HypervisorRow};
#[allow(unused_imports)]
pub use pubip::{Assignment, EdgeDef, EdgeRow, PublicIpRow};
#[allow(unused_imports)]
pub use sessions::SessionRow;
#[allow(unused_imports)]
pub use ssh_keys::SshKeyRow;
#[allow(unused_imports)]
pub use tokens::{ConsumedToken, PeekedToken, TokenRow};
#[allow(unused_imports)]
pub use users::{EmailChangeRow, PublicUser, UserRow};
#[allow(unused_imports)]
pub use vms::{DEFAULT_QUOTA, NewPendingVm, PendingVm, ReinstallNet, SavedNic, SavedPublicIp, VmMeta, VmMetaEntry, VmMetaPatch};

use rusqlite::Connection;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Handle on `users.db`. All access goes through one connection guarded by a
/// mutex: each `Db` method is therefore atomic with respect to the other
/// methods of the same process; multi-statement writes additionally use a
/// transaction so they are atomic across processes and crash-safe.
pub struct Db {
    conn: Mutex<Connection>,
}

/// Milliseconds since the Unix epoch (`Date.now()`).
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// sha256 hex of a token (`shaToken`).
pub fn sha_token(token: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// 16 hex chars (8 random bytes) - `newId`.
pub fn new_id() -> String {
    let b: [u8; 8] = rand::random();
    hex::encode(b)
}

/// 32 hex chars (16 random bytes, 128 bits) - `newRawToken`.
pub fn new_raw_token() -> String {
    let b: [u8; 16] = rand::random();
    hex::encode(b)
}

/// True when `e` is a UNIQUE / PRIMARY KEY constraint violation (the TS
/// callers mapped those to HTTP 409 "already exists / already in use").
pub fn is_unique_violation(e: &rusqlite::Error) -> bool {
    match e {
        rusqlite::Error::SqliteFailure(f, _) => {
            f.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                || f.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
        }
        _ => false,
    }
}

/// Build a UNIQUE-violation error (same shape as SQLite's own) for checks
/// done in Rust inside a transaction.
pub(crate) fn unique_violation(msg: &str) -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE),
        Some(msg.to_string()),
    )
}

/// First `max` characters (Unicode scalar values) of `s`. JS `.slice(0, n)`
/// counts UTF-16 units and can cut a surrogate pair in half (see D-4); this
/// never splits a character.
pub(crate) fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

// ---------- schema (verbatim from users.ts) ----------

const SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS users(
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user', totp_secret TEXT,
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS vm_owners(
    vm TEXT PRIMARY KEY, user_id TEXT NOT NULL, assigned_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS vm_quota(
    vm TEXT PRIMARY KEY, max_backups INTEGER NOT NULL DEFAULT 3);",
    "CREATE TABLE IF NOT EXISTS vm_meta(
    vm TEXT PRIMARY KEY, pool TEXT NOT NULL DEFAULT 'default');",
    "CREATE TABLE IF NOT EXISTS acct_tokens(
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    kind TEXT NOT NULL, expires INTEGER NOT NULL);",
    "CREATE INDEX IF NOT EXISTS idx_tokens_user ON acct_tokens(user_id);",
    "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS hypervisors(
    id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, uri TEXT NOT NULL,
    ssh TEXT NOT NULL DEFAULT '', pool TEXT NOT NULL DEFAULT 'default',
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS user_ssh_keys(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL,
    key_type TEXT NOT NULL, key_b64 TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL);",
    "CREATE INDEX IF NOT EXISTS idx_sshkeys_user ON user_ssh_keys(user_id);",
    "CREATE TABLE IF NOT EXISTS vm_names(
    uuid TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL);",
    "CREATE TABLE IF NOT EXISTS user_sessions(
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
    email TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires INTEGER NOT NULL,
    ip TEXT NOT NULL DEFAULT '', client TEXT NOT NULL DEFAULT '{}', label TEXT NOT NULL DEFAULT '');",
    "CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);",
    // Created lazily by the TS (ensureEmailChangeTable / ensurePendingTable);
    // created eagerly here with the same DDL - see D-5.
    "CREATE TABLE IF NOT EXISTS email_changes(
    user_id TEXT PRIMARY KEY, new_email TEXT NOT NULL, code_hash TEXT NOT NULL,
    expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS vm_pending(
    id TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL, description TEXT NOT NULL DEFAULT '',
    expires_at TEXT, owner TEXT NOT NULL, cpu INTEGER NOT NULL, mem INTEGER NOT NULL,
    disk INTEGER NOT NULL, pool TEXT NOT NULL DEFAULT 'default', quota INTEGER, created_at INTEGER NOT NULL);",
    // Public IPs relayed by an edge VPS (KisaVM 2.2, docs/public-ips.md).
    "CREATE TABLE IF NOT EXISTS edges(
    id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, ssh TEXT NOT NULL,
    out_iface TEXT NOT NULL DEFAULT 'ens3', wg_iface TEXT NOT NULL DEFAULT 'wg0',
    node TEXT NOT NULL, subnet TEXT NOT NULL, network TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 0, sync_ok INTEGER, sync_at INTEGER NOT NULL DEFAULT 0,
    sync_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS public_ips(
    address TEXT PRIMARY KEY, edge_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '', vm TEXT, hv TEXT, internal TEXT, mac TEXT,
    nic_added INTEGER NOT NULL DEFAULT 0, dedicated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_pubip_vm ON public_ips(vm) WHERE vm IS NOT NULL;",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_pubip_internal ON public_ips(edge_id, internal) WHERE internal IS NOT NULL;",
];

/// Additive column migrations: (table, column, DDL) - `ensureUserColumns` +
/// `ensureVmMetaColumns`.
const COLUMN_MIGRATIONS: &[(&str, &str, &str)] = &[
    ("users", "first_name", "TEXT NOT NULL DEFAULT ''"),
    ("users", "last_name", "TEXT NOT NULL DEFAULT ''"),
    ("users", "avatar", "TEXT NOT NULL DEFAULT ''"),
    ("users", "updated_at", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "totp_pending", "TEXT"),
    ("vm_meta", "description", "TEXT NOT NULL DEFAULT ''"),
    ("vm_meta", "expires_at", "TEXT"),
    // KisaVM 2.2: guest user shown in the SSH command (cloud-init user, or set by the owner).
    ("vm_meta", "ssh_user", "TEXT NOT NULL DEFAULT ''"),
    // KisaVM 2.2: NICs (networks + MACs) and public IP a reinstall keeps.
    ("vm_pending", "reinstall_net", "TEXT"),
];

fn table_columns(conn: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    let mut st = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols = st
        .query_map([], |r| r.get::<_, String>("name"))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(cols)
}

impl Db {
    /// Open (or create) `users.db`: parent dir, PRAGMAs, schema, migrations.
    pub fn open(path: &str) -> rusqlite::Result<Db> {
        if let Some(parent) = Path::new(path).parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|e| {
                rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
                    Some(format!("cannot create {}: {e}", parent.display())),
                )
            })?;
        }
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    /// In-memory database (tests).
    pub fn open_in_memory() -> rusqlite::Result<Db> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> rusqlite::Result<Db> {
        // Concurrent writes (API + timers): wait for the lock instead of failing.
        conn.busy_timeout(Duration::from_millis(5000))?;
        // `PRAGMA journal_mode` returns a row ("wal", or "memory" in RAM).
        let _mode: String = conn.query_row("PRAGMA journal_mode = WAL;", [], |r| r.get(0))?;
        Self::migrate(&mut conn)?;
        Ok(Db { conn: Mutex::new(conn) })
    }

    /// Schema + additive migrations in ONE transaction (SQLite DDL is
    /// transactional): either everything is applied or nothing.
    fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
        let tx = conn.transaction()?;
        for ddl in SCHEMA.iter().chain(api_tokens::SCHEMA) {
            tx.execute_batch(ddl)?;
        }
        for (table, col, ddl) in COLUMN_MIGRATIONS {
            if !table_columns(&tx, table)?.iter().any(|c| c == col) {
                tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {ddl}"))?;
            }
        }
        tx.commit()
    }

    /// Lock the connection (a poisoned mutex is recovered: SQLite state is
    /// consistent by itself, a panic mid-call at worst rolled back a tx).
    pub(crate) fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }
}

// ---------- global accessor (store.ts) ----------

/// Minimum delay between two open attempts after a failure. The TS retried
/// on EVERY call (mkdir + open per request, and per VM in list payloads via
/// vmDisp) - see D-10. Here: success is cached forever; a failure is retried
/// at most every 30 s, so a DB fixed by the operator comes back without a
/// restart, but a broken path does not turn every request into syscalls.
const UDB_RETRY: Duration = Duration::from_secs(30);

struct UdbState {
    last_fail: Option<Instant>,
    warned: bool,
}

static UDB_OK: OnceLock<Db> = OnceLock::new();
static UDB_STATE: Mutex<UdbState> = Mutex::new(UdbState { last_fail: None, warned: false });

/// Shared `users.db` handle, or `None` when the database is unusable
/// (accounts disabled - the error is logged once).
pub fn udb() -> Option<&'static Db> {
    if let Some(d) = UDB_OK.get() {
        return Some(d);
    }
    let mut st = UDB_STATE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(d) = UDB_OK.get() {
        return Some(d);
    }
    if let Some(t) = st.last_fail
        && t.elapsed() < UDB_RETRY
    {
        return None;
    }
    let path = &crate::config::cfg().users_db;
    match Db::open(path) {
        Ok(db) => {
            if st.warned {
                tracing::info!("[users] database {path} usable again; accounts re-enabled");
            }
            st.last_fail = None;
            Some(UDB_OK.get_or_init(|| db))
        }
        Err(e) => {
            st.last_fail = Some(Instant::now());
            if !st.warned {
                st.warned = true;
                tracing::error!("[users] database unusable ({path}): {e}; accounts disabled");
            }
            None
        }
    }
}

/// uuid or display → libvirt uuid. Fallback: the input as-is (unknown name
/// or DB unavailable) - `vmIdOf`.
pub fn vm_id_of(input: &str) -> String {
    udb()
        .and_then(|d| d.resolve_vm_id(input).ok().flatten())
        .unwrap_or_else(|| input.to_string())
}

/// libvirt uuid → display name. Fallback: the uuid - `vmDisp`.
pub fn vm_disp(id: &str) -> String {
    udb()
        .and_then(|d| d.get_vm_display(id).ok().flatten())
        .unwrap_or_else(|| id.to_string())
}
