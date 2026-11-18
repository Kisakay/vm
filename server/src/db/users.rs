//! Accounts (`users`), email changes (`email_changes`), key/value `meta`.

use super::{Db, new_id, now_ms, truncate_chars};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

/// Full `users` row. The secrets (`pass_hash`, `totp_secret`,
/// `totp_pending`) are NEVER serialized (`skip_serializing`): routes must
/// answer with [`PublicUser`] / [`UserRow::public_json`] anyway.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UserRow {
    pub id: String,
    pub email: String,
    #[serde(skip_serializing, default)]
    pub pass_hash: Option<String>,
    pub role: String,
    #[serde(skip_serializing, default)]
    pub totp_secret: Option<String>,
    #[serde(skip_serializing, default)]
    pub totp_pending: Option<String>,
    pub active: i64,
    pub created_at: i64,
    pub first_name: String,
    pub last_name: String,
    pub avatar: String,
    pub updated_at: i64,
}

/// Non-sensitive projection - exactly the columns `listUsers()` returned
/// (snake_case JSON).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PublicUser {
    pub id: String,
    pub email: String,
    pub role: String,
    pub active: i64,
    pub created_at: i64,
    pub first_name: String,
    pub last_name: String,
    pub avatar: String,
    pub updated_at: i64,
}

impl UserRow {
    pub fn is_active(&self) -> bool {
        self.active != 0
    }

    pub fn public(&self) -> PublicUser {
        PublicUser {
            id: self.id.clone(),
            email: self.email.clone(),
            role: self.role.clone(),
            active: self.active,
            created_at: self.created_at,
            first_name: self.first_name.clone(),
            last_name: self.last_name.clone(),
            avatar: self.avatar.clone(),
            updated_at: self.updated_at,
        }
    }

    /// JSON without any secret.
    pub fn public_json(&self) -> serde_json::Value {
        serde_json::to_value(self.public()).unwrap_or(serde_json::Value::Null)
    }

    fn from_row(r: &Row<'_>) -> rusqlite::Result<UserRow> {
        Ok(UserRow {
            id: r.get("id")?,
            email: r.get("email")?,
            pass_hash: r.get("pass_hash")?,
            role: r.get("role")?,
            totp_secret: r.get("totp_secret")?,
            totp_pending: r.get("totp_pending")?,
            active: r.get("active")?,
            created_at: r.get("created_at")?,
            first_name: r.get("first_name")?,
            last_name: r.get("last_name")?,
            avatar: r.get("avatar")?,
            updated_at: r.get("updated_at")?,
        })
    }
}

/// Pending email change (6-digit code sent to the NEW address).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EmailChangeRow {
    pub user_id: String,
    pub new_email: String,
    pub code_hash: String,
    pub expires: i64,
    pub attempts: i64,
    pub created: i64,
}

const USER_COLS: &str = "id, email, pass_hash, role, totp_secret, totp_pending, active, created_at, first_name, last_name, avatar, updated_at";

fn norm_email(email: &str) -> String {
    email.trim().to_lowercase()
}

impl Db {
    // ---------- users ----------

    pub fn get_user_by_email(&self, email: &str) -> rusqlite::Result<Option<UserRow>> {
        self.conn()
            .query_row(
                &format!("SELECT {USER_COLS} FROM users WHERE email = ?"),
                [norm_email(email)],
                UserRow::from_row,
            )
            .optional()
    }

    pub fn get_user_by_id(&self, id: &str) -> rusqlite::Result<Option<UserRow>> {
        self.conn()
            .query_row(&format!("SELECT {USER_COLS} FROM users WHERE id = ?"), [id], UserRow::from_row)
            .optional()
    }

    pub fn list_users(&self) -> rusqlite::Result<Vec<PublicUser>> {
        let c = self.conn();
        let mut st = c.prepare(
            "SELECT id, email, role, active, created_at, first_name, last_name, avatar, updated_at FROM users ORDER BY created_at",
        )?;
        st.query_map([], |r| {
            Ok(PublicUser {
                id: r.get("id")?,
                email: r.get("email")?,
                role: r.get("role")?,
                active: r.get("active")?,
                created_at: r.get("created_at")?,
                first_name: r.get("first_name")?,
                last_name: r.get("last_name")?,
                avatar: r.get("avatar")?,
                updated_at: r.get("updated_at")?,
            })
        })?
        .collect()
    }

    /// New account (no password yet). Email trimmed + lowercased; a duplicate
    /// email is a UNIQUE violation (see `is_unique_violation`).
    pub fn create_user(&self, email: &str, role: &str) -> rusqlite::Result<UserRow> {
        let now = now_ms();
        let row = UserRow {
            id: new_id(),
            email: norm_email(email),
            pass_hash: None,
            role: role.to_string(),
            totp_secret: None,
            totp_pending: None,
            active: 1,
            created_at: now,
            first_name: String::new(),
            last_name: String::new(),
            avatar: String::new(),
            updated_at: now,
        };
        self.conn().execute(
            "INSERT INTO users(id, email, pass_hash, role, totp_secret, active, created_at, first_name, last_name, avatar, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            params![
                row.id, row.email, row.pass_hash, row.role, row.totp_secret, row.active, row.created_at,
                row.first_name, row.last_name, row.avatar, row.updated_at
            ],
        )?;
        Ok(row)
    }

    pub fn set_user_password(&self, id: &str, hash: &str) -> rusqlite::Result<()> {
        self.conn().execute("UPDATE users SET pass_hash = ? WHERE id = ?", params![hash, id])?;
        Ok(())
    }

    pub fn set_user_active(&self, id: &str, active: bool) -> rusqlite::Result<()> {
        self.conn()
            .execute("UPDATE users SET active = ? WHERE id = ?", params![active as i64, id])?;
        Ok(())
    }

    pub fn set_user_totp(&self, id: &str, secret: Option<&str>) -> rusqlite::Result<()> {
        self.conn()
            .execute("UPDATE users SET totp_secret = ? WHERE id = ?", params![secret, id])?;
        Ok(())
    }

    /// TOTP secret pending validation (setup without enable).
    pub fn set_user_totp_pending(&self, id: &str, secret: Option<&str>) -> rusqlite::Result<()> {
        self.conn()
            .execute("UPDATE users SET totp_pending = ? WHERE id = ?", params![secret, id])?;
        Ok(())
    }

    pub fn get_user_totp_pending(&self, id: &str) -> rusqlite::Result<Option<String>> {
        Ok(self
            .conn()
            .query_row("SELECT totp_pending FROM users WHERE id = ?", [id], |r| {
                r.get::<_, Option<String>>(0)
            })
            .optional()?
            .flatten())
    }

    /// Profile: names trimmed and cut at 64 characters (never inside a
    /// character). Validation is the caller's job.
    pub fn set_user_profile(&self, id: &str, first: &str, last: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "UPDATE users SET first_name = ?, last_name = ?, updated_at = ? WHERE id = ?",
            params![truncate_chars(first.trim(), 64), truncate_chars(last.trim(), 64), now_ms(), id],
        )?;
        Ok(())
    }

    /// Avatar: filename (never a URL), "" to remove.
    pub fn set_user_avatar(&self, id: &str, filename: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "UPDATE users SET avatar = ?, updated_at = ? WHERE id = ?",
            params![truncate_chars(filename, 64), now_ms(), id],
        )?;
        Ok(())
    }

    /// user|admin role. The caller enforces anti-lockout guards.
    pub fn set_user_role(&self, id: &str, role: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "UPDATE users SET role = ?, updated_at = ? WHERE id = ?",
            params![role, now_ms(), id],
        )?;
        Ok(())
    }

    /// New email (trimmed + lowercased). A taken email = UNIQUE violation.
    pub fn set_user_email(&self, id: &str, email: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "UPDATE users SET email = ?, updated_at = ? WHERE id = ?",
            params![norm_email(email), now_ms(), id],
        )?;
        Ok(())
    }

    // ---------- email change (code to the NEW address) ----------

    pub fn create_email_change(
        &self,
        user_id: &str,
        new_email: &str,
        code_hash: &str,
        ttl_ms: i64,
    ) -> rusqlite::Result<()> {
        let now = now_ms();
        self.conn().execute(
            "INSERT INTO email_changes(user_id, new_email, code_hash, expires, attempts, created) VALUES(?,?,?,?,0,?) ON CONFLICT(user_id) DO UPDATE SET new_email = excluded.new_email, code_hash = excluded.code_hash, expires = excluded.expires, attempts = 0, created = excluded.created",
            params![user_id, norm_email(new_email), code_hash, now + ttl_ms, now],
        )?;
        Ok(())
    }

    pub fn get_email_change(&self, user_id: &str) -> rusqlite::Result<Option<EmailChangeRow>> {
        self.conn()
            .query_row(
                "SELECT user_id, new_email, code_hash, expires, attempts, created FROM email_changes WHERE user_id = ?",
                [user_id],
                |r| {
                    Ok(EmailChangeRow {
                        user_id: r.get(0)?,
                        new_email: r.get(1)?,
                        code_hash: r.get(2)?,
                        expires: r.get(3)?,
                        attempts: r.get(4)?,
                        created: r.get(5)?,
                    })
                },
            )
            .optional()
    }

    /// Atomic `attempts + 1`, returns the new count (99 when there is no
    /// pending request, like the TS). Single statement.
    pub fn bump_email_change_attempts(&self, user_id: &str) -> rusqlite::Result<i64> {
        Ok(self
            .conn()
            .query_row(
                "UPDATE email_changes SET attempts = attempts + 1 WHERE user_id = ? RETURNING attempts",
                [user_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(99))
    }

    pub fn delete_email_change(&self, user_id: &str) -> rusqlite::Result<()> {
        self.conn().execute("DELETE FROM email_changes WHERE user_id = ?", [user_id])?;
        Ok(())
    }

    /// Active admins.
    pub fn count_admins(&self) -> rusqlite::Result<i64> {
        self.conn().query_row(
            "SELECT COUNT(*) FROM users WHERE role = 'admin' AND active = 1",
            [],
            |r| r.get(0),
        )
    }

    /// Hard delete in ONE transaction: account + tokens + SSH keys +
    /// persisted sessions + pending email change + any remaining VM
    /// ownership rows (the caller transfers/releases VMs beforehand; leftovers
    /// would otherwise point to a deleted id). Returns true if the account
    /// existed. VM meta/quota are NOT touched (the VMs still exist).
    pub fn delete_user_account(&self, id: &str) -> rusqlite::Result<bool> {
        let c = self.conn();
        let tx = c.unchecked_transaction()?;
        tx.execute("DELETE FROM acct_tokens WHERE user_id = ?", [id])?;
        tx.execute("DELETE FROM user_ssh_keys WHERE user_id = ?", [id])?;
        tx.execute("DELETE FROM user_sessions WHERE user_id = ?", [id])?;
        tx.execute("DELETE FROM api_tokens WHERE user_id = ?", [id])?;
        tx.execute("DELETE FROM email_changes WHERE user_id = ?", [id])?;
        tx.execute("DELETE FROM vm_owners WHERE user_id = ?", [id])?;
        let n = tx.execute("DELETE FROM users WHERE id = ?", [id])?;
        tx.commit()?;
        Ok(n > 0)
    }

    // ---------- meta (onboarding, imports) ----------

    pub fn get_meta(&self, k: &str) -> rusqlite::Result<Option<String>> {
        self.conn()
            .query_row("SELECT v FROM meta WHERE k = ?", [k], |r| r.get(0))
            .optional()
    }

    pub fn set_meta(&self, k: &str, v: &str) -> rusqlite::Result<()> {
        self.conn().execute(
            "INSERT INTO meta(k, v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
            params![k, v],
        )?;
        Ok(())
    }
}
