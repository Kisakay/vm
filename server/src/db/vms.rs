//! VM ownership (`vm_owners`), quotas (`vm_quota`), meta (`vm_meta`),
//! identities (`vm_names`) and "pending setup" reservations (`vm_pending`).

use super::{Db, now_ms, unique_violation};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

/// Backup quota when none is configured.
pub const DEFAULT_QUOTA: i64 = 3;

/// VM meta (camelCase JSON, as the TS `VmMeta`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VmMeta {
    pub pool: String,
    pub description: String,
    pub expires_at: Option<String>,
    /// Guest account for the SSH command ("" = unknown).
    #[serde(default)]
    pub ssh_user: String,
}

impl Default for VmMeta {
    fn default() -> Self {
        VmMeta { pool: "default".into(), description: String::new(), expires_at: None, ssh_user: String::new() }
    }
}

/// One `listVmMeta()` entry (camelCase JSON).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VmMetaEntry {
    pub vm: String,
    pub pool: String,
    pub description: String,
    pub expires_at: Option<String>,
}

/// Partial meta update. `None` = unchanged; for `expires_at`,
/// `Some(None)` clears the expiry.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct VmMetaPatch {
    pub pool: Option<String>,
    pub description: Option<String>,
    pub expires_at: Option<Option<String>>,
    pub ssh_user: Option<String>,
}

/// "Pending setup" reservation (camelCase JSON, as the TS `PendingVm`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingVm {
    pub id: String,
    pub display: String,
    pub description: String,
    pub expires_at: Option<String>,
    pub owner: String,
    pub cpu: i64,
    pub mem: i64,
    pub disk: i64,
    pub pool: String,
    pub quota: Option<i64>,
    pub created_at: i64,
    /// Network attachments to restore (reservations made by a reinstall).
    /// Never sent to clients: `None` = legacy behaviour (NIC on `default`).
    #[serde(skip)]
    pub reinstall_net: Option<ReinstallNet>,
}

/// Input of [`Db::create_pending`] (`Omit<PendingVm, "createdAt">`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NewPendingVm {
    pub id: String,
    pub display: String,
    pub description: String,
    pub expires_at: Option<String>,
    pub owner: String,
    pub cpu: i64,
    pub mem: i64,
    pub disk: i64,
    pub pool: String,
    pub quota: Option<i64>,
    pub reinstall_net: Option<ReinstallNet>,
}

/// One NIC of a reinstalled VM, as read from its domain XML before undefine.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedNic {
    /// `network` or `bridge`.
    pub kind: String,
    /// libvirt network name, or host bridge name.
    pub source: String,
    pub mac: String,
    pub model: Option<String>,
    /// nwfilter name (`clean-traffic`), and its `IP` parameter.
    pub filter: Option<String>,
    pub filter_ip: Option<String>,
}

/// The public IP a reinstalled VM held (the row keeps pointing at `prev_vm`
/// until the setup is finished, then it is rebound to the new domain).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedPublicIp {
    pub address: String,
    pub mac: String,
    pub nic_added: bool,
    pub dedicated: bool,
}

/// What a reinstall keeps of the old domain's networking (`vm_pending.reinstall_net`, JSON).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReinstallNet {
    /// libvirt name (uuid) of the destroyed domain.
    pub prev_vm: String,
    pub nics: Vec<SavedNic>,
    pub public_ip: Option<SavedPublicIp>,
}

fn non_empty_or(s: Option<String>, dflt: &str) -> String {
    match s {
        Some(s) if !s.is_empty() => s,
        _ => dflt.to_string(),
    }
}

fn empty_to_none(s: Option<String>) -> Option<String> {
    s.filter(|s| !s.is_empty())
}

impl PendingVm {
    fn from_row(r: &Row<'_>) -> rusqlite::Result<PendingVm> {
        Ok(PendingVm {
            id: r.get("id")?,
            display: r.get("display")?,
            description: r.get::<_, Option<String>>("description")?.unwrap_or_default(),
            expires_at: empty_to_none(r.get("expires_at")?),
            owner: r.get("owner")?,
            cpu: r.get("cpu")?,
            mem: r.get("mem")?,
            disk: r.get("disk")?,
            pool: non_empty_or(r.get("pool")?, "default"),
            quota: r.get("quota")?,
            created_at: r.get("created_at")?,
            // Unreadable JSON (hand-edited row) = refuse later rather than
            // silently recreating on `default`: kept as an empty marker.
            reinstall_net: r
                .get::<_, Option<String>>("reinstall_net")?
                .map(|j| serde_json::from_str(&j).unwrap_or(ReinstallNet { prev_vm: String::new(), nics: Vec::new(), public_ip: None })),
        })
    }
}

const PENDING_COLS: &str = "id, display, description, expires_at, owner, cpu, mem, disk, pool, quota, created_at, reinstall_net";

fn read_meta(c: &Connection, vm: &str) -> rusqlite::Result<VmMeta> {
    Ok(c.query_row(
        "SELECT pool, description, expires_at, ssh_user FROM vm_meta WHERE vm = ?",
        [vm],
        |r| {
            Ok(VmMeta {
                pool: non_empty_or(r.get(0)?, "default"),
                description: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                expires_at: empty_to_none(r.get(2)?),
                ssh_user: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        },
    )
    .optional()?
    .unwrap_or_default())
}

impl Db {
    // ---------- ownership + quotas ----------

    pub fn owned_vms(&self, user_id: &str) -> rusqlite::Result<Vec<String>> {
        let c = self.conn();
        let mut st = c.prepare("SELECT vm FROM vm_owners WHERE user_id = ? ORDER BY vm")?;
        st.query_map([user_id], |r| r.get(0))?.collect()
    }

    pub fn vm_owner(&self, vm: &str) -> rusqlite::Result<Option<String>> {
        self.conn()
            .query_row("SELECT user_id FROM vm_owners WHERE vm = ?", [vm], |r| r.get(0))
            .optional()
    }

    pub fn assign_vm(&self, vm: &str, user_id: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "INSERT INTO vm_owners(vm, user_id, assigned_at) VALUES(?,?,?) ON CONFLICT(vm) DO UPDATE SET user_id = excluded.user_id, assigned_at = excluded.assigned_at",
            params![vm, user_id, now_ms()],
        )?;
        Ok(())
    }

    /// TS semantics, for a VM that is being DELETED (or reinstalled): drops
    /// ownership + quota + meta, in one transaction. Do NOT use it to
    /// merely take a VM away from an account - use [`Db::release_vm`].
    pub fn unassign_vm(&self, vm: &str) -> rusqlite::Result<()> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        tx.execute("DELETE FROM vm_owners WHERE vm = ?", [vm])?;
        tx.execute("DELETE FROM vm_quota WHERE vm = ?", [vm])?;
        tx.execute("DELETE FROM vm_meta WHERE vm = ?", [vm])?;
        tx.commit()
    }

    /// Ownership only: the VM still exists, so its storage pool, description,
    /// expiry and backup quota are kept. For "uncheck a VM from an
    /// account" and hard-delete-without-transfer. Returns true if it had an owner.
    pub fn release_vm(&self, vm: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute("DELETE FROM vm_owners WHERE vm = ?", [vm])? > 0)
    }

    /// Backup quota (default 3 if unconfigured).
    pub fn vm_quota(&self, vm: &str) -> rusqlite::Result<i64> {
        Ok(self
            .conn()
            .query_row("SELECT max_backups FROM vm_quota WHERE vm = ?", [vm], |r| r.get(0))
            .optional()?
            .unwrap_or(DEFAULT_QUOTA))
    }

    pub fn set_vm_quota(&self, vm: &str, max: i64) -> rusqlite::Result<()> {
        self.conn().execute(
            "INSERT INTO vm_quota(vm, max_backups) VALUES(?,?) ON CONFLICT(vm) DO UPDATE SET max_backups = excluded.max_backups",
            params![vm, max],
        )?;
        Ok(())
    }

    // ---------- meta (pool, description, expiry) ----------

    /// Storage pool chosen at creation ("default" if unknown/empty).
    pub fn vm_pool(&self, vm: &str) -> rusqlite::Result<String> {
        Ok(non_empty_or(
            self.conn()
                .query_row("SELECT pool FROM vm_meta WHERE vm = ?", [vm], |r| r.get(0))
                .optional()?
                .flatten(),
            "default",
        ))
    }

    /// The pool recorded for `vm`, if any (no "default" fallback: that pool
    /// does not exist on every node, audit 2026-12-25).
    pub fn vm_pool_row(&self, vm: &str) -> rusqlite::Result<Option<String>> {
        Ok(self
            .conn()
            .query_row("SELECT pool FROM vm_meta WHERE vm = ?", [vm], |r| r.get::<_, Option<String>>(0))
            .optional()?
            .flatten()
            .filter(|p| !p.is_empty()))
    }

    pub fn set_vm_pool(&self, vm: &str, pool: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "INSERT INTO vm_meta(vm, pool) VALUES(?,?) ON CONFLICT(vm) DO UPDATE SET pool = excluded.pool",
            params![vm, pool],
        )?;
        Ok(())
    }

    /// Meta of a VM; missing row = defaults.
    pub fn get_vm_meta(&self, vm: &str) -> rusqlite::Result<VmMeta> {
        read_meta(&self.conn(), vm)
    }

    /// Partial update (read-modify-write inside one transaction).
    pub fn set_vm_meta(&self, vm: &str, patch: &VmMetaPatch) -> rusqlite::Result<()> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        let cur = read_meta(&tx, vm)?;
        let pool = patch.pool.clone().unwrap_or(cur.pool);
        let description = patch.description.clone().unwrap_or(cur.description);
        let expires_at = match &patch.expires_at {
            Some(v) => v.clone(),
            None => cur.expires_at,
        };
        let ssh_user = patch.ssh_user.clone().unwrap_or(cur.ssh_user);
        tx.execute(
            "INSERT INTO vm_meta(vm, pool, description, expires_at, ssh_user) VALUES(?,?,?,?,?) ON CONFLICT(vm) DO UPDATE SET pool = excluded.pool, description = excluded.description, expires_at = excluded.expires_at, ssh_user = excluded.ssh_user",
            params![vm, pool, description, expires_at, ssh_user],
        )?;
        tx.commit()
    }

    /// All metas (expiry loop).
    pub fn list_vm_meta(&self) -> rusqlite::Result<Vec<VmMetaEntry>> {
        let c = self.conn();
        let mut st = c.prepare("SELECT vm, pool, description, expires_at FROM vm_meta")?;
        st.query_map([], |r| {
            Ok(VmMetaEntry {
                vm: r.get(0)?,
                pool: non_empty_or(r.get(1)?, "default"),
                description: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                expires_at: empty_to_none(r.get(3)?),
            })
        })?
        .collect()
    }

    // ---------- pending setup ----------

    /// Reserve a display name without a libvirt domain. In ONE transaction:
    /// refuses (UNIQUE violation) a display already used by a real VM
    /// identity - the TS caller checked `resolveVmId` BEFORE an awaited
    /// `virsh dominfo`, leaving a window - or by another pending.
    pub fn create_pending(&self, p: &NewPendingVm) -> rusqlite::Result<PendingVm> {
        let row = PendingVm {
            id: p.id.clone(),
            display: p.display.clone(),
            description: p.description.clone(),
            expires_at: p.expires_at.clone(),
            owner: p.owner.clone(),
            cpu: p.cpu,
            mem: p.mem,
            disk: p.disk,
            pool: p.pool.clone(),
            quota: p.quota,
            created_at: now_ms(),
            reinstall_net: p.reinstall_net.clone(),
        };
        let net_json = match &row.reinstall_net {
            Some(n) => Some(serde_json::to_string(n).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?),
            None => None,
        };
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        let taken: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM vm_names WHERE display = ?1 OR uuid = ?1)",
            [&row.display],
            |r| r.get(0),
        )?;
        if taken {
            return Err(unique_violation("vm_pending.display: name already used by a VM"));
        }
        tx.execute(
            "INSERT INTO vm_pending(id, display, description, expires_at, owner, cpu, mem, disk, pool, quota, created_at, reinstall_net) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                row.id, row.display, row.description, row.expires_at, row.owner, row.cpu, row.mem,
                row.disk, row.pool, row.quota, row.created_at, net_json
            ],
        )?;
        tx.commit()?;
        Ok(row)
    }

    pub fn get_pending(&self, id: &str) -> rusqlite::Result<Option<PendingVm>> {
        self.conn()
            .query_row(&format!("SELECT {PENDING_COLS} FROM vm_pending WHERE id = ?"), [id], PendingVm::from_row)
            .optional()
    }

    pub fn list_pending(&self) -> rusqlite::Result<Vec<PendingVm>> {
        let c = self.conn();
        let mut st = c.prepare(&format!("SELECT {PENDING_COLS} FROM vm_pending ORDER BY created_at"))?;
        st.query_map([], PendingVm::from_row)?.collect()
    }

    pub fn pending_display_exists(&self, display: &str) -> rusqlite::Result<bool> {
        self.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM vm_pending WHERE display = ?)",
            [display],
            |r| r.get(0),
        )
    }

    pub fn get_pending_by_display(&self, display: &str) -> rusqlite::Result<Option<PendingVm>> {
        self.conn()
            .query_row(
                &format!("SELECT {PENDING_COLS} FROM vm_pending WHERE display = ?"),
                [display],
                PendingVm::from_row,
            )
            .optional()
    }

    pub fn delete_pending(&self, id: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute("DELETE FROM vm_pending WHERE id = ?", [id])? > 0)
    }

    // ---------- identities (libvirt name = uuid, display in DB) ----------

    /// Register / rename a VM identity. Refused (UNIQUE violation) when the
    /// display is taken, when the display equals ANOTHER VM's uuid, or when
    /// a new uuid equals another VM's display: `resolve_vm_id` matches uuids
    /// first, so either case would make a name point at the wrong VM.
    pub fn set_vm_name(&self, uuid: &str, display: &str) -> rusqlite::Result<()> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        let shadow: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM vm_names WHERE uuid = ?2 AND uuid != ?1)
                 OR (NOT EXISTS(SELECT 1 FROM vm_names WHERE uuid = ?1)
                     AND EXISTS(SELECT 1 FROM vm_names WHERE display = ?1))",
            params![uuid, display],
            |r| r.get(0),
        )?;
        if shadow {
            return Err(unique_violation("vm_names: name would shadow another VM identity"));
        }
        tx.execute(
            "INSERT INTO vm_names(uuid, display) VALUES(?,?) ON CONFLICT(uuid) DO UPDATE SET display = excluded.display",
            params![uuid, display],
        )?;
        tx.commit()
    }

    pub fn get_vm_display(&self, uuid: &str) -> rusqlite::Result<Option<String>> {
        self.conn()
            .query_row("SELECT display FROM vm_names WHERE uuid = ?", [uuid], |r| r.get(0))
            .optional()
    }

    /// uuid or display → uuid (an exact uuid match wins). None if unknown.
    pub fn resolve_vm_id(&self, input: &str) -> rusqlite::Result<Option<String>> {
        self.conn()
            .query_row(
                "SELECT uuid FROM vm_names WHERE uuid = ?1 OR display = ?1 ORDER BY (uuid = ?1) DESC LIMIT 1",
                [input],
                |r| r.get(0),
            )
            .optional()
    }

    pub fn delete_vm_name(&self, uuid: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute("DELETE FROM vm_names WHERE uuid = ?", [uuid])? > 0)
    }

    /// Backfill legacy VMs (uuid = display = libvirt name) without
    /// overwriting existing rows, in ONE transaction. Returns the
    /// names that could NOT be registered because their name is already some
    /// other VM's display (they resolve to that other VM - the caller should
    /// warn); names already registered as a uuid are not reported.
    pub fn backfill_vm_names<S: AsRef<str>>(&self, names: &[S]) -> rusqlite::Result<Vec<String>> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        let mut conflicts = Vec::new();
        {
            let mut ins = tx.prepare("INSERT INTO vm_names(uuid, display) VALUES(?1, ?1) ON CONFLICT DO NOTHING")?;
            let mut known = tx.prepare("SELECT EXISTS(SELECT 1 FROM vm_names WHERE uuid = ?)")?;
            for n in names {
                let n = n.as_ref();
                if n.is_empty() {
                    continue;
                }
                if ins.execute([n])? == 0 && !known.query_row([n], |r| r.get::<_, bool>(0))? {
                    conflicts.push(n.to_string());
                }
            }
        }
        tx.commit()?;
        if !conflicts.is_empty() {
            tracing::warn!(
                "[vm_names] domains not registered (name already used as the display of another VM): {}",
                conflicts.join(", ")
            );
        }
        Ok(conflicts)
    }
}
