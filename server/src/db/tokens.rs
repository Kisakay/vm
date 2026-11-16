//! Single-use invitation / reset tokens (only the sha256 is stored).

use super::{Db, new_raw_token, now_ms, sha_token};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

/// `acct_tokens` row.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TokenRow {
    pub token_hash: String,
    pub user_id: String,
    pub kind: String,
    pub expires: i64,
}

/// Result of [`Db::consume_token`] (TS: `{ userId, kind }`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConsumedToken {
    pub user_id: String,
    pub kind: String,
}

/// Result of [`Db::peek_token`] (TS: `{ userId, kind, expired }`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeekedToken {
    pub user_id: String,
    pub kind: String,
    pub expired: bool,
}

impl Db {
    /// Delete expired tokens; returns the count.
    pub fn purge_tokens(&self, now: i64) -> rusqlite::Result<usize> {
        self.conn().execute("DELETE FROM acct_tokens WHERE expires < ?", [now])
    }

    /// New token for `user_id` (`kind` = "invite" | "reset"); returns the RAW
    /// token (shown once). Expired tokens are purged first.
    pub fn create_token(&self, user_id: &str, kind: &str, ttl_ms: i64) -> rusqlite::Result<String> {
        let now = now_ms();
        let raw = new_raw_token();
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        tx.execute("DELETE FROM acct_tokens WHERE expires < ?", [now])?;
        tx.execute(
            "INSERT INTO acct_tokens(token_hash, user_id, kind, expires) VALUES(?,?,?,?)",
            params![sha_token(&raw), user_id, kind, now + ttl_ms],
        )?;
        tx.commit()?;
        Ok(raw)
    }

    /// Consume a token (single-use). ONE `DELETE … RETURNING` statement
    /// guarded by the expiry: two concurrent consumers can never both win
    ///. Expired tokens are purged.
    pub fn consume_token(&self, raw: &str) -> rusqlite::Result<Option<ConsumedToken>> {
        let now = now_ms();
        let h = sha_token(raw.trim());
        let c = self.conn();
        c.execute("DELETE FROM acct_tokens WHERE expires < ?", [now])?;
        c.query_row(
            "DELETE FROM acct_tokens WHERE token_hash = ? AND expires >= ? RETURNING user_id, kind",
            params![h, now],
            |r| Ok(ConsumedToken { user_id: r.get(0)?, kind: r.get(1)? }),
        )
        .optional()
    }

    /// Non-destructive lookup (validate the account BEFORE burning the
    /// token; tell "expired" apart from "unknown").
    pub fn peek_token(&self, raw: &str) -> rusqlite::Result<Option<PeekedToken>> {
        let now = now_ms();
        let h = sha_token(raw.trim());
        self.conn()
            .query_row(
                "SELECT user_id, kind, expires FROM acct_tokens WHERE token_hash = ?",
                [h],
                |r| {
                    let expires: i64 = r.get(2)?;
                    Ok(PeekedToken { user_id: r.get(0)?, kind: r.get(1)?, expired: expires < now })
                },
            )
            .optional()
    }

    pub fn delete_user_tokens(&self, user_id: &str) -> rusqlite::Result<usize> {
        self.conn().execute("DELETE FROM acct_tokens WHERE user_id = ?", [user_id])
    }
}
