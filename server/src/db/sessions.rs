//! Persisted sessions (survive a restart). Only the sha256 of the bearer is
//! stored.

use super::Db;
use rusqlite::params;
use serde::{Deserialize, Serialize};

/// `user_sessions` row (snake_case JSON). `client` is a JSON string.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SessionRow {
    pub token_hash: String,
    pub user_id: String,
    pub role: String,
    pub email: String,
    pub created_at: i64,
    pub expires: i64,
    pub ip: String,
    pub client: String,
    pub label: String,
}

impl Db {
    /// Insert or refresh a session. Expired rows are purged on the way: the
    /// TS only purged at boot, so the table grew with every login until the
    /// next restart.
    pub fn upsert_session(&self, r: &SessionRow) -> rusqlite::Result<()> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        tx.execute("DELETE FROM user_sessions WHERE expires < ?", [super::now_ms()])?;
        tx.execute(
            "INSERT INTO user_sessions(token_hash, user_id, role, email, created_at, expires, ip, client, label) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET role = excluded.role, email = excluded.email, expires = excluded.expires, ip = excluded.ip, client = excluded.client, label = excluded.label",
            params![r.token_hash, r.user_id, r.role, r.email, r.created_at, r.expires, r.ip, r.client, r.label],
        )?;
        tx.commit()
    }

    pub fn list_all_sessions(&self) -> rusqlite::Result<Vec<SessionRow>> {
        let c = self.conn();
        let mut st = c.prepare(
            "SELECT token_hash, user_id, role, email, created_at, expires, ip, client, label FROM user_sessions",
        )?;
        st.query_map([], |r| {
            Ok(SessionRow {
                token_hash: r.get(0)?,
                user_id: r.get(1)?,
                role: r.get(2)?,
                email: r.get(3)?,
                created_at: r.get(4)?,
                expires: r.get(5)?,
                ip: r.get(6)?,
                client: r.get(7)?,
                label: r.get(8)?,
            })
        })?
        .collect()
    }

    pub fn delete_session_by_hash(&self, hash: &str) -> rusqlite::Result<bool> {
        Ok(self.conn().execute("DELETE FROM user_sessions WHERE token_hash = ?", [hash])? > 0)
    }

    /// Revoke an account's sessions, except `except_hash` (None or "" = all).
    pub fn delete_user_sessions(&self, user_id: &str, except_hash: Option<&str>) -> rusqlite::Result<usize> {
        match except_hash.filter(|h| !h.is_empty()) {
            Some(h) => self.conn().execute(
                "DELETE FROM user_sessions WHERE user_id = ? AND token_hash != ?",
                params![user_id, h],
            ),
            None => self.conn().execute("DELETE FROM user_sessions WHERE user_id = ?", [user_id]),
        }
    }

    pub fn delete_expired_sessions(&self, now: i64) -> rusqlite::Result<usize> {
        self.conn().execute("DELETE FROM user_sessions WHERE expires < ?", [now])
    }

    pub fn update_session_label_by_hash(&self, hash: &str, label: &str) -> rusqlite::Result<bool> {
        Ok(self
            .conn()
            .execute("UPDATE user_sessions SET label = ? WHERE token_hash = ?", params![label, hash])?
            > 0)
    }

    pub fn update_session_email(&self, user_id: &str, email: &str) -> rusqlite::Result<usize> {
        self.conn()
            .execute("UPDATE user_sessions SET email = ? WHERE user_id = ?", params![email, user_id])
    }
}
