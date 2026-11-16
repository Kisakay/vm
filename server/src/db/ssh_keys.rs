//! Account SSH public keys (serial proxy: `ssh -p 2222 <vm>@…`).

use super::users::UserRow;
use super::{Db, new_id, now_ms, truncate_chars};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

/// `user_ssh_keys` row (snake_case JSON).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SshKeyRow {
    pub id: String,
    pub user_id: String,
    pub label: String,
    pub key_type: String,
    pub key_b64: String,
    pub fingerprint: String,
    pub created_at: i64,
}

impl SshKeyRow {
    fn from_row(r: &Row<'_>) -> rusqlite::Result<SshKeyRow> {
        Ok(SshKeyRow {
            id: r.get("id")?,
            user_id: r.get("user_id")?,
            label: r.get("label")?,
            key_type: r.get("key_type")?,
            key_b64: r.get("key_b64")?,
            fingerprint: r.get("fingerprint")?,
            created_at: r.get("created_at")?,
        })
    }
}

impl Db {
    pub fn list_user_keys(&self, user_id: &str) -> rusqlite::Result<Vec<SshKeyRow>> {
        let c = self.conn();
        let mut st = c.prepare(
            "SELECT id, user_id, label, key_type, key_b64, fingerprint, created_at FROM user_ssh_keys WHERE user_id = ? ORDER BY created_at",
        )?;
        st.query_map([user_id], SshKeyRow::from_row)?.collect()
    }

    /// Add a key (label trimmed, ≤64 chars, "key" if empty). A fingerprint
    /// already registered (by anyone) = UNIQUE violation.
    pub fn add_user_key(
        &self,
        user_id: &str,
        label: &str,
        key_type: &str,
        key_b64: &str,
        fingerprint: &str,
    ) -> rusqlite::Result<SshKeyRow> {
        let mut label = truncate_chars(label.trim(), 64);
        if label.is_empty() {
            label = "key".into();
        }
        let row = SshKeyRow {
            id: new_id(),
            user_id: user_id.into(),
            label,
            key_type: key_type.into(),
            key_b64: key_b64.into(),
            fingerprint: fingerprint.into(),
            created_at: now_ms(),
        };
        self.conn().execute(
            "INSERT INTO user_ssh_keys(id, user_id, label, key_type, key_b64, fingerprint, created_at) VALUES(?,?,?,?,?,?,?)",
            params![row.id, row.user_id, row.label, row.key_type, row.key_b64, row.fingerprint, row.created_at],
        )?;
        Ok(row)
    }

    pub fn delete_user_key(&self, user_id: &str, key_id: &str) -> rusqlite::Result<bool> {
        Ok(self
            .conn()
            .execute("DELETE FROM user_ssh_keys WHERE id = ? AND user_id = ?", params![key_id, user_id])?
            > 0)
    }

    /// ACTIVE owner of a public key (exact base64 blob match).
    pub fn find_user_by_ssh_key(&self, key_b64: &str) -> rusqlite::Result<Option<UserRow>> {
        let user = self
            .conn()
            .query_row(
                "SELECT u.id FROM user_ssh_keys k JOIN users u ON u.id = k.user_id WHERE k.key_b64 = ? AND u.active = 1 LIMIT 1",
                [key_b64],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        match user {
            Some(id) => self.get_user_by_id(&id),
            None => Ok(None),
        }
    }
}
