//! Short-lived tokens/tickets for WebSockets (console, serial, stats, live,
//! container shell).
//!
//! The browser cannot set headers on a WebSocket, so a POST mints a random
//! ticket that the `ws://…?ticket=` upgrade consumes. Expired entries are
//! purged by [`purge_all`] (called every minute from the housekeeping task).

use crate::types::Role;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// 32 random bytes, hex.
pub fn random_token() -> String {
    use rand::RngExt;
    let mut b = [0u8; 32];
    rand::rng().fill(&mut b);
    hex::encode(b)
}

pub struct TicketMap<T: Clone> {
    inner: Mutex<HashMap<String, (T, i64)>>,
    /// Hard cap: a flood of ticket requests cannot grow memory unbounded.
    cap: usize,
}

impl<T: Clone> TicketMap<T> {
    pub fn new(cap: usize) -> Self {
        TicketMap { inner: Mutex::new(HashMap::new()), cap }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (T, i64)>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// Store `v` for `ttl_ms`, return the new random ticket.
    pub fn issue(&self, v: T, ttl_ms: i64) -> String {
        let t = random_token();
        self.insert(t.clone(), v, ttl_ms);
        t
    }
    pub fn insert(&self, key: String, v: T, ttl_ms: i64) {
        let now = now_ms();
        let mut m = self.lock();
        if m.len() >= self.cap {
            m.retain(|_, (_, exp)| *exp >= now);
            if m.len() >= self.cap {
                // Evict the entry closest to expiry.
                if let Some(k) = m.iter().min_by_key(|(_, (_, e))| *e).map(|(k, _)| k.clone()) {
                    m.remove(&k);
                }
            }
        }
        m.insert(key, (v, now + ttl_ms));
    }
    /// Valid (non-expired) value, ticket kept (console tokens: reconnects).
    pub fn peek(&self, key: &str) -> Option<T> {
        let now = now_ms();
        let mut m = self.lock();
        match m.get(key) {
            Some((v, exp)) if *exp >= now => Some(v.clone()),
            Some(_) => {
                m.remove(key);
                None
            }
            None => None,
        }
    }
    /// Single-use: valid value removed atomically (no double upgrade race).
    pub fn take(&self, key: &str) -> Option<T> {
        let now = now_ms();
        let mut m = self.lock();
        match m.remove(key) {
            Some((v, exp)) if exp >= now => Some(v),
            _ => None,
        }
    }
    pub fn purge(&self) {
        let now = now_ms();
        self.lock().retain(|_, (_, exp)| *exp >= now);
    }
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.lock().len()
    }
}

/// Who opened a console session, rechecked while it lasts: a web console
/// stayed open after its VM was reassigned or its account disabled (only
/// the ticket was checked, once). Key/admin-key sessions carry no account.
#[derive(Debug, Clone, Default)]
pub struct Grant {
    pub user_id: Option<String>,
    /// VM or container a `user` account had to own to open the session.
    pub owned: Option<String>,
}

impl Grant {
    pub fn of(role: Role, user_id: Option<&str>, resource: &str) -> Grant {
        Grant { user_id: user_id.map(str::to_string), owned: (role == Role::User).then(|| resource.to_string()) }
    }

    /// Account still active and, for a `user`, still the owner. A database
    /// error keeps the session (no flapping on a busy SQLite).
    pub fn valid(&self) -> bool {
        let (Some(uid), Some(d)) = (self.user_id.as_deref(), crate::db::udb()) else { return true };
        match d.get_user_by_id(uid) {
            Ok(Some(u)) if u.is_active() => {}
            Ok(_) => return false,
            Err(_) => return true,
        }
        match self.owned.as_deref().map(|r| d.vm_owner(r)) {
            Some(Ok(o)) => o.as_deref() == Some(uid),
            _ => true,
        }
    }

    /// Resolves once the grant no longer holds (never for key sessions).
    pub async fn revoked(&self) {
        if self.user_id.is_none() {
            return std::future::pending().await;
        }
        loop {
            tokio::time::sleep(*RECHECK).await;
            if !self.valid() {
                return;
            }
        }
    }
}

/// Recheck period of live console sessions (`CONSOLE_RECHECK_MS`, e2e tests).
static RECHECK: LazyLock<std::time::Duration> = LazyLock::new(|| {
    let ms = std::env::var("CONSOLE_RECHECK_MS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|m| *m >= 50).unwrap_or(15_000);
    std::time::Duration::from_millis(ms)
});

#[derive(Debug, Clone, Default)]
pub struct ConsoleTarget {
    /// Address of the VNC/SPICE server AS SEEN FROM `via` (or from here).
    pub host: String,
    pub port: u16,
    /// Remote node: the bridge reaches `host:port` through `ssh -W` on that
    /// node, never directly. Consoles have no password, so the node keeps
    /// them off the network (listen 127.0.0.1 / firewall): reachable from
    /// this host's address, they were open to anything sharing it (Docker
    /// containers NATed behind the panel host). Audit 2026-12-25.
    pub via: Option<crate::types::Hv>,
    /// View-only: the bridge drops the client's input (RFB filter), the
    /// noVNC `view_only` URL flag alone was a request, not a guarantee.
    pub view_only: bool,
    pub grant: Grant,
}

#[derive(Debug, Clone)]
pub struct VmTicket {
    /// Display name as requested (checked against `?name=`).
    pub name: String,
    /// Hypervisor name.
    pub hv: String,
    pub grant: Grant,
}

#[derive(Debug, Clone)]
pub struct LiveTicket {
    pub role: Role,
    pub user_id: Option<String>,
    pub hv: String,
}

pub static CONSOLE: LazyLock<TicketMap<ConsoleTarget>> = LazyLock::new(|| TicketMap::new(10_000));
pub static STATS: LazyLock<TicketMap<VmTicket>> = LazyLock::new(|| TicketMap::new(10_000));
pub static SERIAL: LazyLock<TicketMap<VmTicket>> = LazyLock::new(|| TicketMap::new(10_000));
pub static LIVE: LazyLock<TicketMap<LiveTicket>> = LazyLock::new(|| TicketMap::new(10_000));
/// Container shell (`/ws/ct-shell`): `name` = Incus instance name.
pub static SHELL: LazyLock<TicketMap<VmTicket>> = LazyLock::new(|| TicketMap::new(10_000));

pub fn purge_all() {
    CONSOLE.purge();
    STATS.purge();
    SERIAL.purge();
    LIVE.purge();
    SHELL.purge();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn take_is_single_use() {
        let m: TicketMap<u8> = TicketMap::new(10);
        let t = m.issue(7, 60_000);
        assert_eq!(t.len(), 64);
        assert_eq!(m.take(&t), Some(7));
        assert_eq!(m.take(&t), None);
    }

    #[test]
    fn peek_keeps_and_expiry_drops() {
        let m: TicketMap<u8> = TicketMap::new(10);
        let t = m.issue(1, 60_000);
        assert_eq!(m.peek(&t), Some(1));
        assert_eq!(m.peek(&t), Some(1));
        m.insert("old".into(), 2, -1);
        assert_eq!(m.peek("old"), None);
        assert_eq!(m.take("old"), None);
    }

    #[test]
    fn cap_is_enforced() {
        let m: TicketMap<u32> = TicketMap::new(3);
        for i in 0..10 {
            m.issue(i, 60_000);
        }
        assert!(m.len() <= 3);
    }

    #[test]
    fn purge_removes_expired() {
        let m: TicketMap<u8> = TicketMap::new(10);
        m.insert("a".into(), 1, -5);
        m.insert("b".into(), 1, 60_000);
        m.purge();
        assert_eq!(m.len(), 1);
    }
}
