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
  totp_pending?: string | null;
  active: number;
  created_at: number;
  first_name: string;
  last_name: string;
  avatar: string;
  updated_at: number;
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
  // Concurrent writes (API + timer): wait for the lock instead of failing.
  db.exec("PRAGMA busy_timeout = 5000;");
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
  // Meta keys (onboarding, HV import…).
  db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  // Hypervisor nodes (non-sensitive config; private keys on disk, never here).
  db.exec(`CREATE TABLE IF NOT EXISTS hypervisors(
    id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, uri TEXT NOT NULL,
    ssh TEXT NOT NULL DEFAULT '', pool TEXT NOT NULL DEFAULT 'default',
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);`);
  // Account SSH public keys (serial proxy: `ssh -p 2222 <vm>@…`).
  db.exec(`CREATE TABLE IF NOT EXISTS user_ssh_keys(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL,
    key_type TEXT NOT NULL, key_b64 TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sshkeys_user ON user_ssh_keys(user_id);`);
  // VM identities: libvirt name = uuid (stable, never renamed),
  // human display name (unique) for the API, panel, and SSH.
  // Legacy VMs: backfill (uuid = display = libvirt name) at boot.
  db.exec(`CREATE TABLE IF NOT EXISTS vm_names(
    uuid TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL);`);
  // Persisted sessions: a server restart no longer logs out (the bearer
  // stays valid until expiry). Only the sha256 hash of the token
  // is stored; the raw token lives only in memory and client-side.
  db.exec(`CREATE TABLE IF NOT EXISTS user_sessions(
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
    email TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires INTEGER NOT NULL,
    ip TEXT NOT NULL DEFAULT '', client TEXT NOT NULL DEFAULT '{}', label TEXT NOT NULL DEFAULT '');`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);`);
  dbPath = path;
  ensureUserColumns();
  return db;
}

/** Idempotent additive migrations of `users` (P1 profiles, P2 roles). */
function ensureUserColumns(): void {
  const cols = new Set(
    (needDb().query("PRAGMA table_info(users)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const add = (name: string, ddl: string) => {
    if (!cols.has(name)) needDb().exec(`ALTER TABLE users ADD COLUMN ${name} ${ddl}`);
  };
  add("first_name", "TEXT NOT NULL DEFAULT ''");
  add("last_name", "TEXT NOT NULL DEFAULT ''");
  add("avatar", "TEXT NOT NULL DEFAULT ''");
  add("updated_at", "INTEGER NOT NULL DEFAULT 0");
  add("totp_pending", "TEXT");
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

/** New plaintext token (returned only once) + stored hash.
 *  128 bits (32 hex): plenty for a single-use, short-lived link, and short
 *  enough that the full mail URL stays under 78 chars (no soft-wrap). */
export function newRawToken(): string {
  return randomBytes(16).toString("hex");
}

// ---------- users ----------

export function getUserByEmail(email: string): UserRow | null {
  return (needDb().query("SELECT * FROM users WHERE email = ?").get(email.trim().toLowerCase()) as UserRow | null) ?? null;
}

export function getUserById(id: string): UserRow | null {
  return (needDb().query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null) ?? null;
}

export function listUsers(): Array<Pick<UserRow, "id" | "email" | "role" | "active" | "created_at" | "first_name" | "last_name" | "avatar" | "updated_at">> {
  return needDb().query("SELECT id, email, role, active, created_at, first_name, last_name, avatar, updated_at FROM users ORDER BY created_at").all() as Array<
    Pick<UserRow, "id" | "email" | "role" | "active" | "created_at" | "first_name" | "last_name" | "avatar" | "updated_at">
  >;
}

export function createUser(email: string, role = "user"): UserRow {
  const now = Date.now();
  const row: UserRow = {
    id: newId(),
    email: email.trim().toLowerCase(),
    pass_hash: null,
    role,
    totp_secret: null,
    active: 1,
    created_at: now,
    first_name: "",
    last_name: "",
    avatar: "",
    updated_at: now,
  };
  needDb().query("INSERT INTO users(id, email, pass_hash, role, totp_secret, active, created_at, first_name, last_name, avatar, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
    row.id, row.email, row.pass_hash, row.role, row.totp_secret, row.active, row.created_at,
    row.first_name, row.last_name, row.avatar, row.updated_at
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

/** TOTP secret pending validation (setup without enable: inactive at login). */
export function setUserTotpPending(id: string, secret: string | null): void {
  needDb().query("UPDATE users SET totp_pending = ? WHERE id = ?").run(secret, id);
}

export function getUserTotpPending(id: string): string | null {
  const r = needDb().query("SELECT totp_pending FROM users WHERE id = ?").get(id) as { totp_pending: string | null } | null;
  return r?.totp_pending ?? null;
}

/** Profile: first/last names validated by the caller (validateProfileName). */
export function setUserProfile(id: string, first: string, last: string): void {
  needDb().query("UPDATE users SET first_name = ?, last_name = ?, updated_at = ? WHERE id = ?").run(
    first.trim().slice(0, 64), last.trim().slice(0, 64), Date.now(), id
  );
}

/** Avatar: filename (never a URL), "" to remove. */
export function setUserAvatar(id: string, filename: string): void {
  needDb().query("UPDATE users SET avatar = ?, updated_at = ? WHERE id = ?").run(filename.slice(0, 64), Date.now(), id);
}

/** user|admin role. The caller enforces anti-lockout guards. */
export function setUserRole(id: string, role: string): void {
  needDb().query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(role, Date.now(), id);
}

export function setUserEmail(id: string, email: string): void {
  needDb().query("UPDATE users SET email = ?, updated_at = ? WHERE id = ?").run(email.trim().toLowerCase(), Date.now(), id);
}

/** Email change: 6-digit code sent to the NEW email (15 min, 5 attempts). */
export interface EmailChangeRow {
  user_id: string;
  new_email: string;
  code_hash: string;
  expires: number;
  attempts: number;
  created: number;
}

function ensureEmailChangeTable(): void {
  needDb().exec(`CREATE TABLE IF NOT EXISTS email_changes(
    user_id TEXT PRIMARY KEY, new_email TEXT NOT NULL, code_hash TEXT NOT NULL,
    expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);`);
}

export function createEmailChange(userId: string, newEmail: string, codeHash: string, ttlMs: number): void {
  ensureEmailChangeTable();
  needDb()
    .query("INSERT INTO email_changes(user_id, new_email, code_hash, expires, attempts, created) VALUES(?,?,?,?,0,?) ON CONFLICT(user_id) DO UPDATE SET new_email = excluded.new_email, code_hash = excluded.code_hash, expires = excluded.expires, attempts = 0, created = excluded.created")
    .run(userId, newEmail.trim().toLowerCase(), codeHash, Date.now() + ttlMs, Date.now());
}

export function getEmailChange(userId: string): EmailChangeRow | null {
  try {
    ensureEmailChangeTable();
    return needDb().query("SELECT user_id, new_email, code_hash, expires, attempts, created FROM email_changes WHERE user_id = ?").get(userId) as EmailChangeRow | null;
  } catch {
    return null;
  }
}

export function bumpEmailChangeAttempts(userId: string): number {
  ensureEmailChangeTable();
  needDb().query("UPDATE email_changes SET attempts = attempts + 1 WHERE user_id = ?").run(userId);
  return getEmailChange(userId)?.attempts ?? 99;
}

export function deleteEmailChange(userId: string): void {
  try {
    ensureEmailChangeTable();
    needDb().query("DELETE FROM email_changes WHERE user_id = ?").run(userId);
  } catch {}
}

export function countAdmins(): number {
  const r = needDb().query("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get() as { n: number };
  return r?.n ?? 0;
}

/** Hard delete: account + tokens + SSH keys. VMs reassigned beforehand by the caller. */
export function deleteUserAccount(id: string): void {
  needDb().query("DELETE FROM acct_tokens WHERE user_id = ?").run(id);
  needDb().query("DELETE FROM user_ssh_keys WHERE user_id = ?").run(id);
  needDb().query("DELETE FROM users WHERE id = ?").run(id);
}

// ---------- meta (onboarding, imports) ----------

export function getMeta(k: string): string | null {
  try {
    const r = needDb().query("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | null;
    return r ? r.v : null;
  } catch {
    return null;
  }
}

export function setMeta(k: string, v: string): void {
  needDb().query("INSERT INTO meta(k, v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
}

// ---------- hypervisor nodes (P3, non-sensitive config) ----------

export interface HypervisorRow {
  id: string;
  name: string;
  uri: string;
  ssh: string;
  pool: string;
  active: number;
  created_at: number;
}

export function listHypervisors(): HypervisorRow[] {
  return needDb().query("SELECT * FROM hypervisors ORDER BY created_at").all() as HypervisorRow[];
}

export function getHypervisor(id: string): HypervisorRow | null {
  return (needDb().query("SELECT * FROM hypervisors WHERE id = ?").get(id) as HypervisorRow | null) ?? null;
}

export function getHypervisorByName(name: string): HypervisorRow | null {
  return (needDb().query("SELECT * FROM hypervisors WHERE name = ?").get(name) as HypervisorRow | null) ?? null;
}

export function createHypervisor(name: string, uri: string, ssh: string, pool: string): HypervisorRow {
  const row: HypervisorRow = {
    id: newId(), name: name.trim(), uri: uri.trim(), ssh: ssh.trim(),
    pool: pool.trim() || "default", active: 0, created_at: Date.now(),
  };
  needDb().query("INSERT INTO hypervisors(id, name, uri, ssh, pool, active, created_at) VALUES(?,?,?,?,?,?,?)").run(
    row.id, row.name, row.uri, row.ssh, row.pool, row.active, row.created_at
  );
  return row;
}

export function updateHypervisor(id: string, patch: { name?: string; uri?: string; ssh?: string; pool?: string }): void {
  const cur = getHypervisor(id);
  if (!cur) throw new Error("node not found");
  const next = {
    name: (patch.name ?? cur.name).trim(),
    uri: (patch.uri ?? cur.uri).trim(),
    ssh: (patch.ssh ?? cur.ssh).trim(),
    pool: (patch.pool ?? cur.pool).trim() || "default",
  };
  // URI/SSH change = re-trust required (back to inactive).
  const resetActive = (next.uri !== cur.uri || next.ssh !== cur.ssh) ? 0 : cur.active;
  try {
    needDb().query("UPDATE hypervisors SET name = ?, uri = ?, ssh = ?, pool = ?, active = ? WHERE id = ?").run(
      next.name, next.uri, next.ssh, next.pool, resetActive, id
    );
  } catch {
    throw new Error("node name already in use");
  }
}

export function setHypervisorActive(id: string, active: boolean): void {
  needDb().query("UPDATE hypervisors SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
}

export function deleteHypervisor(id: string): void {
  needDb().query("DELETE FROM hypervisors WHERE id = ?").run(id);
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

/** Idempotent additive migrations of `vm_meta` (description, expiry). */
function ensureVmMetaColumns(): void {
  const cols = new Set(
    (needDb().query("PRAGMA table_info(vm_meta)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!cols.has("description")) needDb().exec("ALTER TABLE vm_meta ADD COLUMN description TEXT NOT NULL DEFAULT ''");
  if (!cols.has("expires_at")) needDb().exec("ALTER TABLE vm_meta ADD COLUMN expires_at TEXT");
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
  ensureVmMetaColumns();
  needDb().query("INSERT INTO vm_meta(vm, pool) VALUES(?,?) ON CONFLICT(vm) DO UPDATE SET pool = excluded.pool").run(vm, pool);
}

export interface VmMeta {
  pool: string;
  description: string;
  expiresAt: string | null;
}

/** VM meta (pool + description + expiry). Missing = defaults. */
export function getVmMeta(vm: string): VmMeta {
  try {
    ensureVmMetaColumns();
    const r = needDb().query("SELECT pool, description, expires_at FROM vm_meta WHERE vm = ?").get(vm) as {
      pool: string;
      description: string;
      expires_at: string | null;
    } | null;
    if (!r) return { pool: "default", description: "", expiresAt: null };
    return { pool: r.pool || "default", description: r.description || "", expiresAt: r.expires_at || null };
  } catch {
    return { pool: "default", description: "", expiresAt: null };
  }
}

/** Partial meta update (undefined fields = unchanged). */
export function setVmMeta(vm: string, patch: { pool?: string; description?: string; expiresAt?: string | null }): void {
  ensureVmMetaColumns();
  const cur = getVmMeta(vm);
  const pool = patch.pool ?? cur.pool;
  const description = patch.description ?? cur.description;
  const expiresAt = patch.expiresAt === undefined ? cur.expiresAt : patch.expiresAt;
  needDb()
    .query("INSERT INTO vm_meta(vm, pool, description, expires_at) VALUES(?,?,?,?) ON CONFLICT(vm) DO UPDATE SET pool = excluded.pool, description = excluded.description, expires_at = excluded.expires_at")
    .run(vm, pool, description, expiresAt);
}

/** All metas (expiry loop). */
export function listVmMeta(): Array<{ vm: string; pool: string; description: string; expiresAt: string | null }> {
  try {
    ensureVmMetaColumns();
    return (needDb().query("SELECT vm, pool, description, expires_at FROM vm_meta").all() as Array<{
      vm: string;
      pool: string;
      description: string;
      expires_at: string | null;
    }>).map((r) => ({ vm: r.vm, pool: r.pool || "default", description: r.description || "", expiresAt: r.expires_at || null }));
  } catch {
    return [];
  }
}

/** Backup quota of a VM (default 3 if unconfigured). */
export function vmQuota(vm: string): number {
  const r = needDb().query("SELECT max_backups FROM vm_quota WHERE vm = ?").get(vm) as { max_backups: number } | null;
  return r ? r.max_backups : 3;
}

export interface PendingVm {
  id: string;
  display: string;
  description: string;
  expiresAt: string | null;
  owner: string;
  cpu: number;
  mem: number;
  disk: number;
  pool: string;
  quota: number | null;
  createdAt: number;
}

function ensurePendingTable(): void {
  needDb().exec(`CREATE TABLE IF NOT EXISTS vm_pending(
    id TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL, description TEXT NOT NULL DEFAULT '',
    expires_at TEXT, owner TEXT NOT NULL, cpu INTEGER NOT NULL, mem INTEGER NOT NULL,
    disk INTEGER NOT NULL, pool TEXT NOT NULL DEFAULT 'default', quota INTEGER, created_at INTEGER NOT NULL);`);
}

/** Create a "pending setup" reservation (no libvirt domain). */
export function createPending(p: Omit<PendingVm, "createdAt">): PendingVm {
  ensurePendingTable();
  const row: PendingVm = { ...p, createdAt: Date.now() };
  needDb()
    .query("INSERT INTO vm_pending(id, display, description, expires_at, owner, cpu, mem, disk, pool, quota, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(row.id, row.display, row.description, row.expiresAt, row.owner, row.cpu, row.mem, row.disk, row.pool, row.quota, row.createdAt);
  return row;
}

function pendingRow(r: {
  id: string;
  display: string;
  description: string;
  expires_at: string | null;
  owner: string;
  cpu: number;
  mem: number;
  disk: number;
  pool: string;
  quota: number | null;
  created_at: number;
}): PendingVm {
  return {
    id: r.id,
    display: r.display,
    description: r.description || "",
    expiresAt: r.expires_at || null,
    owner: r.owner,
    cpu: r.cpu,
    mem: r.mem,
    disk: r.disk,
    pool: r.pool || "default",
    quota: r.quota,
    createdAt: r.created_at,
  };
}

export function getPending(id: string): PendingVm | null {
  try {
    ensurePendingTable();
    const r = needDb().query("SELECT * FROM vm_pending WHERE id = ?").get(id) as {
      id: string;
      display: string;
      description: string;
      expires_at: string | null;
      owner: string;
      cpu: number;
      mem: number;
      disk: number;
      pool: string;
      quota: number | null;
      created_at: number;
    } | null;
    return r ? pendingRow(r) : null;
  } catch {
    return null;
  }
}

export function listPending(): PendingVm[] {
  try {
    ensurePendingTable();
    return (needDb().query("SELECT * FROM vm_pending ORDER BY created_at").all() as Array<{
      id: string;
      display: string;
      description: string;
      expires_at: string | null;
      owner: string;
      cpu: number;
      mem: number;
      disk: number;
      pool: string;
      quota: number | null;
      created_at: number;
    }>).map(pendingRow);
  } catch {
    return [];
  }
}

export function pendingDisplayExists(display: string): boolean {
  try {
    ensurePendingTable();
    return !!needDb().query("SELECT id FROM vm_pending WHERE display = ?").get(display);
  } catch {
    return false;
  }
}

export function getPendingByDisplay(display: string): PendingVm | null {
  try {
    ensurePendingTable();
    const r = needDb().query("SELECT * FROM vm_pending WHERE display = ?").get(display) as {
      id: string;
      display: string;
      description: string;
      expires_at: string | null;
      owner: string;
      cpu: number;
      mem: number;
      disk: number;
      pool: string;
      quota: number | null;
      created_at: number;
    } | null;
    return r ? pendingRow(r) : null;
  } catch {
    return null;
  }
}

export function deletePending(id: string): boolean {
  try {
    ensurePendingTable();
    const r = needDb().query("DELETE FROM vm_pending WHERE id = ?").run(id);
    return Number(r.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

export function setVmQuota(vm: string, max: number): void {
  needDb().query("INSERT INTO vm_quota(vm, max_backups) VALUES(?,?) ON CONFLICT(vm) DO UPDATE SET max_backups = excluded.max_backups").run(vm, max);
}

// ---------- invitation / reset tokens (single-use, hashed) ----------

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

/** Consume a token (single-use): returns {userId, kind} or null. */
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

/**
 * Non-destructive lookup: lets the caller validate the account BEFORE burning
 * the token (an inactive account must not consume the link), and tell
 * "expired" apart from "unknown" for the UI/audit.
 */
export function peekToken(raw: string): { userId: string; kind: string; expired: boolean } | null {
  const h = shaToken((raw ?? "").trim());
  const r = needDb().query("SELECT user_id, kind, expires FROM acct_tokens WHERE token_hash = ?").get(h) as
    | { user_id: string; kind: string; expires: number }
    | null;
  if (!r) return null;
  return { userId: r.user_id, kind: r.kind, expired: r.expires < Date.now() };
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

/** Active owner of a public key (exact base64 blob match). Null if unknown/inactive. */
export function findUserBySshKey(keyB64: string): UserRow | null {
  const r = needDb().query(
    "SELECT u.* FROM user_ssh_keys k JOIN users u ON u.id = k.user_id WHERE k.key_b64 = ? AND u.active = 1"
  ).get(keyB64) as UserRow | null;
  return r ?? null;
}

// ---------- VM identities (libvirt name = uuid, display in DB) ----------

/** Register a VM identity (libvirt uuid + unique display). Throws if display is taken. */
export function setVmName(uuid: string, display: string): void {
  needDb().query(
    "INSERT INTO vm_names(uuid, display) VALUES(?,?) ON CONFLICT(uuid) DO UPDATE SET display = excluded.display"
  ).run(uuid, display);
}

/** Display name of a VM by its libvirt uuid. Null if unknown. */
export function getVmDisplay(uuid: string): string | null {
  const r = needDb().query("SELECT display FROM vm_names WHERE uuid = ?").get(uuid) as { display: string } | null;
  return r ? r.display : null;
}

/** Resolve an input identifier (uuid or display) to the libvirt uuid. Null if unknown. */
export function resolveVmId(input: string): string | null {
  const byUuid = needDb().query("SELECT uuid FROM vm_names WHERE uuid = ?").get(input) as { uuid: string } | null;
  if (byUuid) return byUuid.uuid;
  const byDisplay = needDb().query("SELECT uuid FROM vm_names WHERE display = ?").get(input) as { uuid: string } | null;
  return byDisplay ? byDisplay.uuid : null;
}

/** Forget a VM identity (deletion). */
export function deleteVmName(uuid: string): void {
  needDb().query("DELETE FROM vm_names WHERE uuid = ?").run(uuid);
}

/** Backfill legacy VMs (uuid = display = libvirt name), without overwriting existing rows. */
export function backfillVmNames(names: string[]): void {
  const stmt = needDb().query("INSERT INTO vm_names(uuid, display) VALUES(?,?) ON CONFLICT DO NOTHING");
  for (const n of names) {
    try { stmt.run(n, n); } catch {}
  }
}

// ---------- persisted sessions (survive restart) ----------

export interface SessionRow {
  token_hash: string;
  user_id: string;
  role: string;
  email: string;
  created_at: number;
  expires: number;
  ip: string;
  client: string;
  label: string;
}

export function upsertSession(r: SessionRow): void {
  needDb().query(
    "INSERT INTO user_sessions(token_hash, user_id, role, email, created_at, expires, ip, client, label) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET role = excluded.role, email = excluded.email, expires = excluded.expires, ip = excluded.ip, client = excluded.client, label = excluded.label"
  ).run(r.token_hash, r.user_id, r.role, r.email, r.created_at, r.expires, r.ip, r.client, r.label);
}

export function listAllSessions(): SessionRow[] {
  return needDb().query(
    "SELECT token_hash, user_id, role, email, created_at, expires, ip, client, label FROM user_sessions"
  ).all() as SessionRow[];
}

export function deleteSessionByHash(hash: string): boolean {
  const r = needDb().query("DELETE FROM user_sessions WHERE token_hash = ?").run(hash);
  return (r as unknown as { changes: number }).changes > 0;
}

/** Revoke an account's sessions (except excluded hash). Returns the count. */
export function deleteUserSessions(userId: string, exceptHash?: string | null): number {
  const r = exceptHash
    ? needDb().query("DELETE FROM user_sessions WHERE user_id = ? AND token_hash != ?").run(userId, exceptHash)
    : needDb().query("DELETE FROM user_sessions WHERE user_id = ?").run(userId);
  return (r as unknown as { changes: number }).changes ?? 0;
}

export function deleteExpiredSessions(now: number = Date.now()): number {
  const r = needDb().query("DELETE FROM user_sessions WHERE expires < ?").run(now);
  return (r as unknown as { changes: number }).changes ?? 0;
}

export function updateSessionLabelByHash(hash: string, label: string): boolean {
  const r = needDb().query("UPDATE user_sessions SET label = ? WHERE token_hash = ?").run(label, hash);
  return (r as unknown as { changes: number }).changes > 0;
}

export function updateSessionEmail(userId: string, email: string): void {
  needDb().query("UPDATE user_sessions SET email = ? WHERE user_id = ?").run(email, userId);
}
