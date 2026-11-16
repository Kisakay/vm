//! Hypervisor nodes (P3, non-sensitive config; private keys live on disk).

use super::{Db, new_id, now_ms};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

/// `hypervisors` row (snake_case JSON, as returned by /api/hypervisors).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HypervisorRow {
    pub id: String,
    pub name: String,
    pub uri: String,
    pub ssh: String,
    pub pool: String,
    pub active: i64,
    pub created_at: i64,
}

/// Partial update (`None` = unchanged).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct HypervisorPatch {
    pub name: Option<String>,
    pub uri: Option<String>,
    pub ssh: Option<String>,
    pub pool: Option<String>,
}

impl HypervisorRow {
    fn from_row(r: &Row<'_>) -> rusqlite::Result<HypervisorRow> {
        Ok(HypervisorRow {
            id: r.get("id")?,
            name: r.get("name")?,
            uri: r.get("uri")?,
            ssh: r.get("ssh")?,
            pool: r.get("pool")?,
            active: r.get("active")?,
            created_at: r.get("created_at")?,
        })
    }
}

const HV_COLS: &str = "id, name, uri, ssh, pool, active, created_at";

fn pool_or_default(p: &str) -> String {
    let p = p.trim();
    if p.is_empty() { "default".into() } else { p.into() }
}

impl Db {
    pub fn list_hypervisors(&self) -> rusqlite::Result<Vec<HypervisorRow>> {
        let c = self.conn();
        let mut st = c.prepare(&format!("SELECT {HV_COLS} FROM hypervisors ORDER BY created_at"))?;
        st.query_map([], HypervisorRow::from_row)?.collect()
    }

    pub fn get_hypervisor(&self, id: &str) -> rusqlite::Result<Option<HypervisorRow>> {
        self.conn()
            .query_row(&format!("SELECT {HV_COLS} FROM hypervisors WHERE id = ?"), [id], HypervisorRow::from_row)
            .optional()
    }

    pub fn get_hypervisor_by_name(&self, name: &str) -> rusqlite::Result<Option<HypervisorRow>> {
        self.conn()
            .query_row(&format!("SELECT {HV_COLS} FROM hypervisors WHERE name = ?"), [name], HypervisorRow::from_row)
            .optional()
    }

    /// New node, inactive until trusted. Duplicate name = UNIQUE violation.
    pub fn create_hypervisor(&self, name: &str, uri: &str, ssh: &str, pool: &str) -> rusqlite::Result<HypervisorRow> {
        let row = HypervisorRow {
            id: new_id(),
            name: name.trim().into(),
            uri: uri.trim().into(),
            ssh: ssh.trim().into(),
            pool: pool_or_default(pool),
            active: 0,
            created_at: now_ms(),
        };
        self.conn().execute(
            "INSERT INTO hypervisors(id, name, uri, ssh, pool, active, created_at) VALUES(?,?,?,?,?,?,?)",
            params![row.id, row.name, row.uri, row.ssh, row.pool, row.active, row.created_at],
        )?;
        Ok(row)
    }

    /// Partial update. A URI/SSH change resets `active` to 0 (re-trust).
    /// `Ok(false)` = node not found; a taken name = UNIQUE violation (the TS
    /// reported EVERY error as "name already in use").
    pub fn update_hypervisor(&self, id: &str, patch: &HypervisorPatch) -> rusqlite::Result<bool> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        let cur = tx
            .query_row(&format!("SELECT {HV_COLS} FROM hypervisors WHERE id = ?"), [id], HypervisorRow::from_row)
            .optional()?;
        let Some(cur) = cur else { return Ok(false) };
        let name = patch.name.as_deref().unwrap_or(&cur.name).trim().to_string();
        let uri = patch.uri.as_deref().unwrap_or(&cur.uri).trim().to_string();
        let ssh = patch.ssh.as_deref().unwrap_or(&cur.ssh).trim().to_string();
        let pool = pool_or_default(patch.pool.as_deref().unwrap_or(&cur.pool));
        let active = if uri != cur.uri || ssh != cur.ssh { 0 } else { cur.active };
        tx.execute(
            "UPDATE hypervisors SET name = ?, uri = ?, ssh = ?, pool = ?, active = ? WHERE id = ?",
            params![name, uri, ssh, pool, active, id],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn set_hypervisor_active(&self, id: &str, active: bool) -> rusqlite::Result<()> {
        self.conn()
            .execute("UPDATE hypervisors SET active = ? WHERE id = ?", params![active as i64, id])?;
        Ok(())
    }

    pub fn delete_hypervisor(&self, id: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute("DELETE FROM hypervisors WHERE id = ?", [id])? > 0)
    }
}
