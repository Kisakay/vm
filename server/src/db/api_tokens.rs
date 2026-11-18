//! Personal access tokens (`api_tokens`). Only the sha256 of the full token
//! is stored; `prefix` (`kvm_pat_<id>_<4 chars>`) identifies it on screen.
//! Revocation sets `revoked_at` (the row disappears from lists and is
//! purged 30 days later with the expired ones).

use super::Db;
use rusqlite::{OptionalExtension, Row, params};

/// Table + index, applied by `Db::migrate` (additive, idempotent).
pub(super) const SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS api_tokens(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL, prefix TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, last_used_at INTEGER, last_used_ip TEXT NOT NULL DEFAULT '',
    expires_at INTEGER, revoked_at INTEGER);",
    "CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);",
];

/// Rows revoked / expired for longer than this are deleted (housekeeping).
pub const API_TOKEN_KEEP_MS: i64 = 30 * 86_400_000;

#[derive(Debug, Clone, PartialEq)]
pub struct ApiTokenRow {
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub token_hash: String,
    pub prefix: String,
    pub scopes: Vec<String>,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub last_used_ip: String,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

impl ApiTokenRow {
    pub fn is_expired(&self, now: i64) -> bool {
        self.expires_at.is_some_and(|e| e <= now)
    }
    /// Usable at `now` (owner checks aside).
    pub fn is_live(&self, now: i64) -> bool {
        self.revoked_at.is_none() && !self.is_expired(now)
    }
    /// Public JSON (never the hash).
    pub fn public_json(&self, now: i64) -> serde_json::Value {
        serde_json::json!({
            "id": self.id,
            "name": self.name,
            "prefix": self.prefix,
            "scopes": self.scopes,
            "created_at": self.created_at,
            "last_used_at": self.last_used_at,
            "last_used_ip": self.last_used_ip,
            "expires_at": self.expires_at,
            "expired": self.is_expired(now),
        })
    }
}

const COLS: &str = "id, user_id, name, token_hash, prefix, scopes, created_at, last_used_at, last_used_ip, expires_at, revoked_at";

fn row(r: &Row) -> rusqlite::Result<ApiTokenRow> {
    let scopes: String = r.get(5)?;
    Ok(ApiTokenRow {
        id: r.get(0)?,
        user_id: r.get(1)?,
        name: r.get(2)?,
        token_hash: r.get(3)?,
        prefix: r.get(4)?,
        // A corrupt cell grants nothing.
        scopes: serde_json::from_str(&scopes).unwrap_or_default(),
        created_at: r.get(6)?,
        last_used_at: r.get(7)?,
        last_used_ip: r.get(8)?,
        expires_at: r.get(9)?,
        revoked_at: r.get(10)?,
    })
}

impl Db {
    /// Insert a token unless the account already has `cap` live tokens
    /// (checked in the same transaction). Ok(false) = cap reached.
    pub fn insert_api_token(&self, t: &ApiTokenRow, cap: usize, now: i64) -> rusqlite::Result<bool> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        let live: i64 = tx.query_row(
            "SELECT COUNT(*) FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
            params![t.user_id, now],
            |r| r.get(0),
        )?;
        if live as usize >= cap {
            return Ok(false);
        }
        tx.execute(
            &format!("INSERT INTO api_tokens({COLS}) VALUES(?,?,?,?,?,?,?,?,?,?,?)"),
            params![
                t.id,
                t.user_id,
                t.name,
                t.token_hash,
                t.prefix,
                serde_json::to_string(&t.scopes).unwrap_or_else(|_| "[]".into()),
                t.created_at,
                t.last_used_at,
                t.last_used_ip,
                t.expires_at,
                t.revoked_at
            ],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn get_api_token(&self, id: &str) -> rusqlite::Result<Option<ApiTokenRow>> {
        self.conn().query_row(&format!("SELECT {COLS} FROM api_tokens WHERE id = ?"), [id], row).optional()
    }

    /// Non-revoked tokens of an account (expired ones included, flagged by
    /// the caller), newest first.
    pub fn list_api_tokens(&self, user_id: &str) -> rusqlite::Result<Vec<ApiTokenRow>> {
        let c = self.conn();
        let mut st = c.prepare(&format!("SELECT {COLS} FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id"))?;
        st.query_map([user_id], row)?.collect()
    }

    /// Revoke one token of `user_id`. False = unknown / not theirs / already revoked.
    pub fn revoke_api_token(&self, user_id: &str, id: &str, now: i64) -> rusqlite::Result<bool> {
        Ok(self
            .conn()
            .execute("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL", params![now, id, user_id])?
            > 0)
    }

    /// Revoke every token of an account (disable, reset); returns the count.
    pub fn revoke_user_api_tokens(&self, user_id: &str, now: i64) -> rusqlite::Result<usize> {
        self.conn().execute("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", params![now, user_id])
    }

    /// Record a use (callers throttle to ≤ 1 write/min/token).
    pub fn touch_api_token(&self, id: &str, now: i64, ip: &str) -> rusqlite::Result<()> {
        self.conn().execute("UPDATE api_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ?", params![now, ip, id])?;
        Ok(())
    }

    /// Delete rows revoked or expired more than [`API_TOKEN_KEEP_MS`] ago.
    pub fn purge_api_tokens(&self, now: i64) -> rusqlite::Result<usize> {
        let cut = now - API_TOKEN_KEEP_MS;
        self.conn().execute("DELETE FROM api_tokens WHERE revoked_at < ? OR expires_at < ?", params![cut, cut])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tok(id: &str, user: &str, created: i64, expires: Option<i64>) -> ApiTokenRow {
        ApiTokenRow {
            id: id.into(),
            user_id: user.into(),
            name: format!("t-{id}"),
            token_hash: format!("hash-{id}"),
            prefix: format!("kvm_pat_{id}_abcd"),
            scopes: vec!["vms:read".into()],
            created_at: created,
            last_used_at: None,
            last_used_ip: String::new(),
            expires_at: expires,
            revoked_at: None,
        }
    }

    #[test]
    fn crud_cap_revoke_purge() {
        let d = Db::open_in_memory().unwrap();
        assert!(d.insert_api_token(&tok("a1", "u", 1, None), 2, 10).unwrap());
        // Expired tokens do not count against the cap.
        assert!(d.insert_api_token(&tok("a2", "u", 2, Some(5)), 2, 10).unwrap());
        assert!(d.insert_api_token(&tok("a3", "u", 3, Some(100)), 2, 10).unwrap());
        assert!(!d.insert_api_token(&tok("a4", "u", 4, None), 2, 10).unwrap(), "cap reached");
        assert!(d.insert_api_token(&tok("b1", "v", 4, None), 2, 10).unwrap(), "cap is per account");
        // Unique hash.
        let mut dup = tok("a9", "w", 1, None);
        dup.token_hash = "hash-a1".into();
        assert!(super::super::is_unique_violation(&d.insert_api_token(&dup, 20, 10).unwrap_err()));

        let l = d.list_api_tokens("u").unwrap();
        assert_eq!(l.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), vec!["a3", "a2", "a1"]);
        assert_eq!(l[0].scopes, vec!["vms:read".to_string()]);
        assert!(l[1].is_expired(10) && !l[1].is_live(10));
        assert!(l[0].public_json(10).get("token_hash").is_none());

        assert!(!d.revoke_api_token("v", "a1", 20).unwrap(), "not their token");
        assert!(d.revoke_api_token("u", "a1", 20).unwrap());
        assert!(!d.revoke_api_token("u", "a1", 21).unwrap(), "already revoked");
        assert!(!d.get_api_token("a1").unwrap().unwrap().is_live(22));
        assert_eq!(d.list_api_tokens("u").unwrap().len(), 2);
        assert_eq!(d.revoke_user_api_tokens("u", 30).unwrap(), 2);
        assert!(d.list_api_tokens("u").unwrap().is_empty());

        d.touch_api_token("b1", 40, "10.0.0.9").unwrap();
        let b = d.get_api_token("b1").unwrap().unwrap();
        assert_eq!((b.last_used_at, b.last_used_ip.as_str()), (Some(40), "10.0.0.9"));

        assert_eq!(d.purge_api_tokens(31).unwrap(), 0, "kept 30 days");
        assert_eq!(d.purge_api_tokens(31 + API_TOKEN_KEEP_MS).unwrap(), 3);
        assert!(d.get_api_token("b1").unwrap().is_some(), "live token kept");
    }

    #[test]
    fn corrupt_scopes_grant_nothing() {
        let d = Db::open_in_memory().unwrap();
        d.insert_api_token(&tok("c1", "u", 1, None), 20, 1).unwrap();
        d.conn().execute("UPDATE api_tokens SET scopes = 'garbage' WHERE id = 'c1'", []).unwrap();
        assert!(d.get_api_token("c1").unwrap().unwrap().scopes.is_empty());
    }
}
