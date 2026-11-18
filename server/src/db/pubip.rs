//! Public IPs relayed by an edge VPS (`edges`, `public_ips`).
//!
//! An edge is a VPS that owns public addresses and forwards each one 1:1
//! (DNAT/SNAT, `edge/kisavm-edge`) through a WireGuard tunnel to an internal
//! address of a libvirt network on one hypervisor node. A public IP row is
//! either free or assigned to ONE VM (libvirt uuid) with its internal address
//! and the MAC of the NIC that holds the DHCP reservation.
//!
//! Invariants enforced by the schema: one public IP per VM, one internal
//! address per edge. Everything else (address formats, subnet membership) is
//! validated by `crate::pubip` before reaching these methods.

use super::{Db, new_id, now_ms};
use rusqlite::{OptionalExtension, Row, params};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EdgeRow {
    pub id: String,
    pub name: String,
    /// `user@host` the panel SSHes to (key: `<ssh dir>/edge-<id>`).
    pub ssh: String,
    pub out_iface: String,
    pub wg_iface: String,
    /// Hypervisor node (name) whose libvirt network holds the tenants.
    pub node: String,
    /// Tenant subnet routed through the tunnel (`10.99.1.0/24`).
    pub subnet: String,
    /// libvirt network on `node` bridging that subnet (`pub-m`).
    pub network: String,
    /// 1 once the host key is pinned (trust); state pushes need it.
    pub active: i64,
    /// Last state push: None = never, Some(1) ok, Some(0) failed.
    pub sync_ok: Option<i64>,
    pub sync_at: i64,
    pub sync_error: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Validated edge definition (create / update).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeDef {
    pub name: String,
    pub ssh: String,
    pub out_iface: String,
    pub wg_iface: String,
    pub node: String,
    pub subnet: String,
    pub network: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PublicIpRow {
    pub address: String,
    pub edge_id: String,
    pub label: String,
    pub notes: String,
    /// libvirt uuid of the VM, None = free.
    pub vm: Option<String>,
    /// Node the VM was on at assignment time.
    pub hv: Option<String>,
    pub internal: Option<String>,
    pub mac: Option<String>,
    /// 1 = the NIC on the edge network was attached by KisaVM (detached on release).
    pub nic_added: i64,
    /// 1 = the VM's NIC(s) on `default` were detached (re-attached on release).
    pub dedicated: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What an assignment writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Assignment {
    pub vm: String,
    pub hv: String,
    pub internal: String,
    pub mac: String,
    pub nic_added: bool,
    pub dedicated: bool,
}

const EDGE_COLS: &str = "id, name, ssh, out_iface, wg_iface, node, subnet, network, active, sync_ok, sync_at, sync_error, created_at, updated_at";
const IP_COLS: &str = "address, edge_id, label, notes, vm, hv, internal, mac, nic_added, dedicated, created_at, updated_at";

impl EdgeRow {
    fn from_row(r: &Row<'_>) -> rusqlite::Result<EdgeRow> {
        Ok(EdgeRow {
            id: r.get("id")?,
            name: r.get("name")?,
            ssh: r.get("ssh")?,
            out_iface: r.get("out_iface")?,
            wg_iface: r.get("wg_iface")?,
            node: r.get("node")?,
            subnet: r.get("subnet")?,
            network: r.get("network")?,
            active: r.get("active")?,
            sync_ok: r.get("sync_ok")?,
            sync_at: r.get("sync_at")?,
            sync_error: r.get("sync_error")?,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
        })
    }
}

impl PublicIpRow {
    fn from_row(r: &Row<'_>) -> rusqlite::Result<PublicIpRow> {
        Ok(PublicIpRow {
            address: r.get("address")?,
            edge_id: r.get("edge_id")?,
            label: r.get("label")?,
            notes: r.get("notes")?,
            vm: r.get("vm")?,
            hv: r.get("hv")?,
            internal: r.get("internal")?,
            mac: r.get("mac")?,
            nic_added: r.get("nic_added")?,
            dedicated: r.get("dedicated")?,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
        })
    }
}

impl Db {
    // ------------------------------------------------------------ edges

    pub fn list_edges(&self) -> rusqlite::Result<Vec<EdgeRow>> {
        let c = self.conn();
        let mut st = c.prepare(&format!("SELECT {EDGE_COLS} FROM edges ORDER BY created_at, name"))?;
        st.query_map([], EdgeRow::from_row)?.collect()
    }

    pub fn get_edge(&self, id: &str) -> rusqlite::Result<Option<EdgeRow>> {
        self.conn().query_row(&format!("SELECT {EDGE_COLS} FROM edges WHERE id = ?"), [id], EdgeRow::from_row).optional()
    }

    pub fn get_edge_by_name(&self, name: &str) -> rusqlite::Result<Option<EdgeRow>> {
        self.conn().query_row(&format!("SELECT {EDGE_COLS} FROM edges WHERE name = ?"), [name], EdgeRow::from_row).optional()
    }

    /// New edge, inactive until its host key is trusted. Duplicate name =
    /// UNIQUE violation.
    pub fn create_edge(&self, e: &EdgeDef) -> rusqlite::Result<EdgeRow> {
        let now = now_ms();
        let id = new_id();
        self.conn().execute(
            "INSERT INTO edges(id, name, ssh, out_iface, wg_iface, node, subnet, network, active, sync_ok, sync_at, sync_error, created_at, updated_at)
             VALUES(?,?,?,?,?,?,?,?,0,NULL,0,'',?,?)",
            params![id, e.name, e.ssh, e.out_iface, e.wg_iface, e.node, e.subnet, e.network, now, now],
        )?;
        Ok(self.get_edge(&id)?.expect("edge just inserted"))
    }

    /// Replace the definition. A new SSH target drops the trust (active = 0).
    pub fn update_edge(&self, id: &str, e: &EdgeDef) -> rusqlite::Result<bool> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        let cur: Option<String> = tx.query_row("SELECT ssh FROM edges WHERE id = ?", [id], |r| r.get(0)).optional()?;
        let Some(cur_ssh) = cur else { return Ok(false) };
        let reset = cur_ssh != e.ssh;
        tx.execute(
            "UPDATE edges SET name = ?, ssh = ?, out_iface = ?, wg_iface = ?, node = ?, subnet = ?, network = ?,
             active = CASE WHEN ? THEN 0 ELSE active END, updated_at = ? WHERE id = ?",
            params![e.name, e.ssh, e.out_iface, e.wg_iface, e.node, e.subnet, e.network, reset, now_ms(), id],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn set_edge_active(&self, id: &str, active: bool) -> rusqlite::Result<()> {
        self.conn().execute("UPDATE edges SET active = ?, updated_at = ? WHERE id = ?", params![active as i64, now_ms(), id])?;
        Ok(())
    }

    /// Record the outcome of a state push (error text capped).
    pub fn set_edge_sync(&self, id: &str, ok: bool, error: &str) -> rusqlite::Result<()> {
        let err = super::truncate_chars(error, 500);
        self.conn().execute("UPDATE edges SET sync_ok = ?, sync_at = ?, sync_error = ? WHERE id = ?", params![ok as i64, now_ms(), err, id])?;
        Ok(())
    }

    pub fn delete_edge(&self, id: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute("DELETE FROM edges WHERE id = ?", [id])? > 0)
    }

    // ------------------------------------------------------------ public IPs

    pub fn list_public_ips(&self) -> rusqlite::Result<Vec<PublicIpRow>> {
        let c = self.conn();
        let mut st = c.prepare(&format!("SELECT {IP_COLS} FROM public_ips ORDER BY edge_id, address"))?;
        st.query_map([], PublicIpRow::from_row)?.collect()
    }

    pub fn public_ips_of_edge(&self, edge_id: &str) -> rusqlite::Result<Vec<PublicIpRow>> {
        let c = self.conn();
        let mut st = c.prepare(&format!("SELECT {IP_COLS} FROM public_ips WHERE edge_id = ? ORDER BY address"))?;
        st.query_map([edge_id], PublicIpRow::from_row)?.collect()
    }

    pub fn get_public_ip(&self, address: &str) -> rusqlite::Result<Option<PublicIpRow>> {
        self.conn().query_row(&format!("SELECT {IP_COLS} FROM public_ips WHERE address = ?"), [address], PublicIpRow::from_row).optional()
    }

    /// The public IP assigned to a VM (libvirt uuid), if any.
    pub fn public_ip_of_vm(&self, vm: &str) -> rusqlite::Result<Option<PublicIpRow>> {
        self.conn().query_row(&format!("SELECT {IP_COLS} FROM public_ips WHERE vm = ?"), [vm], PublicIpRow::from_row).optional()
    }

    /// Duplicate address = UNIQUE (PRIMARY KEY) violation.
    pub fn create_public_ip(&self, address: &str, edge_id: &str, label: &str, notes: &str) -> rusqlite::Result<PublicIpRow> {
        let now = now_ms();
        self.conn().execute(
            "INSERT INTO public_ips(address, edge_id, label, notes, vm, hv, internal, mac, nic_added, dedicated, created_at, updated_at)
             VALUES(?,?,?,?,NULL,NULL,NULL,NULL,0,0,?,?)",
            params![address, edge_id, label, notes, now, now],
        )?;
        Ok(self.get_public_ip(address)?.expect("ip just inserted"))
    }

    /// Label / notes, and the edge while the address is free.
    pub fn update_public_ip(&self, address: &str, edge_id: &str, label: &str, notes: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute(
            "UPDATE public_ips SET edge_id = CASE WHEN vm IS NULL THEN ? ELSE edge_id END, label = ?, notes = ?, updated_at = ? WHERE address = ?",
            params![edge_id, label, notes, now_ms(), address],
        )? > 0)
    }

    /// Delete a FREE address (`Ok(false)` when absent or still assigned).
    pub fn delete_public_ip(&self, address: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute("DELETE FROM public_ips WHERE address = ? AND vm IS NULL", [address])? > 0)
    }

    /// Reserve a free address for a VM. Fails with a UNIQUE violation when
    /// the VM already has an address or the internal address is taken on
    /// this edge; `Ok(false)` when the address is gone or already assigned.
    pub fn set_assignment(&self, address: &str, a: &Assignment) -> rusqlite::Result<bool> {
        Ok(self.conn().execute(
            "UPDATE public_ips SET vm = ?, hv = ?, internal = ?, mac = ?, nic_added = ?, dedicated = ?, updated_at = ?
             WHERE address = ? AND vm IS NULL",
            params![a.vm, a.hv, a.internal, a.mac, a.nic_added as i64, a.dedicated as i64, now_ms(), address],
        )? > 0)
    }

    /// Update the node-side facts of an existing assignment.
    pub fn set_assignment_nic(&self, address: &str, nic_added: bool, dedicated: bool) -> rusqlite::Result<()> {
        self.conn().execute(
            "UPDATE public_ips SET nic_added = ?, dedicated = ?, updated_at = ? WHERE address = ?",
            params![nic_added as i64, dedicated as i64, now_ms(), address],
        )?;
        Ok(())
    }

    /// Move an assignment from a destroyed domain to the domain that replaces
    /// it (reinstall): MAC, internal address and node facts are unchanged.
    /// `Ok(false)` when the address is no longer assigned to `from`.
    pub fn rebind_public_ip(&self, address: &str, from: &str, to: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute(
            "UPDATE public_ips SET vm = ?, updated_at = ? WHERE address = ? AND vm = ?",
            params![to, now_ms(), address, from],
        )? > 0)
    }

    pub fn clear_assignment(&self, address: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "UPDATE public_ips SET vm = NULL, hv = NULL, internal = NULL, mac = NULL, nic_added = 0, dedicated = 0, updated_at = ? WHERE address = ?",
            params![now_ms(), address],
        )?;
        Ok(())
    }

    /// `(public, internal)` of every assigned address of an edge.
    pub fn edge_mappings(&self, edge_id: &str) -> rusqlite::Result<Vec<(String, String)>> {
        let c = self.conn();
        let mut st = c.prepare("SELECT address, internal FROM public_ips WHERE edge_id = ? AND vm IS NOT NULL AND internal IS NOT NULL ORDER BY address")?;
        st.query_map([edge_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
    }

    /// Internal addresses already used on an edge.
    pub fn edge_internals(&self, edge_id: &str) -> rusqlite::Result<Vec<String>> {
        let c = self.conn();
        let mut st = c.prepare("SELECT internal FROM public_ips WHERE edge_id = ? AND internal IS NOT NULL")?;
        st.query_map([edge_id], |r| r.get(0))?.collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::is_unique_violation;

    fn def(name: &str) -> EdgeDef {
        EdgeDef {
            name: name.into(),
            ssh: "kisavm@relay.example".into(),
            out_iface: "ens3".into(),
            wg_iface: "wg0".into(),
            node: "h2".into(),
            subnet: "10.99.1.0/24".into(),
            network: "pub-m".into(),
        }
    }

    fn asg(vm: &str, internal: &str) -> Assignment {
        Assignment { vm: vm.into(), hv: "h2".into(), internal: internal.into(), mac: "52:54:00:aa:bb:cc".into(), nic_added: true, dedicated: false }
    }

    #[test]
    fn edges_crud_and_trust_reset() {
        let d = Db::open_in_memory().unwrap();
        let e = d.create_edge(&def("relay1")).unwrap();
        assert_eq!((e.active, e.sync_ok), (0, None));
        assert!(is_unique_violation(&d.create_edge(&def("relay1")).unwrap_err()));
        d.set_edge_active(&e.id, true).unwrap();
        let mut x = def("relay2");
        assert!(d.update_edge(&e.id, &x).unwrap());
        assert_eq!(d.get_edge(&e.id).unwrap().unwrap().active, 1, "same SSH target keeps the trust");
        x.ssh = "kisavm@other.example".into();
        d.update_edge(&e.id, &x).unwrap();
        assert_eq!(d.get_edge(&e.id).unwrap().unwrap().active, 0, "new SSH target must be trusted again");
        d.set_edge_sync(&e.id, false, &"x".repeat(900)).unwrap();
        let g = d.get_edge_by_name("relay2").unwrap().unwrap();
        assert_eq!((g.sync_ok, g.sync_error.len()), (Some(0), 500));
        assert!(!d.update_edge("nope", &x).unwrap());
        assert!(d.delete_edge(&e.id).unwrap());
        assert!(d.list_edges().unwrap().is_empty());
    }

    #[test]
    fn assignment_invariants() {
        let d = Db::open_in_memory().unwrap();
        let e = d.create_edge(&def("relay1")).unwrap();
        d.create_public_ip("11.22.33.34", &e.id, "rented vm", "").unwrap();
        d.create_public_ip("11.22.35.9", &e.id, "", "").unwrap();
        assert!(is_unique_violation(&d.create_public_ip("11.22.35.9", &e.id, "", "").unwrap_err()));
        assert!(d.set_assignment("11.22.33.34", &asg("uuid-1", "10.99.1.2")).unwrap());
        // Already assigned → no-op.
        assert!(!d.set_assignment("11.22.33.34", &asg("uuid-2", "10.99.1.3")).unwrap());
        // Same VM twice / same internal twice → UNIQUE.
        assert!(is_unique_violation(&d.set_assignment("11.22.35.9", &asg("uuid-1", "10.99.1.3")).unwrap_err()));
        assert!(is_unique_violation(&d.set_assignment("11.22.35.9", &asg("uuid-2", "10.99.1.2")).unwrap_err()));
        assert_eq!(d.public_ip_of_vm("uuid-1").unwrap().unwrap().address, "11.22.33.34");
        assert_eq!(d.edge_mappings(&e.id).unwrap(), vec![("11.22.33.34".to_string(), "10.99.1.2".to_string())]);
        assert_eq!(d.edge_internals(&e.id).unwrap(), vec!["10.99.1.2".to_string()]);
        // An assigned address can be neither deleted nor moved to another edge.
        assert!(!d.delete_public_ip("11.22.33.34").unwrap());
        d.update_public_ip("11.22.33.34", "other", "x", "n").unwrap();
        let r = d.get_public_ip("11.22.33.34").unwrap().unwrap();
        assert_eq!((r.edge_id.as_str(), r.label.as_str(), r.nic_added), (e.id.as_str(), "x", 1));
        // Rebind (reinstall): only from the current holder.
        assert!(!d.rebind_public_ip("11.22.33.34", "uuid-x", "uuid-9").unwrap());
        assert!(d.rebind_public_ip("11.22.33.34", "uuid-1", "uuid-9").unwrap());
        let r = d.public_ip_of_vm("uuid-9").unwrap().unwrap();
        assert_eq!((r.address.as_str(), r.internal.as_deref(), r.mac.as_deref()), ("11.22.33.34", Some("10.99.1.2"), Some("52:54:00:aa:bb:cc")));
        assert!(d.public_ip_of_vm("uuid-1").unwrap().is_none());
        assert!(d.rebind_public_ip("11.22.33.34", "uuid-9", "uuid-1").unwrap());
        d.clear_assignment("11.22.33.34").unwrap();
        assert!(d.public_ip_of_vm("uuid-1").unwrap().is_none());
        assert!(d.edge_mappings(&e.id).unwrap().is_empty());
        assert!(d.delete_public_ip("11.22.33.34").unwrap());
        assert_eq!(d.public_ips_of_edge(&e.id).unwrap().len(), 1);
    }
}
