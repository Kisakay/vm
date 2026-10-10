// User accounts + VM assignments (native bun:sqlite, zero deps).
// Dedicated USERS_DB_FILE database (separate from metrics.db): users, vm_owners, vm_quota, acct_tokens.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

export interface UserRow {
  id: string;
  email: string;
  pass_hash: string | null;
  role: string;
  totp_secret: string | null;
  active: number;
  created_at: number;
}

export interface TokenRow {
  token_hash: string;
  user_id: string;
  kind: string;
  expires: number;
}

let db: Database | null = null;
let dbPath = "";

export function usersDbPath(): string {
  return dbPath;
}

export function openUsersDb(path: string): Database {
  if (db && dbPath === path) return db;
  if (db) {
    try { db.close(); } catch {}
    db = null;
  }
  mkdirSync(dirname(path), { recursive: true });
  db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`CREATE TABLE IF NOT EXISTS users(
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user', totp_secret TEXT,
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS vm_owners(
    vm TEXT PRIMARY KEY, user_id TEXT NOT NULL, assigned_at INTEGER NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS vm_quota(
    vm TEXT PRIMARY KEY, max_backups INTEGER NOT NULL DEFAULT 3);`);
  db.exec(`CREATE TABLE IF NOT EXISTS vm_meta(
    vm TEXT PRIMARY KEY, pool TEXT NOT NULL DEFAULT 'default');`);
  db.exec(`CREATE TABLE IF NOT EXISTS acct_tokens(
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    kind TEXT NOT NULL, expires INTEGER NOT NULL);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tokens_user ON acct_tokens(user_id);`);
  // Account SSH public keys (serial proxy: `ssh -p 2222 <vm>@…`).
  db.exec(`CREATE TABLE IF NOT EXISTS user_ssh_keys(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL,
    key_type TEXT NOT NULL, key_b64 TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sshkeys_user ON user_ssh_keys(user_id);`);
  // VM identities: libvirt name = uuid (stable, never renamed),
  // human display name (unique) for the API, the panel and SSH.
  // Historical VMs: backfill (uuid = display = libvirt name) at boot.
  db.exec(`CREATE TABLE IF NOT EXISTS vm_names(
    uuid TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL);`);
  dbPath = path;
  return db;
}

function needDb(): Database {
  if (!db) throw new Error("users.db not open (USERS_DB_FILE?)");
  return db;
}

export function shaToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newId(): string {
  return randomBytes(8).toString("hex");
}

/** New plaintext token (returned only once) + stored hash. */
export function newRawToken(): string {
  return randomBytes(32).toString("hex");
}

// ---------- users ----------

export function getUserByEmail(email: string): UserRow | null {
  return (needDb().query("SELECT * FROM users WHERE email = ?").get(email.trim().toLowerCase()) as UserRow | null) ?? null;
}

export function getUserById(id: string): UserRow | null {
  return (needDb().query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null) ?? null;
}

export function listUsers(): Array<Pick<UserRow, "id" | "email" | "role" | "active" | "created_at">> {
  return needDb().query("SELECT id, email, role, active, created_at FROM users ORDER BY created_at").all() as Array<
    Pick<UserRow, "id" | "email" | "role" | "active" | "created_at">
  >;
}

export function createUser(email: string): UserRow {
  const now = Date.now();
  const row: UserRow = {
    id: newId(),
    email: email.trim().toLowerCase(),
    pass_hash: null,
    role: "user",
    totp_secret: null,
    active: 1,
    created_at: now,
  };
  needDb().query("INSERT INTO users(id, email, pass_hash, role, totp_secret, active, created_at) VALUES(?,?,?,?,?,?,?)").run(
    row.id, row.email, row.pass_hash, row.role, row.totp_secret, row.active, row.created_at
  );
  return row;
}

export function setUserPassword(id: string, hash: string): void {
  needDb().query("UPDATE users SET pass_hash = ? WHERE id = ?").run(hash, id);
}

export function setUserActive(id: string, active: boolean): void {
  needDb().query("UPDATE users SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
}

export function setUserTotp(id: string, secret: string | null): void {
  needDb().query("UPDATE users SET totp_secret = ? WHERE id = ?").run(secret, id);
}

// ---------- assignments + quotas ----------

export function ownedVms(userId: string): string[] {
  return (needDb().query("SELECT vm FROM vm_owners WHERE user_id = ? ORDER BY vm").all(userId) as Array<{ vm: string }>).map(
    (r) => r.vm
  );
}

export function vmOwner(vm: string): string | null {
  const r = needDb().query("SELECT user_id FROM vm_owners WHERE vm = ?").get(vm) as { user_id: string } | null;
  return r ? r.user_id : null;
}

export function assignVm(vm: string, userId: string): void {
  needDb().query("INSERT INTO vm_owners(vm, user_id, assigned_at) VALUES(?,?,?) ON CONFLICT(vm) DO UPDATE SET user_id = excluded.user_id, assigned_at = excluded.assigned_at").run(vm, userId, Date.now());
}

export function unassignVm(vm: string): void {
  needDb().query("DELETE FROM vm_owners WHERE vm = ?").run(vm);
  needDb().query("DELETE FROM vm_quota WHERE vm = ?").run(vm);
  needDb().query("DELETE FROM vm_meta WHERE vm = ?").run(vm);
}

/** Storage pool of a VM (chosen at creation, default 'default'). */
export function vmPool(vm: string): string {
  try {
    const r = needDb().query("SELECT pool FROM vm_meta WHERE vm = ?").get(vm) as { pool: string } | null;
    return r?.pool || "default";
  } catch {
    return "default";
  }
}

export function setVmPool(vm: string, pool: string): void {
  needDb().query("INSERT INTO vm_meta(vm, pool) VALUES(?,?) ON CONFLICT(vm) DO UPDATE SET pool = excluded.pool").run(vm, pool);
}

/** Backup quota of a VM (default 3 if not configured). */
export function vmQuota(vm: string): number {
  const r = needDb().query("SELECT max_backups FROM vm_quota WHERE vm = ?").get(vm) as { max_backups: number } | null;
  return r ? r.max_backups : 3;
}

export function setVmQuota(vm: string, max: number): void {
  needDb().query("INSERT INTO vm_quota(vm, max_backups) VALUES(?,?) ON CONFLICT(vm) DO UPDATE SET max_backups = excluded.max_backups").run(vm, max);
}

// ---------- invitation / reset tokens (single use, hashed) ----------

export function purgeTokens(now: number = Date.now()): void {
  try {
    needDb().query("DELETE FROM acct_tokens WHERE expires < ?").run(now);
  } catch {}
}

export function createToken(userId: string, kind: "invite" | "reset", ttlMs: number): string {
  purgeTokens();
  const raw = newRawToken();
  needDb().query("INSERT INTO acct_tokens(token_hash, user_id, kind, expires) VALUES(?,?,?,?)").run(
    shaToken(raw), userId, kind, Date.now() + ttlMs
  );
  return raw;
}

/** Consumes a token (single use): returns {userId, kind} or null. */
export function consumeToken(raw: string): { userId: string; kind: string } | null {
  purgeTokens();
  const h = shaToken((raw ?? "").trim());
  const r = needDb().query("SELECT user_id, kind, expires FROM acct_tokens WHERE token_hash = ?").get(h) as
    | { user_id: string; kind: string; expires: number }
    | null;
  if (!r || r.expires < Date.now()) return null;
  needDb().query("DELETE FROM acct_tokens WHERE token_hash = ?").run(h);
  return { userId: r.user_id, kind: r.kind };
}

export function deleteUserTokens(userId: string): void {
  needDb().query("DELETE FROM acct_tokens WHERE user_id = ?").run(userId);
}

// ---------- SSH public keys (serial proxy) ----------

export interface SshKeyRow {
  id: string;
  user_id: string;
  label: string;
  key_type: string;
  key_b64: string;
  fingerprint: string;
  created_at: number;
}

export function listUserKeys(userId: string): SshKeyRow[] {
  return needDb().query(
    "SELECT id, user_id, label, key_type, key_b64, fingerprint, created_at FROM user_ssh_keys WHERE user_id = ? ORDER BY created_at"
  ).all(userId) as SshKeyRow[];
}

export function addUserKey(userId: string, label: string, keyType: string, keyB64: string, fingerprint: string): SshKeyRow {
  const row: SshKeyRow = {
    id: newId(),
    user_id: userId,
    label: label.trim().slice(0, 64) || "key",
    key_type: keyType,
    key_b64: keyB64,
    fingerprint,
    created_at: Date.now(),
  };
  needDb().query(
    "INSERT INTO user_ssh_keys(id, user_id, label, key_type, key_b64, fingerprint, created_at) VALUES(?,?,?,?,?,?,?)"
  ).run(row.id, row.user_id, row.label, row.key_type, row.key_b64, row.fingerprint, row.created_at);
  return row;
}

export function deleteUserKey(userId: string, keyId: string): boolean {
  const r = needDb().query("DELETE FROM user_ssh_keys WHERE id = ? AND user_id = ?").run(keyId, userId);
  return (r as unknown as { changes: number }).changes > 0;
}

/** Active owner of a public key (exact match of the base64 blob). Null if unknown/inactive. */
export function findUserBySshKey(keyB64: string): UserRow | null {
  const r = needDb().query(
    "SELECT u.* FROM user_ssh_keys k JOIN users u ON u.id = k.user_id WHERE k.key_b64 = ? AND u.active = 1"
  ).get(keyB64) as UserRow | null;
  return r ?? null;
}

// ---------- VM identities (libvirt name = uuid, display in database) ----------

/** Registers a VM identity (libvirt uuid + unique display). Throws if display is taken. */
export function setVmName(uuid: string, display: string): void {
  needDb().query(
    "INSERT INTO vm_names(uuid, display) VALUES(?,?) ON CONFLICT(uuid) DO UPDATE SET display = excluded.display"
  ).run(uuid, display);
}

/** Display of a VM by its libvirt uuid. Null if unknown. */
export function getVmDisplay(uuid: string): string | null {
  const r = needDb().query("SELECT display FROM vm_names WHERE uuid = ?").get(uuid) as { display: string } | null;
  return r ? r.display : null;
}

/** Resolves an input identifier (uuid or display) to the libvirt uuid. Null if unknown. */
export function resolveVmId(input: string): string | null {
  const byUuid = needDb().query("SELECT uuid FROM vm_names WHERE uuid = ?").get(input) as { uuid: string } | null;
  if (byUuid) return byUuid.uuid;
  const byDisplay = needDb().query("SELECT uuid FROM vm_names WHERE display = ?").get(input) as { uuid: string } | null;
  return byDisplay ? byDisplay.uuid : null;
}

/** Forgets a VM identity (deletion). */
export function deleteVmName(uuid: string): void {
  needDb().query("DELETE FROM vm_names WHERE uuid = ?").run(uuid);
}

/** Backfill of historical VMs (uuid = display = libvirt name), without overwriting existing ones. */
export function backfillVmNames(names: string[]): void {
  const stmt = needDb().query("INSERT INTO vm_names(uuid, display) VALUES(?,?) ON CONFLICT DO NOTHING");
  for (const n of names) {
    try { stmt.run(n, n); } catch {}
  }
}
