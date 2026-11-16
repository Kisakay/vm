-- FROZEN copy of the users.db schema written by KisaVM 1.x (TypeScript/Bun,
-- `src/users.ts` → `openUsersDb` + `ensureUserColumns`, plus the lazily
-- created `email_changes` / `vm_pending` tables). Never edit it to follow the
-- Rust schema: the e2e tests seed their database with it to keep proving that
-- the Rust server opens (and migrates) a database written by 1.x.
-- Note: `vm_meta.description` / `vm_meta.expires_at` were added lazily by 1.x
-- on first VM-meta access; they are deliberately absent here so the Rust
-- additive migration has to add them.
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users(
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user', totp_secret TEXT,
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vm_owners(
    vm TEXT PRIMARY KEY, user_id TEXT NOT NULL, assigned_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vm_quota(
    vm TEXT PRIMARY KEY, max_backups INTEGER NOT NULL DEFAULT 3);
CREATE TABLE IF NOT EXISTS vm_meta(
    vm TEXT PRIMARY KEY, pool TEXT NOT NULL DEFAULT 'default');
CREATE TABLE IF NOT EXISTS acct_tokens(
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    kind TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON acct_tokens(user_id);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS hypervisors(
    id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, uri TEXT NOT NULL,
    ssh TEXT NOT NULL DEFAULT '', pool TEXT NOT NULL DEFAULT 'default',
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS user_ssh_keys(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL,
    key_type TEXT NOT NULL, key_b64 TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sshkeys_user ON user_ssh_keys(user_id);
CREATE TABLE IF NOT EXISTS vm_names(
    uuid TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS user_sessions(
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
    email TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires INTEGER NOT NULL,
    ip TEXT NOT NULL DEFAULT '', client TEXT NOT NULL DEFAULT '{}', label TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);
-- ensureUserColumns (P1 profiles, P2 roles, TOTP pending)
ALTER TABLE users ADD COLUMN first_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN last_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN totp_pending TEXT;
-- ensureEmailChangeTable
CREATE TABLE IF NOT EXISTS email_changes(
    user_id TEXT PRIMARY KEY, new_email TEXT NOT NULL, code_hash TEXT NOT NULL,
    expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
-- ensurePendingTable
CREATE TABLE IF NOT EXISTS vm_pending(
    id TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL, description TEXT NOT NULL DEFAULT '',
    expires_at TEXT, owner TEXT NOT NULL, cpu INTEGER NOT NULL, mem INTEGER NOT NULL,
    disk INTEGER NOT NULL, pool TEXT NOT NULL DEFAULT 'default', quota INTEGER, created_at INTEGER NOT NULL);
