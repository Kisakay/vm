// vm-manager - minimal Bun backend that wraps virsh / qemu-img / virt-install.
// No npm dependency. Run with: bun run server.ts
//
// Env:
//   PORT=13501 HOST=127.0.0.1
//   VM_API_KEY=<key>              : API key (recommended in prod via file)
//   VM_API_KEY_FILE=./data/api.key : file containing the key (chmod 600)
//   IMAGE_DIR=/var/lib/libvirt/images ISO_DIR=/var/lib/libvirt/isos
//   USERS_DB_FILE=./data/users.db: email+password accounts + VM assignments (sqlite)
//   SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/SMTP_FROM/SMTP_TLS=ssl|starttls|off
//                                 : invitation + reset mails (empty = disabled,
//                                   the admin copies the URL from the API response)
//
// Auth: all /api/* routes require `Authorization: Bearer <key>`.
// Generate a key: bun run genkey

import { timingSafeEqual, createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, appendFileSync, mkdirSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { parseClient, parseDomstats, parseDommemstat, detectOS, parseGraphics, stripGraphicsPasswd, parseDomblklist, parseLsL, parseSnapshotList, sanitizeIsoName, parsePoolInfo, parsePoolList, parseProcNetDev, parseNetList, extractXmlName, scheduleDue, totpVerify, newTotpSecret, detectIsoDistro, isValidEmail, passwordPolicy, totpAccountUrl, parseSshPubkey, validateProfileName, avatarKindFromBytes, CLOUD_IMAGES, CLOUD_HOSTNAME_RE, CLOUD_USER_RE, CLOUD_RESERVED_USERS, buildCloudUserData, buildCloudMetaData, parseHvPoolPath, parseSumsLine, todayStr, parseExpiryDate, isExpired, checkVmDescription } from "./lib.ts";
import type { ScheduleEntry } from "./lib.ts";
import type { ClientInfo } from "./lib.ts";
import { openUsersDb, getUserByEmail, getUserById, listUsers, createUser, setUserPassword, setUserActive, setUserTotp, setUserTotpPending, getUserTotpPending, setUserProfile, setUserAvatar, setUserRole, setUserEmail, createEmailChange, getEmailChange, bumpEmailChangeAttempts, deleteEmailChange, countAdmins, deleteUserAccount, getMeta, setMeta, listHypervisors, getHypervisor, getHypervisorByName, createHypervisor, updateHypervisor, setHypervisorActive, deleteHypervisor, newId, ownedVms, vmOwner, assignVm, unassignVm, vmQuota, setVmQuota, vmPool, setVmPool, getVmMeta, setVmMeta, listVmMeta, createPending, getPending, listPending, pendingDisplayExists, getPendingByDisplay, deletePending, createToken, consumeToken, deleteUserTokens, purgeTokens, listUserKeys, addUserKey, deleteUserKey, findUserBySshKey, setVmName, getVmDisplay, resolveVmId, deleteVmName, backfillVmNames } from "./users.ts";
import type { Database } from "bun:sqlite";
import { smtpConfigFromEnv, sendMail, inviteMail, resetMail, emailChangeMail, pendingMail } from "./smtp.ts";

const PORT = Number(process.env.PORT ?? 13501);
const HOST = process.env.HOST ?? "127.0.0.1";
const IMAGE_DIR = process.env.IMAGE_DIR ?? "/var/lib/libvirt/images";
const ISO_DIR = process.env.ISO_DIR ?? "/var/lib/libvirt/isos";
// Remote mode: the virsh daemon lives on another host (e.g. 192.168.50.10).
//   LIBVIRT_URI=qemu+ssh://root@192.168.50.10/system
//   REMOTE_SSH=root@192.168.50.10  (host where disks + ISOs live)
// Empty = local daemon.
const LIBVIRT_URI = process.env.LIBVIRT_URI ?? "";
const REMOTE_SSH = process.env.REMOTE_SSH ?? "";
const LIBVIRT_POOL = process.env.LIBVIRT_POOL ?? "default";
const SSH_KEY_FILE = process.env.SSH_KEY_FILE ?? "";
const SSH_KNOWN_HOSTS_FILE = process.env.SSH_KNOWN_HOSTS_FILE ?? "";
const SSH_STRICT = process.env.SSH_STRICT_HOST_CHECK ?? "accept-new";
const REMOTE_ISO_DIRS = (process.env.REMOTE_ISO_DIRS ?? "/var/lib/libvirt/isos,/var/lib/libvirt/images,/srv/isos").split(",").map((s) => s.trim()).filter(Boolean);
const LOCAL_ISO_DIRS = [ISO_DIR, IMAGE_DIR, "/srv/isos"];
const REMOTE = LIBVIRT_URI !== "";
// Host key verification on the libvirt side: normal (default, safe) or ignore (TOFU, discouraged).
const LIBVIRT_KNOWN_HOSTS_VERIFY = process.env.LIBVIRT_KNOWN_HOSTS_VERIFY ?? "normal";
// noVNC console: static files + built-in WebSocket->VNC bridge (no external websockify).
const NOVNC_DIR = process.env.NOVNC_DIR ?? ""; // e.g. ${pkgs.novnc}/share/webapps/novnc (empty = console disabled)
const CONSOLE_URL_BASE = process.env.CONSOLE_URL_BASE ?? ""; // e.g. https://vm.example.com (default: http://HOST:PORT)
const VNC_LISTEN = process.env.VNC_LISTEN ?? (REMOTE ? "0.0.0.0" : "127.0.0.1");
const CONSOLE_TOKEN_TTL_MS = 90_000;
// Roles: legacy admin key + optional `role:key` file (reader = GET only).
const API_KEYS_FILE = process.env.API_KEYS_FILE ?? "";
// TOTP RFC 6238 in addition to the key (base32 secret file, chmod 600).
const TOTP_FILE = process.env.TOTP_FILE ?? "";
// Outgoing webhook (best-effort JSON POST on each action).
const WEBHOOK_URL = process.env.WEBHOOK_URL ?? "";
// Live migration destination (e.g. qemu+ssh://user@other-host/system).
const MIGRATE_DEST = process.env.MIGRATE_DEST ?? "";
// qcow2 backups (folder ON the hypervisor in remote mode).
const BACKUP_DIR = process.env.BACKUP_DIR ?? "/var/lib/libvirt/backups";
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP ?? 3);
const POOL_ALERT_PCT = Number(process.env.POOL_ALERT_PCT ?? 90);
// Persisted metrics (local sqlite, zero deps).
const STATS_DB = process.env.STATS_DB_FILE ?? "";
const STATS_INTERVAL_MS = Number(process.env.STATS_INTERVAL_MS ?? 10000);
const STATS_RETENTION_DAYS = Number(process.env.STATS_RETENTION_DAYS ?? 7);
// Audit log (JSON lines, outside the store).
const AUDIT_FILE = process.env.AUDIT_FILE ?? "";
// Scheduling (JSON file).
const SCHEDULE_FILE = process.env.SCHEDULE_FILE ?? "./data/schedules.json";
// Direct download of official ISOs: allowed hosts only (anti-SSRF).
const FETCH_ALLOW = (process.env.FETCH_ALLOW_HOSTS ?? "cdimage.debian.org,releases.ubuntu.com,cdimages.ubuntu.com,download.rockylinux.org,repo.almalinux.org,download.fedoraproject.org,geo.mirror.pkgbuild.com,mirror.pkgbuild.com,cloud.debian.org,cloud-images.ubuntu.com").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
// User accounts (email+password, user roles): dedicated sqlite database.
const USERS_DB = process.env.USERS_DB_FILE ?? "./data/users.db";
// SSH -> serial proxy: built-in fake sshd (ssh2). 0/empty = disabled.
//   SERIAL_SSH_PORT=2222 SERIAL_SSH_HOST=127.0.0.1
//   SERIAL_SSH_HOST_KEY_FILE=/var/lib/vm-manager/ssh/serial_host_ed25519
//   SERIAL_SSH_PUBLIC=hg-proxy.soren.com:2222 (empty = no SSH help in the panel)
// Auth = public key of an active panel account assigned to the VM (SSH user = VM uuid).
const SERIAL_SSH_PORT = Number(process.env.SERIAL_SSH_PORT ?? 0);
const SERIAL_SSH_HOST = process.env.SERIAL_SSH_HOST ?? "127.0.0.1";
const SERIAL_SSH_HOST_KEY_FILE = process.env.SERIAL_SSH_HOST_KEY_FILE ?? "";
// Public endpoint of the proxy (as exposed on the WAN, e.g. hg-proxy.soren.com:2222):
// shown in the panel (empty = proxy not exposed, no SSH help).
const SERIAL_SSH_PUBLIC = (process.env.SERIAL_SSH_PUBLIC ?? "").trim();
// Public URL of the app (invitation/reset links in emails).
const APP_URL = (CONSOLE_URL_BASE || `http://${HOST}:${PORT}`).replace(/\/$/, "");
// Outgoing SMTP (invitation + password reset). Empty = mails disabled (the admin copies the URL).
const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
const RESET_TTL_MS = 3600 * 1000;

// Hypervisors: JSON [{name, uri, ssh, pool}] via HYPERVISORS, otherwise fallback
// history on a "default" entry (LIBVIRT_URI/REMOTE_SSH/LIBVIRT_POOL).
// Remote example: {name:"hv1", uri:"qemu+ssh://root@192.168.50.10/system",
//   ssh:"root@192.168.50.10", pool:"default"}. Empty = local daemon.
interface HV {
  id: string;
  name: string;
  uri: string;
  ssh: string;
  pool: string;
  remote: boolean;
}
function parseHVs(): HV[] {
  const raw = (process.env.HYPERVISORS ?? "").trim();
  if (raw) {
    try {
      const arr = JSON.parse(raw) as Array<{ name?: unknown; uri?: unknown; ssh?: unknown; pool?: unknown }>;
      if (Array.isArray(arr)) {
        const out: HV[] = [];
        for (const e of arr) {
          const name = String(e?.name ?? "").trim();
          if (!name || !/^[a-zA-Z0-9._-]+$/.test(name) || out.some((h) => h.name === name)) continue;
          const uri = String(e?.uri ?? "");
          out.push({ id: "nix:" + name, name, uri, ssh: String(e?.ssh ?? ""), pool: String(e?.pool ?? "") || "default", remote: uri !== "" });
        }
        if (out.length) return out;
        console.error("[hv] HYPERVISORS invalid/empty, legacy fallback");
      }
    } catch (e: any) {
      console.error("[hv] invalid HYPERVISORS JSON, legacy fallback: " + (e?.message ?? e));
    }
  }
  return [{ id: "legacy", name: "default", uri: LIBVIRT_URI, ssh: REMOTE_SSH, pool: LIBVIRT_POOL, remote: REMOTE }];
}
let HVS = parseHVs();
function defaultHv(): HV {
  return HVS[0];
}
if (HVS.length > 1) console.error(`[hv] ${HVS.length} hypervisors: ${HVS.map((h) => h.name).join(", ")}`);

const HV_GLOBAL_ROUTES = ["/api/auth/", "/api/hypervisors", "/api/audit", "/api/jobs/", "/api/users"];
// Per-request hv resolution: global routes -> default, otherwise ?hv= (400 if unknown).
function hvFromParam(v: string | null, p: string): HV | null {
  if (HV_GLOBAL_ROUTES.some((pre) => p.startsWith(pre))) return defaultHv();
  return hvByName(v);
}

function hvByName(name: string | null | undefined): HV | null {
  if (!name) return defaultHv();
  return HVS.find((h) => h.name === name) ?? null;
}

// Current hypervisor of the request (via AsyncLocalStorage: the helpers
// virshCmd/sshRun/etc. stay unchanged at call sites).
import { AsyncLocalStorage } from "node:async_hooks";
const hvStore = new AsyncLocalStorage<HV>();
function curHV(): HV {
  return hvStore.getStore() ?? defaultHv();
}

// Remote ISO folder: first of REMOTE_ISO_DIRS that is (or becomes) writable.
// Otherwise an actionable error with the exact command to run on the hypervisor.
async function remoteWritableIsoDir(hv: HV = curHV()): Promise<{ ok: boolean; dir?: string; error?: string }> {
  for (const d of REMOTE_ISO_DIRS) {
    const mk = await sshRun(["mkdir", "-p", d], hv);
    if (mk.code !== 0) continue;
    const w = await sshRun(["test", "-w", d], hv);
    if (w.code === 0) return { ok: true, dir: d };
  }
  const tried = REMOTE_ISO_DIRS.join(", ") || "(none configured)";
  const user = (hv.ssh.split("@")[0] || "user").trim() || "user";
  return {
    ok: false,
    error:
      `no writable ISO directory on the hypervisor (tried: ${tried}). ` +
      `On the hypervisor, as root: mkdir -p /var/lib/libvirt/isos && chown ${user}:libvirtd /var/lib/libvirt/isos && chmod 775 /var/lib/libvirt/isos`,
  };
}

const NAME_RE = /^[a-zA-Z0-9._-]+$/;
const ACTIONS = new Set(["start", "shutdown", "reboot", "destroy", "suspend", "resume", "autostart", "noautostart"]);

// Displayed version (settings) to check what is really running.
let APP_VERSION = "dev";
try {
  APP_VERSION = (JSON.parse(readFileSync(import.meta.dir + "/package.json", "utf8")) as { version?: string }).version ?? "dev";
} catch {
  /* dev local */
}

// index.html template read once (the version is injected per request).
let indexCache: string | null = null;
async function indexHtmlTemplate(): Promise<string> {
  if (indexCache === null) {
    indexCache = await Bun.file(import.meta.dir + "/public/index.html").text();
  }
  return indexCache;
}

// ---------- API key ----------
function loadApiKey(): string {
  const fromEnv = (process.env.VM_API_KEY ?? "").trim();
  if (fromEnv) return fromEnv;
  const file = process.env.VM_API_KEY_FILE ?? "./data/api.key";
  if (existsSync(file)) {
    const k = readFileSync(file, "utf8").trim().split("\n")[0]?.trim() ?? "";
    if (k) return k;
  }
  console.error(
    "ERROR: no API key configured.\n" +
    "  Generate one:  bun run genkey\n" +
    "  Then export VM_API_KEY or VM_API_KEY_FILE and restart.",
  );
  process.exit(1);
}
const API_KEY: string = loadApiKey();
const API_KEY_SOURCE = (process.env.VM_API_KEY ?? "").trim() ? "env" : "file";
console.error(`[auth] API key loaded (${API_KEY_SOURCE}, ${API_KEY.length} chars)`);
if (API_KEY.length < 32) {
  console.error("ERROR: VM_API_KEY too short (min 32 characters).");
  process.exit(1);
}
const API_KEY_HASH = createHash("sha256").update(API_KEY).digest();

// ---------- anti brute-force rate limit (memory) ----------
const fails = new Map<string, { n: number; resetAt: number; banUntil: number }>();
function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || (req as any).socket?.remoteAddress
    || "unknown";
}

/** Client of a session (browser/OS/device/language): captured at login. */
function clientOf(req: Request): ClientInfo {
  return parseClient(req.headers.get("user-agent") ?? "", req.headers.get("accept-language") ?? "");
}
function noteFail(ip: string): void {
  const now = Date.now();
  const st = fails.get(ip);
  const s = st && st.resetAt > now ? st : { n: 0, resetAt: now + 60_000, banUntil: 0 };
  s.n++;
  if (s.n >= 10) s.banUntil = now + 5 * 60_000; // 10 failures/min -> 5 min ban
  fails.set(ip, s);
}

// Onboarding: dedicated rate-limit (5 tries/hour/IP) + step tokens (1 h).
const onboardFails = new Map<string, { n: number; resetAt: number }>();
function onboardLimited(ip: string): boolean {
  const now = Date.now();
  const st = onboardFails.get(ip);
  return !!st && st.resetAt > now && st.n >= 5;
}
function onboardNoteFail(ip: string): void {
  const now = Date.now();
  const st = onboardFails.get(ip);
  const s = st && st.resetAt > now ? st : { n: 0, resetAt: now + 3600_000 };
  s.n++;
  onboardFails.set(ip, s);
}
const setupTokens = new Map<string, number>();
function validSetupToken(t: string): boolean {
  const exp = setupTokens.get(t);
  if (!exp) return false;
  if (exp < Date.now()) {
    setupTokens.delete(t);
    return false;
  }
  return true;
}

/** true if no admin account exists: the admin (API key) must create one. */
function needAdmin(): boolean {
  try {
    if (!udb()) return false;
    return countAdmins() === 0;
  } catch {
    return false;
  }
}

/** Onboarding required? (never done AND no admin in the database). */
function onboardingNeeded(): boolean {
  try {
    if (!udb()) return false;
    return getMeta("onboarded") !== "1" && countAdmins() === 0;
  } catch {
    return false;
  }
}

async function onboardingRoute(p: string, req: Request): Promise<Response | null> {
  const d = udb();
  if (!d) return bad("accounts disabled", 503);
  const ip = clientIp(req);
  if (onboardLimited(ip)) return bad("too many attempts, try again in an hour", 429);
  const b = (await req.json().catch(() => ({}))) as any;

  if (p === "/api/onboarding/admin") {
    if (!onboardingNeeded()) {
      onboardNoteFail(ip);
      return bad("onboarding already done", 409);
    }
    const first = String(b.first_name ?? "");
    const last = String(b.last_name ?? "");
    const email = String(b.email ?? "").trim().toLowerCase();
    if (validateProfileName(first) || validateProfileName(last)) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email || "?", "invalid first/last name", req);
      return bad("invalid first/last name (1-64 characters)", 400);
    }
    if (!isValidEmail(email)) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email || "?", "invalid email", req);
      return bad("invalid email", 400);
    }
    const pol = passwordPolicy(String(b.password ?? ""));
    if (pol) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email, "password refused: " + pol, req);
      return bad(pol, 400);
    }
    if (getUserByEmail(email)) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email, "account exists", req);
      return bad("account exists", 409);
    }
    let u;
    try {
      u = createUser(email, "admin");
    } catch {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email, "account exists (race)", req);
      return bad("account exists", 409);
    }
    setUserProfile(u.id, first, last);
    setUserPassword(u.id, await Bun.password.hash(String(b.password)));
    deleteUserTokens(u.id);
    const setup = randomBytes(24).toString("hex");
    setupTokens.set(setup, Date.now() + 3600_000);
    audit("onboard-admin", u.email, "first admin created", req);
    return Response.json({ ok: true, user: { id: u.id, email: u.email }, setupToken: setup });
  }

  if (p === "/api/onboarding/hypervisor") {
    const setup = String(b.setupToken ?? "");
    if (!validSetupToken(setup)) {
      onboardNoteFail(ip);
      return bad("invalid or expired setup session", 403);
    }
    const v = validateHvInput({
      name: String(b.name ?? "default"),
      uri: String(b.uri ?? ""),
      ssh: String(b.ssh ?? ""),
      pool: String(b.pool ?? "default"),
    });
    if (typeof v === "string") {
      onboardNoteFail(ip);
      return bad(v, 400);
    }
    const hv: HV = { id: "legacy", name: v.name, uri: v.uri, ssh: v.ssh, pool: v.pool, remote: v.uri !== "" };
    // Probe BEFORE writing: never overwrite legacy with a dead one
    // (panel totally broken otherwise, incident 2026-10-10).
    // virsh AND ssh required (ssh is used for ISO listing, backups...); local:
    // sshOk is true by construction when no ssh is configured.
    const t = await probeHv(hv.uri, hv.ssh, hvKeyFile(hv));
    if (!t.virshOk || !t.sshOk) {
      // No rate-limit here: a network failure is not an auth attempt.
      audit("onboard-hv-fail", v.name, t.error || "unreachable", req);
      return bad("hypervisor unreachable: " + (t.error || "check URI/SSH"), 502);
    }
    try {
      const ex = getHypervisor("legacy");
      if (ex) {
        updateHypervisor("legacy", { name: v.name, uri: v.uri, ssh: v.ssh, pool: v.pool });
      } else {
        d.query("INSERT INTO hypervisors(id, name, uri, ssh, pool, active, created_at) VALUES(?,?,?,?,?,?,?)").run(
          "legacy", v.name, v.uri, v.ssh, v.pool, 0, Date.now()
        );
      }
    } catch (e: any) {
      return bad("save failed: " + (e?.message ?? e), 500);
    }
    // Active iff reachable AND trusted (local = nothing to verify; remote =
    // known_hosts, otherwise activation via the Nodes page after onboarding).
    setHypervisorActive("legacy", !hv.remote || t.trusted);
    reloadHVs();
    audit("onboard-hv", v.name, `${v.uri || "local"} (virsh:ok)`, req);
    return Response.json({ ok: true, test: t });
  }

  if (p === "/api/onboarding/finish") {
    const setup = String(b.setupToken ?? "");
    if (!validSetupToken(setup)) {
      onboardNoteFail(ip);
      return bad("invalid or expired setup session", 403);
    }
    setupTokens.delete(setup);
    setMeta("onboarded", "1");
    audit("onboard", "onboarding", "completed", req);
    return Response.json({ ok: true });
  }

  return null;
}

type Role = "admin" | "reader" | "user";
const extraKeys: Array<{ role: Role; hash: Buffer }> = [];
function loadExtraKeys(): void {
  extraKeys.length = 0;
  if (!API_KEYS_FILE || !existsSync(API_KEYS_FILE)) return;
  for (const line of readFileSync(API_KEYS_FILE, "utf8").split("\n")) {
    const m = line.trim().match(/^(admin|reader)\s*:\s*(\S+)\s*$/);
    if (m && m[2].length >= 32) extraKeys.push({ role: m[1] as Role, hash: createHash("sha256").update(m[2]).digest() });
  }
}
loadExtraKeys();

function bearerOf(req: Request): string | null {
  const m = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

function roleOf(bearer: string | null): Role | null {
  if (!bearer) return null;
  const h = createHash("sha256").update(bearer).digest();
  if (h.length === API_KEY_HASH.length && timingSafeEqual(h, API_KEY_HASH)) return "admin";
  for (const k of extraKeys) {
    if (h.length === k.hash.length && timingSafeEqual(h, k.hash)) return k.role;
  }
  const s = sessions.get(bearer);
  if (s) {
    if (s.expires < Date.now()) {
      sessions.delete(bearer);
      return null;
    }
    // Fresh role from the database (immediate demotion/deactivation,
    // even without explicit revocation). Fallback: stored role if database is down.
    if (s.userId && udb()) {
      const u = getUserById(s.userId);
      if (!u || !u.active) {
        sessions.delete(bearer);
        return null;
      }
      return u.role === "admin" ? "admin" : "user";
    }
    return s.role;
  }
  return null;
}

// 12 h sessions: TOTP is only required at login, not on every request
// (unpollable otherwise). Revoked at logout, purged when expired.
// "user" sessions carry userId + email (mail+password accounts).
const SESSION_TTL_MS = 12 * 3600 * 1000;
const sessions = new Map<string, { role: Role; userId?: string; email?: string; expires: number; createdAt: number; ip: string; client: ClientInfo; label?: string }>();

/** Revokes an account's sessions (returns the count). Role change/reset/deletion. */
function revokeUserSessions(userId: string, exceptToken?: string | null): number {
  let n = 0;
  for (const [tok, s] of sessions) {
    if (s.userId === userId && tok !== exceptToken) {
      sessions.delete(tok);
      n++;
    }
  }
  return n;
}

// Avatars: <userId>.<ext> files (png/jpeg/webp, 512 KB max, magic bytes).
const AVATAR_DIR = process.env.AVATAR_DIR ?? "/var/lib/vm-manager/avatars";
const AVATAR_MAX = 512 * 1024;
function avatarPath(userId: string, ext: string): string {
  if (!/^[0-9a-f]+$/.test(userId)) throw new Error("invalid avatar");
  if (ext !== "png" && ext !== "jpg" && ext !== "webp") throw new Error("invalid avatar");
  return AVATAR_DIR + "/" + userId + "." + ext;
}
function avatarFileOf(u: { id: string; avatar: string }): string | null {
  const m = /^([0-9a-f]+)\.(png|jpg|webp)$/.exec(u.avatar ?? "");
  if (!m || m[1] !== u.id) return null;
  return AVATAR_DIR + "/" + m[1] + "." + m[2];
}

function sessionOf(bearer: string | null): { role: Role; userId?: string; email?: string; expires: number } | null {
  if (!bearer) return null;
  const s = sessions.get(bearer);
  if (!s) return null;
  if (s.expires < Date.now()) {
    sessions.delete(bearer);
    return null;
  }
  return s;
}

// Accounts database: opened lazily, best-effort (if down, accounts disabled,
// the rest (master key) keeps working).
let usersDbWarned = false;
function udb(): Database | null {
  try {
    return openUsersDb(USERS_DB);
  } catch (e: any) {
    if (!usersDbWarned) {
      usersDbWarned = true;
      console.error("[users] database unusable (" + USERS_DB + "): " + (e?.message ?? e) + "; accounts disabled");
    }
    return null;
  }
}

// VM identities: the API/panel/SSH speak display, libvirt speaks uuid.
// vmIdOf resolves (uuid or display → uuid, fallback = entry as is if database
// unavailable); vmDisp does the opposite for display (fallback = uuid).
function vmIdOf(input: string): string {
  try {
    if (udb()) return resolveVmId(input) ?? input;
  } catch {}
  return input;
}
function vmDisp(id: string): string {
  try {
    if (udb()) return getVmDisplay(id) ?? id;
  } catch {}
  return id;
}

// Best-effort send (never blocking): if SMTP is down, the admin copies the URL from the API response.
async function sendInvite(email: string, raw: string): Promise<void> {
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured; invitation to be forwarded manually for " + email);
    return;
  }
  const m = inviteMail(APP_URL, email, raw);
  try {
    await sendMail(cfg, email, m.subject, m.text);
  } catch (e: any) {
    console.error("[smtp] invitation impossible (" + email + "): " + (e?.message ?? e));
  }
}

async function sendReset(email: string, raw: string): Promise<void> {
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured; reset requested for " + email + " (no mail sent)");
    return;
  }
  const m = resetMail(APP_URL, email, raw);
  try {
    await sendMail(cfg, email, m.subject, m.text);
  } catch (e: any) {
    console.error("[smtp] reset impossible (" + email + "): " + (e?.message ?? e));
  }
}

// VNC/SPICE without password (security = ephemeral token + TLS + login): if the VM
// XML sets a passwd (manual import, virt-manager...), we remove it. Persistent via
// `virsh define` (takes effect at next boot) + live clear via the QEMU monitor
// for a running VM (`change vnc password ""` disables auth). Returns the XML
// sanitized + graphics re-parsed. Raises a clear error if the live clear fails.
async function ensureNoVncPasswd(name: string, xml: string, req?: Request): Promise<{ xml: string; g: NonNullable<ReturnType<typeof parseGraphics>> }> {
  const dname = vmDisp(name);
  const cur = parseGraphics(xml);
  if (!cur || !cur.passwd) return { xml, g: cur as NonNullable<ReturnType<typeof parseGraphics>> };
  const stripped = stripGraphicsPasswd(xml);
  const tmp = tmpdir() + "/vm-nopasswd-" + randomBytes(6).toString("hex") + ".xml";
  try {
    writeFileSync(tmp, stripped.xml);
    const def = await run(virshCmd(["define", tmp]));
    if (def.code !== 0) throw new Error(def.err || "define failed");
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
  const st = await run(virshCmd(["domstate", name]));
  const running = st.code === 0 && /^running/i.test(st.out.trim());
  if (running && cur.type === "vnc") {
    const hmp = await run(virshCmd(["qemu-monitor-command", name, "--hmp", 'change vnc password ""']));
    if (hmp.code !== 0) throw new Error("password removed from the XML, but restart the VM (live clear impossible: " + (hmp.err || "monitor unavailable") + ")");
  }
  audit("vnc-nopasswd", dname, `passwd removed (XML${running ? " + live" : ""})`, req);
  notify("vm.vnc-nopasswd", { vm: dname, live: running });
  const fresh = await run(virshCmd(["dumpxml", name]));
  if (fresh.code !== 0) throw new Error(fresh.err || "dumpxml failed");
  const g = parseGraphics(fresh.out);
  if (!g) throw new Error("no graphical console left after cleanup");
  return { xml: fresh.out, g };
}

// P3: the admin creates VMs for users -> optional owner (email or id) + backup quota
// at creation. checkOwner validates (error -> Response), applyOwner assigns.
function checkOwner(
  b: any,
  out: { user: { id: string; email: string } | null; quota: number | null }
): Response | null {
  const o = String(b?.owner ?? "").trim().toLowerCase();
  out.user = null;
  out.quota = null;
  if (!o) return null;
  if (!udb()) return bad("accounts disabled", 503);
  const u = o.includes("@") ? getUserByEmail(o) : getUserById(o);
  if (!u || !u.active) return bad("recipient account not found or disabled", 400);
  out.user = { id: u.id, email: u.email };
  if (b?.backupQuota !== undefined) {
    const q = Number(b.backupQuota);
    if (!Number.isInteger(q) || q < 0 || q > 100) return bad("invalid quota (0-100)", 400);
    out.quota = q;
  }
  return null;
}

function applyOwner(
  vm: string,
  out: { user: { id: string; email: string } | null; quota: number | null },
  note: string,
  req?: Request
): void {
  if (!out.user) return;
  assignVm(vm, out.user.id);
  if (out.quota !== null) setVmQuota(vm, out.quota);
  audit("assign", vm, `${note} -> ${out.user.email}${out.quota !== null ? ` quota=${out.quota}` : ""}`, req);
}

/** Creates a "pending setup" reservation (POST /api/vms {pending:true}):
 *  identity + hardware + owner, WITHOUT a libvirt domain. The software will be
 *  configured later (by the owner via /pending/:id/setup). */
async function createPendingVm(b: any, req: Request, hv: HV, T: string): Promise<Response> {
  if (!udb()) return bad("accounts disabled", 503);
  const display = String(b?.name ?? "").trim();
  if (!display || !NAME_RE.test(display)) return bad("invalid name (a-z, 0-9, _ - .)");
  try {
    if (resolveVmId(display) !== null) return bad(`name '${display}' already in use`, 409);
  } catch {}
  try {
    if (pendingDisplayExists(display)) return bad(`name '${display}' already reserved (pending setup)`, 409);
  } catch {}
  const clash = await run(virshCmd(["dominfo", display]));
  if (clash.code === 0) {
    try {
      setVmName(display, display);
    } catch {}
    return bad(`name '${display}' already in use`, 409);
  }
  const memMiB = parseMemToMiB(String(b?.memory ?? "4G"));
  const diskStr = parseDiskToG(String(b?.diskSize ?? "40G"));
  // parseDiskToG normalizes to a string ("20G"/"512M"): the pending stores numeric.
  const diskGB = (() => {
    const m = /^([\d.]+)([GMK])$/.exec(diskStr);
    if (!m) return 40;
    const n = parseFloat(m[1]);
    const g = m[2] === "G" ? n : m[2] === "M" ? n / 1024 : n / 1048576;
    return Math.max(1, Math.round(g));
  })();
  const vcpus = Number(b?.cpu ?? 2);
  if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 64) return bad("invalid cpu (1-64)");
  const poolReq = String(b?.pool ?? "").trim();
  if (poolReq && !NAME_RE.test(poolReq)) return bad("invalid pool (a-z, 0-9, _ - .)", 400);
  const rp = await resolvePool(poolReq || undefined);
  if (!rp.ok) return bad(rp.error ?? "pool unavailable", 400);
  const own: { user: { id: string; email: string } | null; quota: number | null } = { user: null, quota: null };
  const ownErr = checkOwner(b, own);
  if (ownErr) return ownErr;
  if (!own.user) return bad("pending setup requires an assigned account (who will configure the VM)", 400);
  let description = "";
  let expiresAt: string | null = null;
  try {
    description = checkVmDescription(b.description ?? "");
    expiresAt = parseExpiryDate(b.expiresAt ?? "");
  } catch (e: any) {
    return bad(e?.message ?? "invalid meta", 400);
  }
  const id = randomUUID();
  try {
    createPending({
      id,
      display,
      description,
      expiresAt,
      owner: own.user.id,
      cpu: vcpus,
      mem: memMiB,
      disk: diskGB,
      pool: rp.pool as string,
      quota: own.quota,
    });
  } catch {
    return bad(`name '${display}' already reserved (pending setup)`, 409);
  }
  audit("pending", T + display, `reserved for ${own.user.email} (${vcpus}c/${memMiB}M/${diskGB}G)`, req);
  notify("vm.pending", { hv: hv.name, vm: display, owner: own.user.email });
  // Closed loop on the user side: best-effort mail with a direct link to the setup.
  let mailed = false;
  const cfg = smtpConfigFromEnv();
  if (cfg) {
    try {
      const m = pendingMail(APP_URL, own.user.email, display, `${vcpus}c/${memMiB}M/${diskGB}G`, id);
      await sendMail(cfg, own.user.email, m.subject, m.text);
      mailed = true;
    } catch (e: any) {
      audit("pending", T + display, "mail de setup impossible: " + (e?.message ?? e), req);
    }
  }
  return Response.json({ ok: true, pending: true, id, mailed, setupUrl: `${APP_URL}/#/setup/${id}`, message: `VM '${display}' awaiting setup (${own.user.email} will configure the software${mailed ? "" : "; mail not sent, send them the link"})` });
}

export interface CloudCreateOpts {
  distro: string;
  hostname: string;
  username: string;
  sshKeys: string[];
  sudo: boolean;
  /** Console password in CLEAR, transient (hashed before user-data, never logged). */
  password: string | null;
}

// Validates the `cloud` block of POST /api/vms (SSH-only: never a password).
// Same convention as checkOwner: fills out, returns a Response on error.
function checkCloud(
  b: any,
  fallbackHostname: string,
  out: { opts: CloudCreateOpts | null }
): Response | null {
  out.opts = null;
  const cl = (b?.cloud ?? {}) as any;
  const distro = String(cl.distro ?? "").trim();
  if (!CLOUD_IMAGES[distro]) {
    return bad(`unknown distro (choices: ${Object.keys(CLOUD_IMAGES).join(", ")})`, 400);
  }
  const hostname = String(cl.hostname ?? fallbackHostname.trim().toLowerCase()).trim();
  if (!CLOUD_HOSTNAME_RE.test(hostname)) {
    return bad("invalid hostname (lowercase, digits, hyphens, 1-63, no hyphen at the ends)", 400);
  }
  const username = String(cl.username ?? "").trim();
  if (!CLOUD_USER_RE.test(username) || CLOUD_RESERVED_USERS.includes(username)) {
    return bad("invalid or reserved username (a-z, _, 1-32; root/debian/ubuntu forbidden)", 400);
  }
  const rawKeys = Array.isArray(cl.sshKeys) ? cl.sshKeys : [];
  // Serial/TTY console password (optional, no complexity enforced:
  // just the bcrypt limit so the check is exact). SSH stays
  // key-only in all cases (ssh_pwauth: false): with no key AND no password,
  // no entry is possible.
  const password = String(cl.password ?? "");
  if (password.length > 72) return bad("password: 72 characters maximum (bcrypt limit)", 400);
  if ((!rawKeys.length && !password) || rawKeys.length > 10) return bad("access required: 1 to 10 SSH keys and/or a password (serial console)", 400);
  const sshKeys: string[] = [];
  for (const k of rawKeys) {
    try {
      parseSshPubkey(String(k ?? ""));
      sshKeys.push(String(k).trim().split("\n")[0].trim());
    } catch (e: any) {
      return bad("invalid SSH key: " + (e?.message ?? e), 400);
    }
  }
  out.opts = { distro, hostname, username, sshKeys, sudo: cl.sudo !== false, password: password || null };
  return null;
}

/** Verifies the checksum of a downloaded base image (best-effort: warns if checksums are unreachable). */
async function verifyCloudImage(id: string, imgId: string, path: string, hv: HV): Promise<void> {
  const job = fetches.get(id);
  const img = CLOUD_IMAGES[imgId];
  if (!job || !job.ok || !img) return;
  try {
    const sums = await fetchText(img.sumsUrl);
    const upstreamBase = img.url.split("?")[0].split("/").pop() ?? "";
    const want = sums ? parseSumsLine(sums, upstreamBase) : null;
    if (!want) {
      audit("cloud-fetch", img.vol, "checksum unavailable, accepted best-effort", undefined);
      return;
    }
    const got = await hashFile(path, img.sumsAlgo, hv, hv.remote);
    if (!got || got !== want) {
      if (hv.remote) await sshRun(["rm", "-f", path], hv);
      else await run(["rm", "-f", path]);
      job.done = true;
      job.ok = false;
      job.error = "checksum " + img.sumsAlgo + " mismatch (file deleted)";
      audit("cloud-fetch", img.vol, "failed: checksum mismatch", undefined);
      notify("iso.fetched", { file: img.vol, ok: false, error: job.error });
      return;
    }
    audit("cloud-fetch", img.vol, "checksum " + img.sumsAlgo + " ok", undefined);
  } catch (e: any) {
    audit("cloud-fetch", img.vol, "verification impossible (best-effort): " + (e?.message ?? e), undefined);
  }
}

// Account routes WITHOUT prior auth (user login, invitation, reset): behind the
// same IP anti-bruteforce (fails + ban), called before isAuthorized().
async function publicAccountRoute(p: string, req: Request): Promise<Response | null> {
  const d = udb();
  if (!d) return bad("accounts disabled", 503);
  const b = (await req.json().catch(() => ({}))) as any;

  if (p === "/api/auth/user-login") {
    const email = String(b.email ?? "").trim().toLowerCase();
    const u = isValidEmail(email) ? getUserByEmail(email) : null;
    let hashOk = false;
    if (u?.pass_hash) {
      hashOk = await Bun.password.verify(String(b.password ?? ""), u.pass_hash).catch(() => false);
    } else {
      await Bun.password.hash("anti-enumeration-decoy").catch(() => null); // ~constant time
    }
    if (!u || !u.active || !hashOk) {
      noteFail(clientIp(req));
      audit("user-login", email || "?", "failed", req);
      return bad("invalid email or password", 401);
    }
    if (u.totp_secret) {
      if (!(await totpVerify(u.totp_secret, String(b.totp ?? "")))) {
        noteFail(clientIp(req));
        audit("user-login", u.email, "invalid TOTP", req);
        return bad("invalid TOTP code", 401);
      }
    }
    const sess = randomBytes(24).toString("hex");
    const dbRole = u.role === "admin" ? "admin" : "user";
    sessions.set(sess, { role: dbRole, userId: u.id, email: u.email, expires: Date.now() + SESSION_TTL_MS, createdAt: Date.now(), ip: clientIp(req), client: clientOf(req) });
    audit("user-login", u.email, "session 12h", req);
    return Response.json({ ok: true, session: sess, role: dbRole, user_id: u.id, email: u.email, first_name: u.first_name ?? "", last_name: u.last_name ?? "", avatar: u.avatar ?? "", expiresIn: SESSION_TTL_MS / 1000 });
  }

  if (p === "/api/auth/set-password") {
    const pol = passwordPolicy(String(b.password ?? ""));
    if (pol) return bad(pol, 400);
    const c = consumeToken(String(b.token ?? ""));
    const u = c ? getUserById(c.userId) : null;
    if (!u || !u.active) {
      noteFail(clientIp(req));
      return bad("invalid or expired link", 400);
    }
    setUserPassword(u.id, await Bun.password.hash(String(b.password)));
    deleteUserTokens(u.id);
    audit("user-password", u.email, c.kind === "invite" ? "initial password set" : "password reset", req);
    return Response.json({ ok: true });
  }

  if (p === "/api/auth/reset-request") {
    const email = String(b.email ?? "").trim().toLowerCase();
    const u = isValidEmail(email) ? getUserByEmail(email) : null;
    // Always OK (anti-enumeration): the mail is only sent if the account is active with a password.
    if (u && u.active && u.pass_hash) {
      const raw = createToken(u.id, "reset", RESET_TTL_MS);
      void sendReset(u.email, raw);
      audit("user-reset", u.email, "link sent", req);
    }
    return Response.json({ ok: true });
  }

  return null;
}

function isAuthorized(req: Request): boolean {
  const ip = clientIp(req);
  const now = Date.now();
  const st = fails.get(ip);
  if (st && st.banUntil > now) return false; // banned: even a valid key is rejected (anti-enumeration)
  if (roleOf(bearerOf(req))) {
    fails.delete(ip);
    return true;
  }
  noteFail(ip);
  return false;
}

const totpSecret =
  TOTP_FILE && existsSync(TOTP_FILE) ? (readFileSync(TOTP_FILE, "utf8").trim().split("\n")[0]?.trim() ?? "") : "";
const TOTP_ON = totpSecret.length >= 16;
if (TOTP_FILE && !TOTP_ON) console.error("[auth] TOTP_FILE configured but secret missing/too short; TOTP disabled");
if (TOTP_ON) console.error("[auth] TOTP required in addition to the API key");
if (extraKeys.length) console.error(`[auth] ${extraKeys.length} additional key(s) loaded (${extraKeys.filter((k) => k.role === "reader").length} read-only)`);

// ---------- audit + webhooks (best-effort, never blocking) ----------
function audit(action: string, target: string, detail: string, req?: Request): void {
  if (!AUDIT_FILE) return;
  try {
    // Simple rotation: beyond 5 MB, the old log becomes .old (one generation).
    try {
      if (existsSync(AUDIT_FILE) && statSync(AUDIT_FILE).size > 5 * 1024 * 1024) {
        renameSync(AUDIT_FILE, AUDIT_FILE + ".old");
      }
    } catch {}
    appendFileSync(
      AUDIT_FILE,
      JSON.stringify({ t: new Date().toISOString(), action, target, detail, ip: req ? clientIp(req) : undefined }) + "\n"
    );
  } catch (e: any) {
    console.error("[audit] write failed: " + (e?.message ?? e));
  }
}

// Same journal for the SSH proxy (no HTTP Request: IP passed in clear).
function auditIp(action: string, target: string, detail: string, ip?: string): void {
  if (!AUDIT_FILE) return;
  try {
    try {
      if (existsSync(AUDIT_FILE) && statSync(AUDIT_FILE).size > 5 * 1024 * 1024) {
        renameSync(AUDIT_FILE, AUDIT_FILE + ".old");
      }
    } catch {}
    appendFileSync(
      AUDIT_FILE,
      JSON.stringify({ t: new Date().toISOString(), action, target, detail, ip }) + "\n"
    );
  } catch (e: any) {
    console.error("[audit] write failed: " + (e?.message ?? e));
  }
}

function notify(event: string, data: Record<string, unknown>): void {
  if (!WEBHOOK_URL) return;
  fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event, t: new Date().toISOString(), ...data }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

// ---------- jobs longs (backups, migrations) ----------
interface Job { label: string; started: number; done: boolean; ok: boolean; error: string; result?: unknown }
const jobs = new Map<string, Job>();
function newJob(label: string): string {
  const id = randomBytes(8).toString("hex");
  jobs.set(id, { label, started: Date.now(), done: false, ok: false, error: "" });
  if (jobs.size > 50) {
    const first = jobs.keys().next().value;
    if (first) jobs.delete(first);
  }
  return id;
}

// ---------- remote ISO downloads (streamed, progress in memory) ----------
interface FetchJob { id: string; name: string; url: string; received: number; total: number; started: number; done: boolean; ok: boolean; error: string }
const fetches = new Map<string, FetchJob>();

async function contentLength(targetUrl: string): Promise<number> {
  try {
    const r = await run(["curl", "-sSLf", "-I", "--max-time", "20", targetUrl]);
    if (r.code !== 0) return 0;
    const m = r.out.match(/^content-length:\s*(\d+)/im);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

async function runFetch(id: string, targetUrl: string, finalP: string, hv: HV = curHV()): Promise<void> {
  const f = fetches.get(id);
  const fail = (error: string) => {
    const cur = fetches.get(id);
    if (cur) {
      cur.done = true;
      cur.error = error;
    }
    audit("iso-fetch", f?.name ?? id, "failed: " + error);
    notify("iso.fetched", { file: f?.name, ok: false, error });
  };
  if (!f) return;
  const partP = finalP + ".part";
  try {
    f.total = await contentLength(targetUrl);
    if (hv.remote) {
      const mk = await sshRun(["mkdir", "-p", dirname(finalP)], hv);
      if (mk.code !== 0) return fail("remote directory creation: " + (mk.err || ("exit " + mk.code)));
      const dl = Bun.spawn(["curl", "-sSLf", "--max-time", "0", targetUrl], { stdout: "pipe", stderr: "ignore" });
      const up = Bun.spawn([...sshBase(hv), hv.ssh, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
      const w = (up as any).stdin;
      if (!w) throw new Error("ssh stdin unavailable");
      for await (const chunk of (dl.stdout as any)) {
        const u = chunk as Uint8Array;
        f.received += u.length;
        await w.write(u);
      }
      w.end();
      const [codeDl, codeUp, errUp] = await Promise.all([(dl as any).exited, (up as any).exited, new Response((up as any).stderr).text()]);
      if (codeDl !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("download: curl exit " + codeDl);
      }
      if (codeUp !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("remote write: " + (errUp || ("exit " + codeUp)));
      }
      const mv = await sshRun(["mv", partP, finalP]);
      if (mv.code !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("finalization: " + mv.err);
      }
    } else {
      const dl = Bun.spawn(["curl", "-sSLf", "--max-time", "0", targetUrl], { stdout: "pipe", stderr: "ignore" });
      const w = Bun.file(partP).writer();
      try {
        for await (const chunk of (dl.stdout as any)) {
          const u = chunk as Uint8Array;
          f.received += u.length;
          await w.write(u);
        }
        w.end();
        const codeDl = await (dl as any).exited;
        if (codeDl !== 0) {
          try { unlinkSync(partP); } catch {}
          return fail("download: curl exit " + codeDl);
        }
        renameSync(partP, finalP);
      } catch (e: any) {
        try { w.end(); } catch {}
        try { unlinkSync(partP); } catch {}
        throw e;
      }
    }
    f.done = true;
    f.ok = true;
    audit("iso-fetch", f.name, `${f.received} o ok`);
    notify("iso.fetched", { file: f.name, ok: true, size: f.received });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

// ---------- persisted metrics (local sqlite, zero deps) ----------
let mdb: Database | null = null;
function metricsDb(): Database | null {
  if (!STATS_DB) return null;
  if (mdb) return mdb;
  try {
    mkdirSync(dirname(STATS_DB), { recursive: true });
    mdb = new Database(STATS_DB, { create: true });
    mdb.run("CREATE TABLE IF NOT EXISTS samples (t INTEGER, vm TEXT, cpu REAL, mem INTEGER, rx REAL, tx REAL, rd REAL, wr REAL, vcpus INTEGER)");
    mdb.run("CREATE INDEX IF NOT EXISTS idx_samples ON samples (vm, t)");
    try {
      mdb.run("ALTER TABLE samples ADD COLUMN hv TEXT DEFAULT 'default'");
    } catch {
      /* column already there */
    }
    // Verifies instead of assuming: a non-conforming schema would make
    // every INSERT silent (swallowed by the catch in recordMetrics).
    const cols = mdb.query("PRAGMA table_info(samples)").all() as Array<{ name: string }>;
    for (const c of ["t", "vm", "cpu", "mem", "rx", "tx", "rd", "wr", "vcpus", "hv"]) {
      if (!cols.some((x) => x.name === c)) throw new Error(`incomplete schema (column ${c} missing)`);
    }
    return mdb;
  } catch (e: any) {
    console.error("[stats] sqlite unavailable: " + (e?.message ?? e));
    return null;
  }
}

const prevCounters = new Map<string, { t: number; cpu: number; rx: number; tx: number; rd: number; wr: number }>();
let insertWarned = false;
async function recordMetrics(hv: HV = curHV()): Promise<void> {
  const db = metricsDb();
  if (!db) return;
  try {
    const names = (await run(virshCmd(["list", "--name"], hv))).out.split("\n").map((s) => s.trim()).filter(Boolean);
    const now = Date.now();
    for (const name of names) {
      try {
        const ds = await run(virshCmd(["domstats", name, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"], hv));
        if (ds.code !== 0) continue;
        const s = parseDomstats(ds.out);
        const rx = s.net.reduce((a, n) => a + n.rxBytes, 0);
        const tx = s.net.reduce((a, n) => a + n.txBytes, 0);
        const rd = s.block.reduce((a, b) => a + b.rdBytes, 0);
        const wr = s.block.reduce((a, b) => a + b.wrBytes, 0);
        const key = hv.name + "/" + name;
        const p = prevCounters.get(key);
        let cpu = 0, rrx = 0, rtx = 0, rrd = 0, rwr = 0;
        if (p) {
          const dt = Math.max(1, (now - p.t) / 1000);
          cpu = Math.max(0, Math.min(100, ((s.cpuTimeNs - p.cpu) / (dt * 1e6) / Math.max(s.vcpus, 1)) * 100));
          rrx = Math.max(0, (rx - p.rx) / dt * 8 / 1000);
          rtx = Math.max(0, (tx - p.tx) / dt * 8 / 1000);
          rrd = Math.max(0, (rd - p.rd) / dt / 1024);
          rwr = Math.max(0, (wr - p.wr) / dt / 1024);
        }
        prevCounters.set(key, { t: now, cpu: s.cpuTimeNs, rx, tx, rd, wr });
        // Explicit columns: a drifted schema must never shift values silently.
        try {
          db.run("INSERT INTO samples (t,vm,cpu,mem,rx,tx,rd,wr,vcpus,hv) VALUES (?,?,?,?,?,?,?,?,?,?)", [now, name, cpu, Math.round(s.memCurrentKib / 1024), rrx, rtx, rrd, rwr, s.vcpus, hv.name]);
        } catch (e: any) {
          if (!insertWarned) {
            insertWarned = true;
            console.error("[stats] INSERT impossible: " + (e?.message ?? e));
          }
        }
      } catch {
        /* a VM may disappear in the meantime */
      }
    }
    db.run("DELETE FROM samples WHERE t < ?", [now - STATS_RETENTION_DAYS * 86400 * 1000]);
  } catch (e: any) {
    console.error("[stats] save failed: " + (e?.message ?? e));
  }
}

if (STATS_DB && STATS_INTERVAL_MS > 0) {
  setInterval(() => {
    for (const hv of HVS) void recordMetrics(hv).catch((e: any) => console.error("[stats] " + hv.name + ": " + (e?.message ?? e)));
  }, STATS_INTERVAL_MS);
  console.error(`[stats] sqlite persistence ${STATS_DB} (every ${STATS_INTERVAL_MS / 1000}s, retention ${STATS_RETENTION_DAYS}d)`);
}

// ---------- scheduling (simple HH:MM + days format, no cron) ----------
// Nested format {hv: {vm: [...]}}; old flat files {vm: [...]}
// are migrated under the default hv (never overwritten without a prior read).
type SchedFile = Record<string, Record<string, ScheduleEntry[]>>;
function readSchedules(): SchedFile {
  try {
    if (!existsSync(SCHEDULE_FILE)) return {};
    const j = JSON.parse(readFileSync(SCHEDULE_FILE, "utf8")) as unknown;
    if (!j || typeof j !== "object") return {};
    const o = j as Record<string, unknown>;
    const first = Object.values(o)[0];
    if (Array.isArray(first)) return { [defaultHv().name]: o as Record<string, ScheduleEntry[]> };
    return o as SchedFile;
  } catch {
    return {};
  }
}

function writeSchedules(all: SchedFile): void {
  mkdirSync(dirname(SCHEDULE_FILE), { recursive: true });
  writeFileSync(SCHEDULE_FILE, JSON.stringify(all, null, 2));
}

const schedDone = new Map<string, string>();
setInterval(() => {
  try {
    const all = readSchedules();
    const now = new Date();
    const stamp = now.toISOString().slice(0, 16);
    for (const [hvName, byVm] of Object.entries(all)) {
      const hv = hvByName(hvName) ?? defaultHv();
      if (!byVm || typeof byVm !== "object") continue;
      for (const [vm, list] of Object.entries(byVm)) {
      const dvm = vmDisp(vm);
      for (const e of scheduleDue(Array.isArray(list) ? list : [], now)) {
        const key = hv.name + "/" + vm + "/" + e.id;
        if (schedDone.get(key) === stamp) continue;
        schedDone.set(key, stamp);
        void (async () => {
          if (e.action === "snapshot") {
            await runAutoSnapshot(vm, e.keep ?? 7, hv);
            return;
          }
          if (e.action === "backup") {
            // qcow2 backup = VM must be powered off; if it is running, runBackup
            // records it as an explicit failure (snapshots are the live path).
            const id = newJob(`scheduled backup ${hv.name}/${dvm}`);
            audit("schedule", hv.name + "/" + dvm, `scheduled backup started (job ${id})`);
            await runBackup(vm, id, hv);
            return;
          }
          const r = await run(virshCmd([e.action, vm], hv));
          audit("schedule", hv.name + "/" + dvm, `${e.action} (${e.at}) -> ${r.code === 0 ? "ok" : r.err}`);
          notify("vm.scheduled", { hv: hv.name, vm: dvm, action: e.action, ok: r.code === 0 });
        })();
      }
      }
    }
    // Expiration (dates, not times): expired pendings cancelled, expired
    // VMs powered off (once a day, best-effort).
    void (async () => {
    try {
      if (udb()) {
        const today = todayStr();
        for (const pd of listPending()) {
          if (!isExpired(pd.expiresAt, today)) continue;
          const key = "exp-pending/" + pd.id;
          if (schedDone.get(key) === today) continue;
          schedDone.set(key, today);
          deletePending(pd.id);
          audit("expiry", pd.display, "pending cancelled (date exceeded)");
          notify("vm.expired", { vm: pd.display, pending: true });
        }
        for (const m of listVmMeta()) {
          if (!isExpired(m.expiresAt, today)) continue;
          const key = "exp-vm/" + m.vm;
          if (schedDone.get(key) === today) continue;
          const st = await run(virshCmd(["dominfo", m.vm]));
          if (st.code !== 0) continue;
          if (!/State:\s*running/i.test(st.out)) {
            schedDone.set(key, today);
            continue;
          }
          const r = await run(virshCmd(["shutdown", m.vm]));
          if (r.code === 0) schedDone.set(key, today);
          audit("expiry", vmDisp(m.vm), r.code === 0 ? "powered off (date exceeded)" : "shutdown failed: " + (r.err || ""));
          notify("vm.expired", { vm: vmDisp(m.vm), ok: r.code === 0 });
        }
      }
    } catch (e: any) {
      console.error("[expiry] " + (e?.message ?? e));
    }
    })();
  } catch (e: any) {
    console.error("[sched] " + (e?.message ?? e));
  }
}, 30_000);

// ---------- helpers virsh ----------
async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: out.trim(), err: err.trim() };
  } catch (e: any) {
    return { code: 127, out: "", err: e?.message ?? String(e) };
  }
}

function bad(msg: string, status = 400) {
  return Response.json({ ok: false, error: msg }, { status });
}

// All virsh calls go through the URI (local or qemu+ssh://...) of the current
// hypervisor (request) or an explicit one. The effective URI adds key + known_hosts,
// otherwise virsh's internal ssh would use neither.
function sshDir(): string {
  return dirname(SSH_KEY_FILE || "/var/lib/vm-manager/ssh/id_hv");
}
/** Node SSH private key: legacy `id_hv` for legacy, `hv-<id>` otherwise. */
function hvKeyFile(hv: HV): string {
  if (!hv.remote) return "";
  if (hv.id === "legacy" || !SSH_KEY_FILE) return SSH_KEY_FILE;
  return sshDir() + "/hv-" + hv.id;
}
function effectiveUri(hv: HV = curHV()): string {
  if (!hv.remote) return "";
  const params: string[] = [];
  const kf = hvKeyFile(hv);
  if (kf) params.push(`keyfile=${kf}`);
  if (SSH_KNOWN_HOSTS_FILE) params.push(`known_hosts=${SSH_KNOWN_HOSTS_FILE}`);
  if (LIBVIRT_KNOWN_HOSTS_VERIFY === "ignore") params.push("known_hosts_verify=ignore");
  if (!params.length) return hv.uri;
  return hv.uri + (hv.uri.includes("?") ? "&" : "?") + params.join("&");
}

function virshCmd(args: string[], hv: HV = curHV()): string[] {
  return hv.remote ? ["virsh", "-c", effectiveUri(hv), ...args] : ["virsh", ...args];
}

function remoteHost(hv: HV = curHV()): string | null {
  if (!hv.remote) return null;
  const m = hv.uri.match(/@([^/:]+)/) ?? hv.uri.match(/:\/\/([^/:]+)/);
  return m ? m[1] : hv.uri;
}

// Concurrency limiter: bursts of parallel virsh get dropped by the
// hypervisor MaxStartups/fail2ban ("Connection reset by peer"). Used
// by listVMs (3xN processes without it).
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  });
  await Promise.all(workers);
  return out;
}

function sshBase(hv: HV = curHV()): string[] {
  const a = ["ssh", "-o", "BatchMode=yes", "-o", `StrictHostKeyChecking=${SSH_STRICT}`, "-o", "ConnectTimeout=10"];
  const kf = hvKeyFile(hv);
  if (kf) a.push("-i", kf);
  if (SSH_KNOWN_HOSTS_FILE) a.push("-o", `UserKnownHostsFile=${SSH_KNOWN_HOSTS_FILE}`);
  return a;
}

// Command run ON the remote hypervisor (ISO listing, debug...).
// Disk/VM operations go through libvirt (vol-create-as, virt-install --connect).
// Each argument is quoted for the remote shell (names with spaces OK).
const sq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
async function sshRun(remoteCmd: string[], hv: HV = curHV()) {
  if (!hv.ssh) throw new Error("REMOTE_SSH not configured (required in remote mode)");
  return run([...sshBase(hv), hv.ssh, "--", ...remoteCmd.map(sq)]);
}
// Shell string run as is (redirections...). Only use with paths already quoted via sq().
async function sshRaw(shell: string, hv: HV = curHV()) {
  if (!hv.ssh) throw new Error("REMOTE_SSH not configured (required in remote mode)");
  return run([...sshBase(hv), hv.ssh, shell]);
}

/** SSH host of the node (from `user@host`, otherwise from the libvirt URI). */
export function hvHostOf(hv: { ssh: string; uri: string }): string {  const s = (hv.ssh.split("@").pop() ?? "").trim();
  if (s) return s;
  const m = hv.uri.match(/@([^/:]+)/) ?? hv.uri.match(/:\/\/([^/:]+)/);
  return m ? m[1] : "";
}

/** Node active? (1 by default: env without database, unknown node). */
function hvActive(h: HV): number {
  try {
    if (!udb()) return 1;
    const r = getHypervisor(h.id);
    return r ? r.active : 1;
  } catch {
    return 1;
  }
}

/** Non-destructive probe: fingerprint (keyscan) + virsh + ssh. Nothing is written. */
async function probeHv(uri: string, ssh: string, keyFile: string): Promise<{ fingerprint: string | null; virshOk: boolean; sshOk: boolean; trusted: boolean; error: string }> {
  let fingerprint: string | null = null;
  const host = hvHostOf({ ssh, uri });
  if (host) {
    const ks = await run(["ssh-keyscan", "-t", "ed25519", host]);
    const lines = (ks.out || "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (ks.code === 0 && lines.length) {
      const tmp = tmpdir() + "/hvfp-" + randomBytes(6).toString("hex");
      try {
        writeFileSync(tmp, lines.join("\n") + "\n");
        const lf = await run(["ssh-keygen", "-lf", tmp]);
        const m = (lf.out || "").match(/SHA256:\S+/);
        if (m) fingerprint = m[0];
      } catch {} finally {
        try { unlinkSync(tmp); } catch {}
      }
    }
  }
  let trusted = !uri; // local: nothing to verify
  if (SSH_KNOWN_HOSTS_FILE && host && existsSync(SSH_KNOWN_HOSTS_FILE)) {
    const f = await run(["ssh-keygen", "-F", host, "-f", SSH_KNOWN_HOSTS_FILE]);
    trusted = f.code === 0 && !!f.out.trim();
  }
  let virshOk = false;
  let error = "";
  if (!uri) {
    const v = await run(["virsh", "list", "--name"]);
    virshOk = v.code === 0;
    if (!virshOk) error = "no local libvirt (normal without daemon): enter a qemu+ssh://user@host/system URI";
  } else {
    const params: string[] = [];
    if (keyFile && existsSync(keyFile)) params.push(`keyfile=${keyFile}`);
    if (SSH_KNOWN_HOSTS_FILE) params.push(`known_hosts=${SSH_KNOWN_HOSTS_FILE}`);
    // Connectivity probe: the fingerprint is verified separately (explicit trust).
    params.push("known_hosts_verify=ignore");
    const v = await run(["virsh", "-c", uri + (uri.includes("?") ? "&" : "?") + params.join("&"), "list", "--name"]);
    virshOk = v.code === 0;
    if (!virshOk) error = v.err || "virsh unreachable";
  }
  let sshOk = true;
  if (ssh) {
    const s = await run([
      "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
      "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
      ...((keyFile && existsSync(keyFile)) ? ["-i", keyFile] : []),
      ssh, "--", "echo", "ok",
    ]);
    sshOk = s.code === 0 && s.out.trim() === "ok";
    if (!sshOk && !error) error = s.err || "ssh unreachable";
  }
  return { fingerprint, virshOk, sshOk, trusted, error };
}

function validateHvInput(b: any): { name: string; uri: string; ssh: string; pool: string } | string {
  const name = String(b?.name ?? "").trim();
  if (!name || !/^[a-zA-Z0-9._-]+$/.test(name) || name.length > 32) return "invalid node name (a-z, 0-9, _ - ., max 32)";
  const uri = String(b?.uri ?? "").trim();
  if (uri && !/^qemu(\+ssh|\+tcp)?(;.*)?:\/\//.test(uri) && !uri.startsWith("qemu:///")) {
    if (!uri.startsWith("qemu")) return "invalid libvirt URI (qemu:///… or qemu+ssh://…)";
  }
  const ssh = String(b?.ssh ?? "").trim();
  if (ssh && !/^[^@\s]+@[^@\s]+$/.test(ssh)) return "invalid ssh (user@host expected)";
  if (/\+ssh/.test(uri) && !ssh) return "ssh required with a qemu+ssh:// URI";
  const pool = String(b?.pool ?? "").trim() || "default";
  if (!/^[a-zA-Z0-9._-]+$/.test(pool)) return "invalid pool (a-z, 0-9, _ - .)";
  return { name, uri, ssh, pool };
}

/** Loads nodes from the database. Empty/missing -> env/Nix config (fallback). */
export function loadHVsFromDb(): HV[] {
  try {
    if (!udb()) return [];
    // Active only: an inactive node (or an emptied row) must
    // never become the live HVS (incident 2026-10-10: legacy emptied -> all
    // virsh went local, panel totally broken).
    const rows = listHypervisors().filter((r) => r.active);
    if (!rows.length) return [];
    return rows.map((r) => ({
      id: r.id, name: r.name, uri: r.uri, ssh: r.ssh,
      pool: r.pool || "default", remote: r.uri !== "",
    }));
  } catch {
    return [];
  }
}

/** One-time import of the Nix/env config into the database (zero regression),
  * plus self-repair of the emptied legacy row (Nix is authoritative for
  * the default node; a deliberate deactivation keeps its URI and
  * is never touched here). */
export function importNixHVs(): void {
  try {
    if (!udb()) return;
    const cur = parseHVs();
    if (getMeta("hv_imported") !== "1") {
      for (const h of cur) {
        if (getHypervisorByName(h.name)) continue;
        try {
          needDbForImport(h);
        } catch {}
      }
      setMeta("hv_imported", "1");
    }
    const leg = cur.find((h) => h.id === "legacy");
    if (leg && (leg.uri || leg.ssh)) {
      const ex = getHypervisor("legacy");
      if (ex && (!ex.uri || !ex.ssh) && (ex.uri !== leg.uri || ex.ssh !== leg.ssh)) {
        try {
          updateHypervisor("legacy", { uri: leg.uri, ssh: leg.ssh, pool: leg.pool || ex.pool });
          console.error(`[hv] legacy row repaired from Nix (${leg.ssh || leg.uri})`);
        } catch {}
        // Reactivation if the host is already trusted (activation known_hosts).
        const host = hvHostOf(leg);
        if (host && SSH_KNOWN_HOSTS_FILE) {
          void (async () => {
            try {
              const f = await run(["ssh-keygen", "-F", host, "-f", SSH_KNOWN_HOSTS_FILE]);
              if (f.code === 0 && f.out.trim()) {
                setHypervisorActive("legacy", true);
                reloadHVs();
                console.error("[hv] legacy reactivated (host already trusted)");
              }
            } catch {}
          })();
        }
      }
    }
  } catch {}
}

function needDbForImport(h: HV): void {
  const db = udb();
  if (!db) return;
  const id = h.id === "legacy" ? "legacy" : newId();
  db.query("INSERT INTO hypervisors(id, name, uri, ssh, pool, active, created_at) VALUES(?,?,?,?,?,?,?)").run(
    id, h.name, h.uri, h.ssh, h.pool, 1, Date.now()
  );
}

/** Reloads HVS from the database (called at boot and by /api/hypervisors/reload). */
export function reloadHVs(): HV[] {
  const fromDb = loadHVsFromDb();
  if (fromDb.length) {
    HVS = fromDb;
    if (HVS.length > 1) console.error(`[hv] ${HVS.length} hypervisors (base): ${HVS.map((h) => h.name).join(", ")}`);
  } else {
    // Nix fallback: deactivating the only node never cuts the panel
    // (intended; to cut it, stop the service).
    try {
      if (udb() && listHypervisors().length) {
        console.error("[hv] no active node in database; falling back to Nix config");
      }
    } catch {}
  }
  writeHvSshConfig();
  return HVS;
}

/** Multiplexing SSH config of remote nodes (included via static Include, see Nix module). */
export function writeHvSshConfig(): void {
  try {
    const dir = sshDir() + "/config.d";
    mkdirSync(dir, { recursive: true });
    const lines = ["# generated by vm-manager (reload HV), do not edit"];
    for (const h of HVS) {
      if (!h.remote || !h.ssh) continue;
      const host = hvHostOf(h);
      if (!host) continue;
      lines.push(`Host ${host}`);
      lines.push(`  ControlMaster auto`);
      lines.push(`  ControlPath ${sshDir()}/cm-%r@%h-%p`);
      lines.push(`  ControlPersist 300`);
      lines.push(`  ConnectTimeout 10`);
      lines.push(`  BatchMode yes`);
      const kf = hvKeyFile(h);
      if (kf) lines.push(`  IdentityFile ${kf}`);
      if (SSH_KNOWN_HOSTS_FILE) lines.push(`  UserKnownHostsFile ${SSH_KNOWN_HOSTS_FILE}`);
      lines.push(`  StrictHostKeyChecking ${SSH_STRICT}`);
    }
    writeFileSync(dir + "/hv.conf", lines.join("\n") + "\n");
  } catch (e: any) {
    console.error("[hv] SSH config write failed: " + (e?.message ?? e));
  }
}

/** Purges ControlMaster sockets (stale connections after reload/removal). */
export function purgeHvControlMasters(): void {
  try {
    for (const f of readdirSync(sshDir())) {
      if (f.startsWith("cm-")) {
        try { unlinkSync(sshDir() + "/" + f); } catch {}
      }
    }
  } catch {}
}

// Hypervisor network counters (local: direct /proc, remote: SSH).
async function readNet(hv: HV = curHV()): Promise<Array<{ name: string; rx: number; tx: number }>> {
  if (hv.remote) {
    const r = await sshRun(["cat", "/proc/net/dev"], hv);
    return r.code === 0 ? parseProcNetDev(r.out) : [];
  }
  try {
    return parseProcNetDev(readFileSync("/proc/net/dev", "utf8"));
  } catch {
    return [];
  }
}

async function readUptime(hv: HV = curHV()): Promise<{ sec: number; kernel: string }> {
  if (hv.remote) {
    const [u, k] = await Promise.all([sshRun(["cat", "/proc/uptime"], hv), sshRun(["uname", "-r"], hv)]);
    return { sec: Math.floor(Number(u.out.split(/\s+/)[0]) || 0), kernel: (k.out.split("\n")[0] || "").trim() };
  }
  let sec = 0;
  try {
    sec = Math.floor(Number(readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]));
  } catch {}
  const kr = await run(["uname", "-r"]);
  return { sec, kernel: kr.code === 0 ? kr.out.split("\n")[0].trim() : "" };
}

// ---------- qcow2 backups (VM must be powered off) ----------
async function ensureBackupDir(hv: HV = curHV()): Promise<void> {
  if (hv.remote) {
    await sshRun(["mkdir", "-p", BACKUP_DIR], hv);
  } else {
    mkdirSync(BACKUP_DIR, { recursive: true });
  }
}

async function volPath(pool: string, vol: string, _hv: HV = curHV()): Promise<string> {
  const r = await run(virshCmd(["vol-path", "--pool", pool, vol]));
  if (r.code !== 0) throw new Error(r.err || "volume not found");
  return r.out.split("\n")[0].trim();
}

/** Folder path of a pool (dir/fs) via `pool-dumpxml`. Null if not found. */
async function poolDirPath(pool: string, hv: HV = curHV()): Promise<string | null> {
  const r = await run(virshCmd(["pool-dumpxml", pool], hv));
  if (r.code !== 0) return null;
  return parseHvPoolPath(r.out);
}

/** Tells libvirt about a file dropped outside its control in a dir/fs pool
 * (downloaded base image, manual copy): without a rescan, `vol-info` stays
 * blind and the wizard blocks on "base image missing". Best-effort. */
async function refreshPool(poolName: string, hv: HV = curHV()): Promise<boolean> {
  const r = await run(virshCmd(["pool-refresh", "--pool", poolName], hv));
  if (r.code !== 0) audit("cloud-fetch", poolName, "pool-refresh: " + (r.err || ("exit " + r.code)));
  return r.code === 0;
}

/** True if the volume has a backing store (cloud-init overlay). */
async function volHasBacking(pool: string, vol: string, hv: HV = curHV()): Promise<boolean> {
  const r = await run(virshCmd(["vol-dumpxml", "--pool", pool, vol], hv));
  if (r.code !== 0) return false;
  return /<backingStore>\s*<path>[^<]+<\/path>/.test(r.out);
}

/** Writes a small file on the remote hypervisor (proven pattern from the ISO upload). */
async function putFileRemote(hv: HV, remotePath: string, data: Uint8Array): Promise<{ ok: boolean; error?: string }> {
  const partP = remotePath + ".part";
  const mk = await sshRun(["mkdir", "-p", dirname(remotePath)], hv);
  if (mk.code !== 0) return { ok: false, error: "remote directory creation: " + (mk.err || ("exit " + mk.code)) };
  const proc = Bun.spawn([...sshBase(hv), hv.ssh, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  const stdin = (proc as any).stdin;
  if (!stdin) return { ok: false, error: "ssh stdin unavailable" };
  try {
    await stdin.write(data);
    stdin.end();
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
  const [err, code] = await Promise.all([(new Response((proc as any).stderr).text()), (proc as any).exited]);
  if (code !== 0) {
    await sshRun(["rm", "-f", partP], hv);
    return { ok: false, error: "remote write: " + (err || ("exit " + code)) };
  }
  const mv = await sshRun(["mv", partP, remotePath], hv);
  if (mv.code !== 0) {
    await sshRun(["rm", "-f", partP], hv);
    return { ok: false, error: "remote finalization: " + mv.err };
  }
  return { ok: true };
}

/** Builds the NoCloud seed (user-data/meta-data) and drops it on the hypervisor side.
  * The seed STAYS attached to the VM (persistent cdrom, ~360 KB): deleting it
  * would break boot (QEMU requires the backing file). Returns its hv path. */
async function buildAndUploadSeed(hv: HV, vmId: string, userData: string, metaData: string): Promise<{ ok: boolean; seedPath?: string; error?: string }> {
  const work = tmpdir() + "/vm-seed-" + randomBytes(6).toString("hex");
  try {
    mkdirSync(work, { recursive: true });
    writeFileSync(work + "/user-data", userData);
    writeFileSync(work + "/meta-data", metaData);
    const localIso = work + "/seed.iso";
    const mk = await makeSeedIso(work, localIso);
    if (!mk.ok) return { ok: false, error: mk.error };
    if (hv.remote) {
      if (!hv.ssh) return { ok: false, error: "REMOTE_SSH not configured (required in remote mode)" };
      const wd = await remoteWritableIsoDir(hv);
      if (!wd.ok || !wd.dir) return { ok: false, error: wd.error ?? "no writable ISO folder" };
      const seedPath = wd.dir + "/" + vmId + "-seed.iso";
      const data = readFileSync(localIso);
      const put = await putFileRemote(hv, seedPath, data);
      if (!put.ok) return { ok: false, error: put.error };
      await sshRun(["chmod", "600", seedPath], hv);
      return { ok: true, seedPath };
    }
    const seedPath = ISO_DIR + "/" + vmId + "-seed.iso";
    mkdirSync(ISO_DIR, { recursive: true });
    const data = readFileSync(localIso);
    writeFileSync(seedPath, data);
    return { ok: true, seedPath };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  } finally {
    try {
      await run(["rm", "-rf", work]);
    } catch {}
  }
}

async function makeSeedIso(workDir: string, outIso: string): Promise<{ ok: boolean; error?: string }> {
  let lastErr = "no ISO tool available (mkisofs/genisoimage/xorrisofs)";
  for (const maker of [["mkisofs"], ["genisoimage"], ["xorrisofs", "-as", "mkisofs"]]) {
    const r = await run([...maker, "-o", outIso, "-volid", "cidata", "-joliet", "-rock", "-graft-points", "user-data=" + workDir + "/user-data", "meta-data=" + workDir + "/meta-data"]);
    if (r.code === 0 && existsSync(outIso)) return { ok: true };
    lastErr = r.err || ("exit " + r.code);
  }
  return { ok: false, error: lastErr };
}

/** Small text GET (checksums), 60 s timeout. Null on failure. */
async function fetchText(url: string): Promise<string | null> {
  const r = await run(["curl", "-sSLf", "--max-time", "60", url]);
  return r.code === 0 ? r.out : null;
}

/** SHA of a local or remote file (`sha256sum`/`sha512sum`). Null on failure. */
async function hashFile(path: string, algo: "sha256" | "sha512", hv: HV, remote: boolean): Promise<string | null> {
  const r = remote ? await sshRun([algo + "sum", path], hv) : await run([algo + "sum", path]);
  if (r.code !== 0) return null;
  const m = r.out.split(/\s+/)[0].trim().toLowerCase();
  return /^[0-9a-f]{64,128}$/.test(m) ? m : null;
}

async function vmState(name: string, _hv: HV = curHV()): Promise<string> {
  const r = await run(virshCmd(["dominfo", name]));
  if (r.code !== 0) throw new Error(r.err || "unknown VM");
  return (parseDominfo(r.out)["State"] ?? "").toLowerCase();
}

async function listBackups(name: string, hv: HV = curHV()): Promise<{ ok: boolean; rows?: Array<{ name: string; size: number }>; error?: string }> {
  await ensureBackupDir(hv);
  const r = hv.remote ? await sshRun(["ls", "-l", "--block-size=1", BACKUP_DIR], hv) : await run(["ls", "-l", "--block-size=1", BACKUP_DIR]);
  if (r.code !== 0) return { ok: true, rows: [] };
  const rows: Array<{ name: string; size: number }> = [];
  for (const line of r.out.split("\n")) {
    const m = line.match(/^([bcdlsp-])[rwxst-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+[\d:]+\s+(.+)$/);
    if (!m || m[1] !== "-" || !m[3].endsWith(".qcow2") || !m[3].startsWith(name + "-")) continue;
    rows.push({ name: m[3], size: Number(m[2]) });
  }
  rows.sort().reverse();
  return { ok: true, rows };
}

function tsTag(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function runBackup(name: string, id: string, hv: HV = curHV()): Promise<void> {
  const j = jobs.get(id);
  const fail = (error: string) => {
    if (j) { j.done = true; j.error = error; }
    audit("backup", T + dname, "failed: " + error);
    notify("vm.backup", { hv: hv.name, vm: dname, ok: false, error });
  };
  const T = HVS.length > 1 ? hv.name + "/" : "";
  const dname = vmDisp(name);
  try {
    if ((await vmState(name, hv)).includes("running")) return fail("power off the VM first (disk being written)");
    const srcPool = vmPool(name);
    const src = await volPath(srcPool, `${name}.qcow2`, hv).catch(() => null);
    if (!src) return fail(`volume ${srcPool}/${name}.qcow2 not found (VM not created by this panel?)`);
    await ensureBackupDir(hv);
    const file = `${name}-${tsTag()}.qcow2`;
    const dst = BACKUP_DIR + "/" + file;
    const args = ["qemu-img", "convert", "-O", "qcow2", src, dst];
    const r = hv.remote ? await sshRaw(args.map(sq).join(" "), hv) : await run(args);
    if (r.code !== 0) return fail("qemu-img: " + (r.err || ("exit " + r.code)));
    const list = await listBackups(name, hv);
    const rows = (list.rows ?? []).sort().reverse();
    for (const old of rows.slice(Math.max(1, BACKUP_KEEP))) {
      if (hv.remote) await sshRun(["rm", "-f", BACKUP_DIR + "/" + old.name], hv);
      else await run(["rm", "-f", BACKUP_DIR + "/" + old.name]);
    }
    if (j) { j.done = true; j.ok = true; j.result = { file, dir: BACKUP_DIR }; }
    audit("backup", T + dname, file + " ok");
    notify("vm.backup", { hv: hv.name, vm: dname, ok: true, file });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

async function runRestore(name: string, file: string, id: string, hv: HV = curHV()): Promise<void> {
  const j = jobs.get(id);
  const fail = (error: string) => {
    if (j) { j.done = true; j.error = error; }
    audit("restore", T + dname, file + " failed: " + error);
    notify("vm.restored", { hv: hv.name, vm: dname, file, ok: false, error });
  };
  const T = HVS.length > 1 ? hv.name + "/" : "";
  const dname = vmDisp(name);
  try {
    if ((await vmState(name, hv)).includes("running")) return fail("power off the VM first");
    const dst = await volPath(vmPool(name), `${name}.qcow2`, hv).catch(() => null);
    if (!dst) return fail("target volume not found");
    const src = BACKUP_DIR + "/" + file;
    const args = ["qemu-img", "convert", "-O", "qcow2", src, dst];
    const r = hv.remote ? await sshRaw(args.map(sq).join(" "), hv) : await run(args);
    if (r.code !== 0) return fail("qemu-img: " + (r.err || ("exit " + r.code)));
    if (j) { j.done = true; j.ok = true; j.result = { file }; }
    audit("restore", T + dname, file + " ok");
    notify("vm.restored", { hv: hv.name, vm: dname, file, ok: true });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

// ---------- automatic snapshots (scheduled) ----------
// Named auto-YYYYMMDD-HHMM (sortable), disk only + atomic: safe when hot.
// Retention: we NEVER touch anything but auto-* (manual ones are sacred).
async function runAutoSnapshot(name: string, keep: number, hv: HV = curHV()): Promise<void> {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const snap = `auto-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  const T = HVS.length > 1 ? hv.name + "/" : "";
  const dname = vmDisp(name);
  const ex = await run(virshCmd(["dominfo", name]));
  if (ex.code !== 0) {
    audit("snapshot", T + dname, "scheduled skipped: unknown VM");
    return;
  }
  const r = await run(virshCmd(["snapshot-create-as", name, snap, "--disk-only", "--atomic", "--description", "auto (scheduled)"]));
  if (r.code !== 0) {
    audit("snapshot", T + dname, `scheduled ${snap} failed: ${r.err}`);
    notify("vm.snapshot", { hv: hv.name, vm: dname, snapshot: snap, ok: false, error: r.err });
    return;
  }
  audit("snapshot", T + dname, `scheduled ${snap} ok`);
  notify("vm.snapshot", { hv: hv.name, vm: dname, snapshot: snap, ok: true, scheduled: true });
  // Retention: keeps the `keep` most recent, deletes the older auto-*.
  try {
    const ls = await run(virshCmd(["snapshot-list", name]));
    if (ls.code !== 0) return;
    const auto = parseSnapshotList(ls.out)
      .map((s) => s.name)
      .filter((n) => n.startsWith("auto-"))
      .sort()
      .reverse();
    for (const old of auto.slice(Math.max(1, keep))) {
      const del = await run(virshCmd(["snapshot-delete", name, old]));
      audit("snapshot-delete", T + dname, `${old} (rotation auto) -> ${del.code === 0 ? "ok" : del.err}`);
    }
  } catch (e: any) {
    audit("snapshot-delete", T + dname, "rotation auto impossible: " + (e?.message ?? e));
  }
}

// Resolves the storage pool before any volume creation: existence,
// active state (pool-start attempted if inactive), auto fallback to the first pool
// active when nothing is imposed and the default does not exist.
async function resolvePool(requested?: string): Promise<{ ok: boolean; pool?: string; auto?: boolean; error?: string }> {
  const want = (requested ?? "").trim() || curHV().pool;
  const lp = await run(virshCmd(["pool-list", "--all"]));
  if (lp.code !== 0) return { ok: false, error: lp.err || "pool-list failed" };
  const pools = parsePoolList(lp.out);
  const names = pools.map((p) => p.name);
  const isActive = (n: string): boolean => pools.some((p) => p.name === n && /^active/i.test(p.state || ""));
  if (names.includes(want)) {
    if (isActive(want)) return { ok: true, pool: want };
    const st = await run(virshCmd(["pool-start", want]));
    if (st.code !== 0) return { ok: false, error: `pool '${want}' inactive (pool-start: ${st.err || "failed"})` };
    return { ok: true, pool: want };
  }
  const actives = pools.filter((p) => /^active/i.test(p.state || "")).map((p) => p.name);
  if (!requested && actives.length) return { ok: true, pool: actives[0], auto: true };
  const avail = names.length ? names.join(", ") : "(none)";
  return { ok: false, error: `pool '${want}' not found on the hypervisor (pools: ${avail})` };
}

function parseDominfo(text: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i === -1) continue;
    m[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return m;
}

function parseMemToMiB(s: string): number {
  s = s.trim().toUpperCase().replace(/\s+/g, "");
  const m = s.match(/^([\d.]+)(KIB|MIB|GIB|K|M|G|KB|MB|GB)?$/);
  if (!m) throw new Error(`invalid memory size: ${s} (e.g. 4G, 4096M)`);
  const n = parseFloat(m[1]);
  const u = m[2] ?? "M";
  if (u.startsWith("K")) return Math.round(n / 1024);
  if (u.startsWith("M")) return Math.round(n);
  return Math.round(n * 1024);
}

function parseDiskToG(s: string): string {
  s = s.trim().toUpperCase().replace(/\s+/g, "");
  if (!/^[\d.]+[GMK]?$/.test(s)) throw new Error(`invalid disk size: ${s} (e.g. 140G)`);
  return s.endsWith("G") || s.endsWith("M") || s.endsWith("K") ? s : s + "G";
}

async function listVMs() {
  const v = await run(virshCmd(["list", "--all", "--name"]));
  if (v.code === 127) throw new Error("virsh binary not found (even in remote mode, the virsh client is required locally)");
  if (v.code !== 0) throw new Error(v.err || "virsh list failed");
  const names = v.out.split("\n").map((s) => s.trim()).filter(Boolean);
  return pool(names, 4, async (libName) => {
    const [info, blk, xml] = await Promise.all([
      run(virshCmd(["dominfo", libName])),
      run(virshCmd(["domblklist", libName, "--details"])),
      run(virshCmd(["dumpxml", libName])),
    ]);
    const d = parseDominfo(info.out);
    // name = display (base, fallback = uuid), uuid = stable libvirt name.
    const name = vmDisp(libName);
    return {
      name,
      uuid: libName,
      state: d["State"] ?? "unknown",
      autostart: (d["Autostart"] ?? "").toLowerCase().includes("en"),
      cpu: Number(d["CPU(s)"] ?? 0) || 0,
      maxMemKiB: Number(d["Max memory"]?.split(" ")[0] ?? 0) || 0,
      usedMemKiB: Number(d["Used memory"]?.split(" ")[0] ?? 0) || 0,
      disks: parseDomblklist(blk.out),
      id: d["Id"] ?? "-",
      os: detectOS(xml.out, name),
      graphics: parseGraphics(xml.out),
    };
  });
}

// ---------- console (ephemeral tokens, TTL; no more single use: noVNC reconnects) ----------
const consoleTokens = new Map<string, { host: string; port: number; expires: number }>();
const statTickets = new Map<string, { name: string; hv: string; expires: number }>();
const serialTickets = new Map<string, { name: string; hv: string; expires: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of consoleTokens) if (s.expires < now) consoleTokens.delete(t);
  for (const [t, s] of statTickets) if (s.expires < now) statTickets.delete(t);
  for (const [t, s] of serialTickets) if (s.expires < now) serialTickets.delete(t);
  for (const [t, s] of sessions) if (s.expires < now) sessions.delete(t);
}, 60_000);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".png": "image/png", ".ico": "image/x-icon", ".svg": "image/svg+xml",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
};

// No browser cache on the frontend (otherwise updates are invisible: old JS + old HTML).
const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

// Static file under public/<dir> (shared anti-traversal guard).
async function servePublicFile(rel: string, dir: string) {
  if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
    return bad("invalid path", 400);
  }
  const ext = rel.slice(rel.lastIndexOf("."));
  const f = Bun.file(import.meta.dir + "/public/" + dir + "/" + rel);
  if (!(await f.exists())) return bad("not found", 404);
  return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", ...NO_STORE } });
}

// TypeScript → browser JS transpiler (no typecheck here: `bun run typecheck`).
const tsTranspiler = new Bun.Transpiler({ loader: "ts" });
const tsCache = new Map<string, string>();

async function handleApi(req: Request, url: URL, p: string): Promise<Response> {
      // Accounts: login/invitation/reset without prior auth (IP anti-bruteforce kept).
      if (
        req.method === "POST" &&
        (p === "/api/auth/user-login" || p === "/api/auth/set-password" || p === "/api/auth/reset-request" ||
          p === "/api/onboarding/admin" || p === "/api/onboarding/hypervisor" || p === "/api/onboarding/finish")
      ) {
        const st = fails.get(clientIp(req));
        if (st && st.banUntil > Date.now()) return bad("too many attempts, try again later", 429);
        try {
          if (p.startsWith("/api/onboarding/")) return (await onboardingRoute(p, req)) ?? bad("not found", 404);
          return (await publicAccountRoute(p, req)) ?? bad("not found", 404);
        } catch (e: any) {
          return bad(e?.message ?? "error", 500);
        }
      }
      // Onboarding: public state (the router redirects to #/onboarding if required).
      if (p === "/api/onboarding" && req.method === "GET") {
        // Step 2 prefill from the effective config (never secrets:
        // uri/ssh/pool only, the key stays server-side).
        const d0 = parseHVs()[0];
        return Response.json({
          ok: true,
          needed: onboardingNeeded(),
          defaults: d0 ? { name: d0.name, uri: d0.uri, ssh: d0.ssh, pool: d0.pool } : null,
        });
      }
      // Public avatar read: an <img> cannot send the Bearer,
      // so display requires an unauthenticated URL (16-char hex id, not enumerable,
      // non-sensitive content, forced Content-Type + nosniff, nginx rate-limit).
      {
        const pub = p.match(/^\/api\/avatar\/([0-9a-f]+)$/);
        if (pub && req.method === "GET") {
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(pub[1]);
          const f = u ? avatarFileOf(u) : null;
          if (!f || !existsSync(f)) return bad("no avatar", 404);
          const ct = f.endsWith(".png") ? "image/png" : f.endsWith(".webp") ? "image/webp" : "image/jpeg";
          return new Response(Bun.file(f), {
            headers: { "Content-Type": ct, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" },
          });
        }
      }
      if (!isAuthorized(req)) {
        const st = fails.get(clientIp(req));
        if (st && st.banUntil > Date.now()) return bad("too many attempts, try again later", 429);
        return bad("unauthorized", 401);
      }
      const role = roleOf(bearerOf(req));
      if (!role) return bad("unauthorized", 401);
      // Reader = GET only (the backend enforces, the frontend hides too).
      // "user" sessions: their POSTs land here, each route then applies
      // VM ownership + scope (P3 choke-point + per-route guards).
      const me = sessionOf(bearerOf(req));
      const isUserSession = role === "user" && !!me?.userId;
      if (role !== "admin" && req.method !== "GET" && !isUserSession) {
        return bad("read-only role", 403);
      }
      // P3: "user" accounts cannot touch creation, ISOs,
      // networks, or host stats. The per-VM scope is filtered further down.
      if (role === "user") {
        if (p === "/api/vms" && req.method === "POST") return bad("admin required", 403);
        if (p === "/api/vms/define") return bad("admin required", 403);
        if (p === "/api/pools") return bad("admin required", 403);
        if (p === "/api/isos" || p.startsWith("/api/isos/")) return bad("admin required", 403);
        if (p === "/api/networks" || p.startsWith("/api/networks/")) return bad("admin required", 403);
        if (p === "/api/host/stats") return bad("admin required", 403);
      }
      // TOTP required except for sessions (checked at login).
      const isSession = sessions.has(bearerOf(req) ?? "");
      if (TOTP_ON && !isSession) {
        const ok = await totpVerify(totpSecret, req.headers.get("x-totp") ?? "");
        if (!ok) {
          noteFail(clientIp(req));
          return bad("invalid TOTP code", 401);
        }
      }

      const hv = hvFromParam(url.searchParams.get("hv"), p);
      if (!hv) return bad("unknown hypervisor", 400);
      const T = HVS.length > 1 ? hv.name + "/" : "";
      return hvStore.run(hv, () => handleApiRoutes(req, url, p, role, me, isUserSession, hv, T));
}
async function handleApiRoutes(req: Request, url: URL, p: string, role: Role, me: any, isUserSession: boolean, hv: HV, T: string): Promise<Response> {
      try {
        if (p === "/api/auth/verify" && req.method === "GET") {
          let hasTotp = false;
          let prof: { first_name?: string; last_name?: string; avatar?: string } = {};
          if (me?.userId && udb()) {
            const u = getUserById(me.userId);
            hasTotp = !!u?.totp_secret;
            if (u) prof = { first_name: u.first_name ?? "", last_name: u.last_name ?? "", avatar: u.avatar ?? "" };
          }
          // Admin without account: the API key has no email; the UI forces
          // creation of an admin account (claim) before full access.
          const needAdminAccount = !me?.userId && needAdmin();
          return Response.json({ ok: true, role, user_id: me?.userId ?? null, email: me?.email ?? null, totp: hasTotp, needAdminAccount, ...prof });
        }

        if (p === "/api/hypervisors" && req.method === "GET") {
          // Full database truth (active AND inactive, otherwise a disabled node
          // becomes unmanageable). Env fallback if the table is empty/database is down.
          // Detailed URI/SSH: admin only.
          try {
            if (udb()) {
              const rows = listHypervisors();
              if (rows.length) {
                const pub = role === "admin";
                return Response.json({
                  ok: true,
                  hypervisors: rows.map((r) => ({
                    id: r.id, name: r.name, host: hvHostOf(r) || null,
                    remote: r.uri !== "", pool: r.pool, active: r.active,
                    ...(pub ? { uri: r.uri, ssh: r.ssh } : {}),
                  })),
                });
              }
            }
          } catch {}
          return Response.json({
            ok: true,
            hypervisors: HVS.map((h) => {
              let full: { uri?: string; ssh?: string } = {};
              if (role === "admin") {
                try {
                  const r = udb() ? getHypervisor(h.id) : null;
                  if (r) full = { uri: r.uri, ssh: r.ssh };
                } catch {}
              }
              return { id: h.id, name: h.name, host: remoteHost(h), remote: h.remote, pool: h.pool, active: hvActive(h), ...full };
            }),
          });
        }


        // P3: creation (inactive + generated key, activation via test+trust).
        if (p === "/api/hypervisors" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const b = (await req.json().catch(() => ({}))) as any;
          const v = validateHvInput(b);
          if (typeof v === "string") return bad(v, 400);
          if (getHypervisorByName(v.name)) return bad("node name already in use", 409);
          let row;
          try {
            row = createHypervisor(v.name, v.uri, v.ssh, v.pool);
          } catch {
            return bad("node name already in use", 409);
          }
          if (v.uri) {
            try {
              mkdirSync(sshDir(), { recursive: true });
              const kg = await run(["ssh-keygen", "-t", "ed25519", "-N", "", "-f", sshDir() + "/hv-" + row.id, "-C", "vm-manager-" + v.name]);
              if (kg.code !== 0) {
                deleteHypervisor(row.id);
                return bad("key generation failed: " + (kg.err || ""), 500);
              }
            } catch (e: any) {
              try { deleteHypervisor(row.id); } catch {}
              return bad("key generation failed: " + (e?.message ?? e), 500);
            }
          }
          reloadHVs();
          audit("hv-create", v.name, `${v.uri || "local"} (inactive, awaiting trust)`, req);
          return Response.json({ ok: true, hypervisor: row });
        }

        {
          const hm = p.match(/^\/api\/hypervisors\/([0-9a-f]+|legacy)(\/test|\/trust)?$/);
          if (hm && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE" || req.method === "POST")) {
            if (role !== "admin") return bad("admin required", 403);
            if (!udb()) return bad("accounts disabled", 503);
            const row = getHypervisor(hm[1]);
            if (!row) return bad("node not found", 404);
            const hv: HV = { id: row.id, name: row.name, uri: row.uri, ssh: row.ssh, pool: row.pool, remote: row.uri !== "" };
            if (hm[2] === "/test" && req.method === "POST") {
              const t = await probeHv(hv.uri, hv.ssh, hvKeyFile(hv));
              return Response.json({ ok: true, test: t });
            }
            if (hm[2] === "/trust" && req.method === "POST") {
              const b = (await req.json().catch(() => ({}))) as any;
              const want = String(b.fingerprint ?? "").trim();
              if (!hv.remote) {
                setHypervisorActive(row.id, true);
                reloadHVs();
                audit("hv-trust", row.name, "local (nothing to verify)", req);
                return Response.json({ ok: true });
              }
              if (!want || !want.startsWith("SHA256:")) return bad("SHA256:… fingerprint required (see test)", 400);
              const t = await probeHv(hv.uri, hv.ssh, hvKeyFile(hv));
              if (!t.fingerprint) return bad("keyscan failed: " + (t.error || "host unreachable"), 502);
              if (t.fingerprint !== want) return bad(`fingerprint mismatch (expected ${want}, got ${t.fingerprint}); refused`, 400);
              const host = hvHostOf(hv);
              try {
                mkdirSync(sshDir(), { recursive: true });
                const ks = await run(["ssh-keyscan", "-t", "ed25519", host]);
                const lines = (ks.out || "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
                if (ks.code !== 0 || !lines.length) return bad("keyscan impossible", 502);
                let known = "";
                try { known = SSH_KNOWN_HOSTS_FILE && existsSync(SSH_KNOWN_HOSTS_FILE) ? readFileSync(SSH_KNOWN_HOSTS_FILE, "utf8") : ""; } catch {}
                const add = lines.filter((l) => !known.includes(l.split(" ").slice(1).join(" ") || l));
                if (add.length && SSH_KNOWN_HOSTS_FILE) {
                  appendFileSync(SSH_KNOWN_HOSTS_FILE, add.join("\n") + "\n");
                }
              } catch (e: any) {
                return bad("writing known_hosts failed: " + (e?.message ?? e), 500);
              }
              setHypervisorActive(row.id, true);
              reloadHVs();
              purgeHvControlMasters();
              audit("hv-trust", row.name, want, req);
              notify("hv.trusted", { hv: row.name, fingerprint: want });
              return Response.json({ ok: true });
            }
            if (!hm[2] && req.method === "GET") return Response.json({ ok: true, hypervisor: row });
            if (!hm[2] && req.method === "PUT") {
              const b = (await req.json().catch(() => ({}))) as any;
              // State toggle only (UI toggle).
              if (b.active !== undefined && b.name === undefined && b.uri === undefined && b.ssh === undefined && b.pool === undefined) {
                setHypervisorActive(row.id, !!b.active);
                reloadHVs();
                purgeHvControlMasters();
                audit("hv-toggle", row.name, b.active ? "enabled" : "disabled", req);
                return Response.json({ ok: true, hypervisor: getHypervisor(row.id) });
              }
              const patch: { name?: string; uri?: string; ssh?: string; pool?: string } = {};
              if (b.name !== undefined) patch.name = String(b.name ?? "");
              if (b.uri !== undefined) patch.uri = String(b.uri ?? "");
              if (b.ssh !== undefined) patch.ssh = String(b.ssh ?? "");
              if (b.pool !== undefined) patch.pool = String(b.pool ?? "");
              const merged = { name: patch.name ?? row.name, uri: patch.uri ?? row.uri, ssh: patch.ssh ?? row.ssh, pool: patch.pool ?? row.pool };
              const verr = validateHvInput(merged);
              if (typeof verr === "string") return bad(verr, 400);
              if (merged.name !== row.name && getHypervisorByName(merged.name)) return bad("node name already in use", 409);
              try {
                updateHypervisor(row.id, patch);
              } catch (e: any) {
                return bad(e?.message ?? "update failed", 400);
              }
              reloadHVs();
              purgeHvControlMasters();
              const after = getHypervisor(row.id);
              audit("hv-update", row.name, JSON.stringify(patch), req);
              return Response.json({ ok: true, hypervisor: after });
            }
            if (!hm[2] && req.method === "DELETE") {
              // Refused if domains exist on it (no silent cascade).
              const l = await run(hv.remote ? ["virsh", "-c", effectiveUri(hv), "list", "--all", "--name"] : ["virsh", "list", "--all", "--name"]);
              const domains = l.code === 0 ? l.out.split("\n").map((s) => s.trim()).filter(Boolean) : [];
              if (domains.length) return bad(`${domains.length} domain(s) on this node (${domains.slice(0, 5).join(", ")}); empty it first`, 400);
              const kf = hvKeyFile(hv);
              if (kf && kf !== SSH_KEY_FILE) {
                try { unlinkSync(kf); } catch {}
                try { unlinkSync(kf + ".pub"); } catch {}
              }
              deleteHypervisor(row.id);
              reloadHVs();
              purgeHvControlMasters();
              audit("hv-delete", row.name, "node deleted", req);
              return Response.json({ ok: true });
            }
            return bad("not found", 404);
          }
        }

        if (p === "/api/hypervisors/reload" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          reloadHVs();
          purgeHvControlMasters();
          audit("hv-reload", "hypervisors", `${HVS.length} node(s)`, req);
          return Response.json({ ok: true, hypervisors: HVS.map((h) => ({ id: h.id, name: h.name, active: hvActive(h) })) });
        }

        if (p === "/api/auth/login" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          if (TOTP_ON) {
            const ok = await totpVerify(totpSecret, String(b.totp ?? ""));
            if (!ok) {
              noteFail(clientIp(req));
              audit("login", role, "invalid TOTP", req);
              return bad("invalid TOTP code", 401);
            }
          }
          const sess = randomBytes(24).toString("hex");
          sessions.set(sess, { role, expires: Date.now() + SESSION_TTL_MS, createdAt: Date.now(), ip: clientIp(req), client: clientOf(req) });
          audit("login", role, "session 12h", req);
          return Response.json({ ok: true, session: sess, role, needAdminAccount: needAdmin(), expiresIn: SESSION_TTL_MS / 1000 });
        }

        // First admin account: reserved to the API key (session without account),
        // refused otherwise (a `user` cannot self-promote). Returns
        // an admin session directly (email taken from the created account).
        if (p === "/api/auth/claim-admin" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          if (me?.userId) return bad("reserved to the API key (no account)", 403);
          if (!udb()) return bad("accounts disabled", 503);
          if (!needAdmin()) return bad("an admin account already exists", 409);
          const b = (await req.json().catch(() => ({}))) as any;
          const first = String(b.first_name ?? "");
          const last = String(b.last_name ?? "");
          const email = String(b.email ?? "").trim().toLowerCase();
          if (validateProfileName(first) || validateProfileName(last)) return bad("invalid first/last name (1-64 characters)", 400);
          if (!isValidEmail(email)) return bad("invalid email", 400);
          const pol = passwordPolicy(String(b.password ?? ""));
          if (pol) return bad(pol, 400);
          if (getUserByEmail(email)) return bad("account exists", 409);
          let u;
          try {
            u = createUser(email, "admin");
          } catch {
            return bad("account exists", 409);
          }
          setUserProfile(u.id, first, last);
          setUserPassword(u.id, await Bun.password.hash(String(b.password)));
          const sess2 = randomBytes(24).toString("hex");
          sessions.set(sess2, { role: "admin", userId: u.id, email: u.email, expires: Date.now() + SESSION_TTL_MS, createdAt: Date.now(), ip: clientIp(req), client: clientOf(req) });
          audit("admin-claim", u.email, "first admin account (API key)", req);
          return Response.json({ ok: true, session: sess2, role: "admin", user_id: u.id, email: u.email, first_name: first.trim(), last_name: last.trim(), avatar: "", needAdminAccount: false, expiresIn: SESSION_TTL_MS / 1000 });
        }

        if (p === "/api/auth/session" && req.method === "DELETE") {
          const b = bearerOf(req);
          const revoked = b ? sessions.delete(b) : false;
          return Response.json({ ok: true, revoked });
        }

        // ---------- user accounts: own settings ("user" session) ----------
        if (p === "/api/auth/totp-setup" && req.method === "GET") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const secret = newTotpSecret();
          // Pending ONLY: activates nothing at login until the code
          // is validated (otherwise merely displaying the QR locks the account).
          setUserTotpPending(me.userId, secret);
          audit("user-totp", me.email ?? me.userId, "secret generated (pending validation)", req);
          return Response.json({ ok: true, secret, url: totpAccountUrl(me.email ?? "", secret) });
        }

        if (p === "/api/auth/totp-enable" && req.method === "POST") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          const b = (await req.json().catch(() => ({}))) as any;
          const pending = u ? getUserTotpPending(u.id) : null;
          if (!u || !pending || !(await totpVerify(pending, String(b.code ?? "")))) {
            if (u) setUserTotpPending(u.id, null);
            noteFail(clientIp(req));
            return bad("invalid code, secret cancelled: start over", 400);
          }
          setUserTotp(u.id, pending);
          setUserTotpPending(u.id, null);
          audit("user-totp", u.email, "TOTP enabled", req);
          return Response.json({ ok: true });
        }

        if (p === "/api/auth/totp-disable" && req.method === "POST") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          const b = (await req.json().catch(() => ({}))) as any;
          if (!u?.pass_hash || !(await Bun.password.verify(String(b.password ?? ""), u.pass_hash).catch(() => false))) {
            noteFail(clientIp(req));
            return bad("invalid password", 401);
          }
          setUserTotp(u.id, null);
          setUserTotpPending(u.id, null);
          audit("user-totp", u.email, "TOTP disabled", req);
          return Response.json({ ok: true });
        }

        if (p === "/api/auth/password" && req.method === "POST") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          const b = (await req.json().catch(() => ({}))) as any;
          if (!u?.pass_hash || !(await Bun.password.verify(String(b.current ?? ""), u.pass_hash).catch(() => false))) {
            noteFail(clientIp(req));
            return bad("invalid current password", 401);
          }
          const pol = passwordPolicy(String(b.new ?? ""));
          if (pol) return bad(pol, 400);
          setUserPassword(u.id, await Bun.password.hash(String(b.new)));
          deleteUserTokens(u.id);
          audit("user-password", u.email, "password changed", req);
          return Response.json({ ok: true });
        }

        // Email change: 6-digit code sent to the NEW email.
        if (p === "/api/auth/email-request" && req.method === "POST") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          if (!u) return bad("account not found", 404);
          const b = (await req.json().catch(() => ({}))) as any;
          const email = String(b.email ?? "").trim().toLowerCase();
          if (!isValidEmail(email)) return bad("invalid email", 400);
          if (email === u.email) return bad("that is already your email", 400);
          const taken = getUserByEmail(email);
          if (taken && taken.id !== u.id) return bad("email already in use", 409);
          const prev = getEmailChange(u.id);
          if (prev && Date.now() - prev.created < 60_000) {
            return bad("wait a minute before resending a code", 429);
          }
          const code = String(100000 + (randomBytes(4).readUInt32BE() % 900000));
          createEmailChange(u.id, email, createHash("sha256").update(code).digest("hex"), 15 * 60_000);
          let mailed = false;
          const cfg = smtpConfigFromEnv();
          if (cfg) {
            try {
              const m = emailChangeMail(email, code);
              await sendMail(cfg, email, m.subject, m.text);
              mailed = true;
            } catch (e: any) {
              audit("user-email", u.email, "failed to send the code: " + (e?.message ?? e), req);
            }
          }
          audit("user-email", u.email, `code sent to ${email}${mailed ? "" : " (SMTP KO)"}`, req);
          return Response.json({ ok: true, mailed, ...(mailed ? {} : { code }) });
        }

        if (p === "/api/auth/email-confirm" && req.method === "POST") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          if (!u) return bad("account not found", 404);
          const b = (await req.json().catch(() => ({}))) as any;
          const code = String(b.code ?? "").trim();
          const pend = getEmailChange(u.id);
          if (!pend || pend.expires < Date.now()) {
            if (pend) deleteEmailChange(u.id);
            return bad("no pending request (resend a code)", 400);
          }
          if (pend.attempts >= 5) {
            deleteEmailChange(u.id);
            noteFail(clientIp(req));
            return bad("too many attempts, resend a code", 400);
          }
          const want = Buffer.from(pend.code_hash, "hex");
          const got = createHash("sha256").update(code).digest();
          if (want.length !== got.length || !timingSafeEqual(want, got)) {
            bumpEmailChangeAttempts(u.id);
            noteFail(clientIp(req));
            return bad("invalid code", 400);
          }
          if (getUserByEmail(pend.new_email) && getUserByEmail(pend.new_email)?.id !== u.id) {
            return bad("email already in use", 409);
          }
          const old = u.email;
          setUserEmail(u.id, pend.new_email);
          deleteEmailChange(u.id);
          for (const s of sessions.values()) {
            if (s.userId === u.id) s.email = pend.new_email;
          }
          audit("user-email", old, `email changed -> ${pend.new_email}`, req);
          return Response.json({ ok: true, email: pend.new_email });
        }

        // ---------- user accounts: admin management ----------
        // P5b: SMTP test (admin): sends a fixed mail, the error is returned (not best-effort).
        if (p === "/api/smtp-test" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          const b = (await req.json().catch(() => ({}))) as any;
          const to = String(b.to ?? "").trim().toLowerCase();
          if (!isValidEmail(to)) return bad("invalid email", 400);
          const cfg = smtpConfigFromEnv();
          if (!cfg) return bad("SMTP not configured (SMTP_HOST empty)", 400);
          try {
            await sendMail(cfg, to, "vm-manager SMTP test", `Hello,\n\nThis is a test mail sent from the VM Manager panel.\nIf you can read it, invitation and reset will work.\n`);
            audit("smtp-test", to, "ok", req);
            return Response.json({ ok: true });
          } catch (e: any) {
            const msg = e?.message ?? String(e);
            audit("smtp-test", to, "failed: " + msg, req);
            return bad("send failed: " + msg, 500);
          }
        }

        if (p === "/api/users" && req.method === "GET") {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          return Response.json({ ok: true, users: listUsers().map((u) => ({ ...u, vms: ownedVms(u.id).map((id) => vmDisp(id)) })) });
        }

        if (p === "/api/users" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const b = (await req.json().catch(() => ({}))) as any;
          const email = String(b.email ?? "").trim().toLowerCase();
          if (!isValidEmail(email)) return bad("invalid email", 400);
          if (getUserByEmail(email)) return bad("account exists", 409);
          const first = String(b.first_name ?? "");
          const last = String(b.last_name ?? "");
          if ((first || last) && (validateProfileName(first) || validateProfileName(last))) {
            return bad("invalid first/last name (1-64 characters)", 400);
          }
          const newRole = String(b.role ?? "user");
          if (newRole !== "user" && newRole !== "admin") return bad("invalid role (user|admin)", 400);
          let u;
          try {
            u = createUser(email, newRole);
          } catch {
            return bad("account exists", 409);
          }
          if (first || last) setUserProfile(u.id, first, last);
          const raw = createToken(u.id, "invite", INVITE_TTL_MS);
          void sendInvite(u.email, raw);
          audit("user-create", email, `account created (role ${newRole})`, req);
          return Response.json({ ok: true, user: { id: u.id, email: u.email, role: newRole, first_name: first.trim(), last_name: last.trim() }, inviteUrl: `${APP_URL}/#/set-password?token=${raw}` });
        }

        // P2: profile + role editing.
        if (p.match(/^\/api\/users\/[0-9a-f]+$/) && req.method === "PUT") {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const uid = p.slice("/api/users/".length);
          const u = getUserById(uid);
          if (!u) return bad("account not found", 404);
          const b = (await req.json().catch(() => ({}))) as any;
          const changed: string[] = [];
          if (b.first_name !== undefined || b.last_name !== undefined) {
            const first = String(b.first_name ?? u.first_name ?? "");
            const last = String(b.last_name ?? u.last_name ?? "");
            if (validateProfileName(first) || validateProfileName(last)) return bad("invalid first/last name (1-64 characters)", 400);
            setUserProfile(u.id, first, last);
            changed.push("profile");
          }
          if (b.email !== undefined) {
            const email = String(b.email ?? "").trim().toLowerCase();
            if (!isValidEmail(email)) return bad("invalid email", 400);
            const dupe = getUserByEmail(email);
            if (dupe && dupe.id !== u.id) return bad("email already in use", 409);
            if (email !== u.email) {
              setUserEmail(u.id, email);
              changed.push("email");
            }
          }
          if (b.role !== undefined) {
            const nr = String(b.role ?? "");
            if (nr !== "user" && nr !== "admin") return bad("invalid role (user|admin)", 400);
            if (nr !== u.role) {
              if (me?.userId === u.id && nr !== "admin") return bad("cannot remove your own admin role", 400);
              if (u.role === "admin" && nr !== "admin" && countAdmins() <= 1) {
                return bad("last admin: promote another one first", 400);
              }
              setUserRole(u.id, nr);
              revokeUserSessions(u.id);
              changed.push("role " + nr);
            }
          }
          if (!changed.length) return Response.json({ ok: true, changed: [] as string[] });
          audit("user-update", u.email, changed.join(", "), req);
          return Response.json({ ok: true, changed });
        }

        // P2: admin reset (new link + session revocation).
        if (p.match(/^\/api\/users\/[0-9a-f]+\/reset$/) && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const uid = p.slice("/api/users/".length).split("/")[0] ?? "";
          const u = getUserById(uid);
          if (!u) return bad("account not found", 404);
          if (!u.active) return bad("account disabled", 400);
          const raw = createToken(u.id, "reset", RESET_TTL_MS);
          const n = revokeUserSessions(u.id);
          void sendReset(u.email, raw);
          audit("user-reset-admin", u.email, `link sent, ${n} session(s) revoked`, req);
          return Response.json({ ok: true, inviteUrl: `${APP_URL}/#/set-password?token=${raw}` });
        }

        if (p.startsWith("/api/users/") && (req.method === "POST" || req.method === "DELETE")) {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const m = p.slice("/api/users/".length).match(/^([0-9a-f]+)(\/invite|\/enable)?$/);
          const u = m ? getUserById(m[1]) : null;
          if (!u) return bad("account not found", 404);
          if (req.method === "DELETE") {
            const q = new URL(req.url).searchParams;
            // P2: hard delete (?hard=true, transfer required if VMs).
            if (q.get("hard") === "true") {
              if (me?.userId === u.id) return bad("cannot delete yourself", 400);
              if (u.role === "admin" && countAdmins() <= 1) return bad("last admin: promote another one first", 400);
              const owned = ownedVms(u.id);
              const transfer = String(q.get("transfer") ?? "");
              if (owned.length && !transfer) {
                return bad(`account assigned to ${owned.length} VM(s): specify ?transfer=<userId>`, 400);
              }
              if (transfer) {
                const tgt = getUserById(transfer);
                if (!tgt || !tgt.active) return bad("transfer recipient not found or disabled", 400);
                if (tgt.id === u.id) return bad("cannot transfer to yourself", 400);
                for (const vm of owned) assignVm(vm, tgt.id);
              } else {
                for (const vm of owned) unassignVm(vm);
              }
              deleteUserTokens(u.id);
              for (const k of listUserKeys(u.id)) {
                try { deleteUserKey(u.id, k.id); } catch {}
              }
              const av = avatarFileOf(u);
              if (av) {
                try { unlinkSync(av); } catch {}
              }
              revokeUserSessions(u.id);
              deleteUserAccount(u.id);
              audit("user-delete", u.email, owned.length ? `deleted, ${owned.length} VM(s) → ${transfer}` : "deleted", req);
              return Response.json({ ok: true, transferred: owned.length });
            }
            setUserActive(u.id, false);
            deleteUserTokens(u.id);
            // Immediate revocation of the account's active sessions.
            for (const [tok, s] of sessions) if (s.userId === u.id) sessions.delete(tok);
            audit("user-disable", u.email, "account disabled + sessions revoked", req);
            return Response.json({ ok: true });
          }
          if (m && m[2] === "/invite") {
            if (!u.active) return bad("account disabled", 400);
            const raw = createToken(u.id, "invite", INVITE_TTL_MS);
            void sendInvite(u.email, raw);
            audit("user-invite", u.email, "invitation resent", req);
            return Response.json({ ok: true, inviteUrl: `${APP_URL}/#/set-password?token=${raw}` });
          }
          if (m && m[2] === "/enable" && req.method === "POST") {
            setUserActive(u.id, true);
            audit("user-enable", u.email, "account re-enabled", req);
            return Response.json({ ok: true });
          }
          return bad("not found", 404);
        }

        // P4: assignment as desired state (checkboxes in the UI): the list
        // sent BECOMES the account's VMs (assigns new ones with optional
        // quota, removes unchecked ones). Omitted quota = kept.
        if (p.match(/^\/api\/users\/[0-9a-f]+\/vms$/) && req.method === "PUT") {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const uid = p.slice("/api/users/".length).split("/")[0] ?? "";
          const u = getUserById(uid);
          if (!u) return bad("account not found", 404);
          const b = (await req.json().catch(() => ({}))) as any;
          if (!Array.isArray(b.vms)) return bad("vms: array expected [{vm, quota?}]", 400);
          const want = new Map<string, number | null>();
          for (const e of b.vms) {
            const raw = String(e?.vm ?? "");
            if (!NAME_RE.test(raw)) return bad(`invalid VM name: ${raw}`, 400);
            // Display or uuid entry → uuid storage. Live VM but unknown to the
            // panel (created outside the panel): auto-registration (uuid = display = name).
            let vm = vmIdOf(raw);
            if (udb() && resolveVmId(raw) === null) {
              const live = await run(virshCmd(["dominfo", raw]));
              if (live.code !== 0) return bad(`unknown VM: ${raw}`, 404);
              try { setVmName(raw, raw); } catch {}
              vm = raw;
            }
            let q: number | null = null;
            if (e?.quota !== undefined) {
              q = Number(e.quota);
              if (!Number.isInteger(q) || q < 0 || q > 100) return bad(`invalid quota for ${raw} (0-100)`, 400);
            }
            want.set(vm, q);
          }
          if (want.size > 100) return bad("too many VMs (max 100)", 400);
          const current = new Set(ownedVms(u.id));
          for (const vm of current) if (!want.has(vm)) unassignVm(vm);
          for (const [vm, q] of want) {
            assignVm(vm, u.id);
            if (q !== null) setVmQuota(vm, q);
          }
          audit("assign", u.email, `VMs: ${[...want.keys()].map((id) => vmDisp(id)).join(", ") || "(none)"}`, req);
          return Response.json({ ok: true, vms: ownedVms(u.id).map((id) => vmDisp(id)) });
        }

        // SSH keys of accounts (serial proxy `ssh -p 2222 <vm>@…`).
        // Self-service: the "user" session manages its own keys.
        if (p === "/api/auth/ssh-keys" && req.method === "GET") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          return Response.json({ ok: true, keys: listUserKeys(me.userId) });
        }
        if (p === "/api/auth/ssh-keys" && req.method === "POST") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const b = (await req.json().catch(() => ({}))) as any;
          let parsed;
          try {
            parsed = parseSshPubkey(String(b.key ?? ""));
          } catch (e: any) {
            return bad("invalid SSH key: " + (e?.message ?? e), 400);
          }
          const cur = listUserKeys(me.userId);
          if (cur.some((k) => k.key_b64 === parsed.b64)) return bad("key already registered", 409);
          if (cur.length >= 10) return bad("10 keys maximum per account", 400);
          const label = String(b.label ?? "").slice(0, 64);
          try {
            const row = addUserKey(me.userId, label || "key", parsed.type, parsed.b64, parsed.fingerprint);
            audit("ssh-key-add", me.email ?? me.userId, `${row.fingerprint} (${row.label})`, req);
            return Response.json({ ok: true, key: row });
          } catch {
            return bad("key already registered", 409);
          }
        }
        {
          const dm = p.match(/^\/api\/auth\/ssh-keys\/([0-9a-f]+)$/);
          if (dm && req.method === "DELETE") {
            if (!me?.userId) return bad("user session required", 403);
            if (!udb()) return bad("accounts disabled", 503);
            if (!deleteUserKey(me.userId, dm[1])) return bad("key not found", 404);
            audit("ssh-key-del", me.email ?? me.userId, dm[1], req);
            return Response.json({ ok: true });
          }
        }
        // Admin: read/add/remove an account's keys.
        {
          const am = p.match(/^\/api\/users\/([0-9a-f]+)\/ssh-keys(?:\/([0-9a-f]+))?$/);
          if (am && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
            if (role !== "admin") return bad("admin required", 403);
            if (!udb()) return bad("accounts disabled", 503);
            const u = getUserById(am[1]);
            if (!u) return bad("account not found", 404);
            if (req.method === "GET") return Response.json({ ok: true, keys: listUserKeys(u.id) });
            if (req.method === "POST") {
              const b = (await req.json().catch(() => ({}))) as any;
              let parsed;
              try {
                parsed = parseSshPubkey(String(b.key ?? ""));
              } catch (e: any) {
                return bad("invalid SSH key: " + (e?.message ?? e), 400);
              }
              const cur = listUserKeys(u.id);
              if (cur.some((k) => k.key_b64 === parsed.b64)) return bad("key already registered", 409);
              if (cur.length >= 10) return bad("10 keys maximum per account", 400);
              try {
                const row = addUserKey(u.id, String(b.label ?? "").slice(0, 64) || "key", parsed.type, parsed.b64, parsed.fingerprint);
                audit("ssh-key-add", u.email, `${row.fingerprint} (${row.label})`, req);
                return Response.json({ ok: true, key: row });
              } catch {
                return bad("key already registered", 409);
              }
            }
            if (!am[2]) return bad("key id required", 400);
            if (!deleteUserKey(u.id, am[2])) return bad("key not found", 404);
            audit("ssh-key-del", u.email, am[2], req);
            return Response.json({ ok: true });
          }
        }

        // ---------- accounts: profile + avatar + sessions ----------
        if (p === "/api/auth/profile" && req.method === "PUT") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          if (!u) return bad("account not found", 404);
          const b = (await req.json().catch(() => ({}))) as any;
          const first = String(b.first_name ?? "");
          const last = String(b.last_name ?? "");
          const ef = validateProfileName(first);
          const el = validateProfileName(last);
          if (ef || el) return bad("invalid first/last name (1–64 characters)", 400);
          setUserProfile(u.id, first, last);
          audit("user-profile", u.email, `${first.trim()} ${last.trim()}`.trim() || "(empty)", req);
          return Response.json({ ok: true, first_name: first.trim(), last_name: last.trim() });
        }

        if (p === "/api/auth/avatar" && req.method === "POST") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          if (!u) return bad("account not found", 404);
          let file: File | null = null;
          try {
            const fd = await req.formData();
            const v = fd.get("avatar");
            if (v instanceof File) file = v;
          } catch {
            return bad("multipart form expected", 400);
          }
          if (!file || file.size === 0) return bad("missing file", 400);
          if (file.size > AVATAR_MAX) return bad("avatar too large (512 KB max)", 400);
          const kind = avatarKindFromBytes(new Uint8Array(await file.arrayBuffer()));
          if (!kind) return bad("format rejected (png/jpeg/webp only)", 400);
          const ext = kind === "jpeg" ? "jpg" : kind;
          try {
            mkdirSync(AVATAR_DIR, { recursive: true });
            const prev = avatarFileOf(u);
            await Bun.write(avatarPath(u.id, ext), file);
            if (prev && prev !== avatarPath(u.id, ext)) {
              try { unlinkSync(prev); } catch {}
            }
            setUserAvatar(u.id, `${u.id}.${ext}`);
          } catch (e: any) {
            return bad("write failed: " + (e?.message ?? e), 500);
          }
          audit("user-avatar", u.email, ext, req);
          return Response.json({ ok: true, avatar: `${u.id}.${ext}` });
        }

        if (p === "/api/auth/avatar" && req.method === "DELETE") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(me.userId);
          if (!u) return bad("account not found", 404);
          const prev = avatarFileOf(u);
          if (prev) {
            try { unlinkSync(prev); } catch {}
          }
          setUserAvatar(u.id, "");
          audit("user-avatar", u.email, "removed", req);
          return Response.json({ ok: true });
        }

        {
          const am = p.match(/^\/api\/avatar\/me$/);
          if (am && req.method === "GET") {
            if (!udb()) return bad("accounts disabled", 503);
            const u = me?.userId ? getUserById(me.userId) : null;
            const f = u ? avatarFileOf(u) : null;
            if (!f || !existsSync(f)) return bad("no avatar", 404);
            const ct = f.endsWith(".png") ? "image/png" : f.endsWith(".webp") ? "image/webp" : "image/jpeg";
            return new Response(Bun.file(f), {
              headers: { "Content-Type": ct, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" },
            });
          }
        }

        if (p === "/api/auth/sessions" && req.method === "GET") {
          if (!me?.userId) return bad("user session required", 403);
          const cur = bearerOf(req);
          const list: Array<{ id: string; current: boolean; createdAt: number; ip: string; expires: number; client: ClientInfo; label: string }> = [];
          for (const [tok, s] of sessions) {
            if (s.userId !== me.userId) continue;
            if (s.expires < Date.now()) continue;
            list.push({
              id: createHash("sha256").update(tok).digest("hex").slice(0, 16),
              current: tok === cur,
              createdAt: (s as any).createdAt ?? 0,
              ip: (s as any).ip ?? "?",
              expires: s.expires,
              client: (s as any).client ?? { browser: "?", os: "?", device: "unknown", lang: "?" },
              label: typeof (s as any).label === "string" ? (s as any).label : "",
            });
          }
          return Response.json({ ok: true, sessions: list });
        }

        if (p === "/api/auth/sessions" && req.method === "DELETE") {
          if (!me?.userId) return bad("user session required", 403);
          const cur = bearerOf(req);
          const url2 = new URL(req.url);
          if (url2.searchParams.get("all") === "1") {
            const n = revokeUserSessions(me.userId, cur);
            audit("user-sessions", me.email ?? me.userId, `revoked except current (${n})`, req);
            return Response.json({ ok: true, revoked: n });
          }
          return bad("specify a session or ?all=1", 400);
        }

        {
          const sm = p.match(/^\/api\/auth\/sessions\/([0-9a-f]{16})$/);
          if (sm && req.method === "DELETE") {
            if (!me?.userId) return bad("user session required", 403);
            const cur = bearerOf(req);
            for (const [tok, s] of sessions) {
              if (s.userId !== me.userId) continue;
              if (createHash("sha256").update(tok).digest("hex").slice(0, 16) !== sm[1]) continue;
              if (tok === cur) return bad("current session: use Log out", 400);
              sessions.delete(tok);
              audit("user-sessions", me.email ?? me.userId, `session revoked (${sm[1]})`, req);
              return Response.json({ ok: true });
            }
            return bad("session not found", 404);
          }
          if (sm && req.method === "PUT") {
            if (!me?.userId) return bad("user session required", 403);
            const b = (await req.json().catch(() => ({}))) as any;
            const label = String(b.label ?? "").trim().slice(0, 64);
            if ([...label].some((c) => c < " " && c !== "\t")) return bad("invalid label", 400);
            for (const [tok, s] of sessions) {
              if (s.userId !== me.userId) continue;
              if (createHash("sha256").update(tok).digest("hex").slice(0, 16) !== sm[1]) continue;
              (s as any).label = label;
              audit("user-sessions", me.email ?? me.userId, `session renamed (${sm[1]})`, req);
              return Response.json({ ok: true, label });
            }
            return bad("session not found", 404);
          }
        }

        if (p === "/api/audit" && req.method === "GET") {
          if (role !== "admin") return bad("read-only role", 403);
          if (!AUDIT_FILE || !existsSync(AUDIT_FILE)) return Response.json({ ok: true, entries: [] });
          const lim = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
          const lines = readFileSync(AUDIT_FILE, "utf8").trim().split("\n").filter(Boolean).slice(-lim);
          const entries = lines.map((l) => {
            try { return JSON.parse(l); } catch { return { raw: l }; }
          }).reverse();
          return Response.json({ ok: true, entries });
        }

        // Health of the 24/7 tests (vm-tests timer): last run + detail per suite.
        if (p === "/api/tests/status" && req.method === "GET") {
          if (role !== "admin") return bad("admin required", 403);
          const f = process.env.TEST_STATUS_FILE ?? "/var/lib/vm-manager/test-status.json";
          if (!existsSync(f)) return Response.json({ ok: true, status: null });
          try {
            return Response.json({ ok: true, status: JSON.parse(readFileSync(f, "utf8")) });
          } catch {
            return bad("unreadable status file", 500);
          }
        }

        {
          const jm = p.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)$/);
          if (jm && req.method === "GET") {
            const j = jobs.get(jm[1]);
            if (!j) return bad("unknown job", 404);
            return Response.json({ ok: true, job: j });
          }
        }

        if (p === "/api/vms" && req.method === "GET") {
          const all = await listVMs();
          const withMeta = (v: (typeof all)[number]) => {
            if (!udb()) return v;
            try {
              const m = getVmMeta(v.uuid);
              return { ...v, description: m.description, expiresAt: m.expiresAt };
            } catch {
              return v;
            }
          };
          const pendAll = udb() ? listPending() : [];
          if (role === "user") {
            if (!me?.userId || !udb()) return bad("user session required", 403);
            const mine = new Set(ownedVms(me.userId).map((id) => vmDisp(id)));
            return Response.json({
              ok: true,
              vms: all.filter((v) => mine.has(v.name)).map(withMeta),
              pending: pendAll.filter((pd) => pd.owner === me.userId),
            });
          }
          // P4: the admin sees owner + quota per VM (best-effort).
          if (udb()) {
            const cache = new Map<string, string>();
            return Response.json({
              ok: true,
              vms: all.map((v) => {
                const oid = vmOwner(v.uuid);
                let owner: string | null = null;
                if (oid) {
                  if (!cache.has(oid)) cache.set(oid, getUserById(oid)?.email ?? "");
                  owner = cache.get(oid) || null;
                }
                return { ...withMeta(v), owner, quota: vmQuota(v.uuid) };
              }),
              pending: pendAll,
            });
          }
          return Response.json({ ok: true, vms: all });
        }

        if (p === "/api/isos" && req.method === "GET") {
          if (curHV().remote) {
            // ISOs live on the hypervisor: listing via SSH (virsh does not list files).
            const out: Array<{ path: string; size: number; distro: unknown }> = [];
            for (const d of REMOTE_ISO_DIRS) {
              const r = await sshRun(["ls", "-l", "--block-size=1", d]);
              if (r.code === 0 && r.out) {
                for (const f of parseLsL(r.out, d)) {
                  const base = f.path.split("/").pop() ?? f.path;
                  out.push({ ...f, distro: detectIsoDistro(base) });
                }
              }
            }
            return Response.json({ ok: true, isos: out });
          }
          const out: Array<{ path: string; size: number; distro: unknown }> = [];
          for (const d of LOCAL_ISO_DIRS) {
            const r = await run(["ls", "-l", "--block-size=1", d]);
            if (r.code === 0 && r.out) {
              for (const f of parseLsL(r.out, d)) {
                const base = f.path.split("/").pop() ?? f.path;
                out.push({ ...f, distro: detectIsoDistro(base) });
              }
            }
          }
          return Response.json({ ok: true, isos: out });
        }

        if (p === "/api/host/stats" && req.method === "GET") {
          const [info, mem, c1, pool] = await Promise.all([
            run(virshCmd(["nodeinfo"])),
            run(virshCmd(["nodememstats"])),
            run(virshCmd(["nodecpustats"])),
            run(virshCmd(["pool-info", curHV().pool])),
          ]);
          if (info.code !== 0) return bad(info.err || "nodeinfo failed", 500);
          const t1 = Date.now();
          const [net1, up] = await Promise.all([readNet(), readUptime()]);
          await new Promise((r) => setTimeout(r, 600));
          const [c2, net2] = await Promise.all([run(virshCmd(["nodecpustats"])), readNet()]);
          const dt = Math.max(0.2, (Date.now() - t1) / 1000);
          const kv = (t: string) => {
            const m: Record<string, string> = {};
            for (const l of t.split("\n")) {
              const mm = l.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(\S+)/);
              if (mm) m[mm[1]] = mm[2];
            }
            return m;
          };
          const a = kv(c1.out), b = kv(c2.out);
          const tot = (o: Record<string, string>) => ["user", "system", "idle", "iowait"].reduce((s, k) => s + (Number(o[k]) || 0), 0);
          const dtot = tot(b) - tot(a), didle = (Number(b.idle) || 0) - (Number(a.idle) || 0);
          const cpuPct = dtot > 0 ? Math.max(0, Math.min(100, (1 - didle / dtot) * 100)) : 0;
          const m2: Record<string, { rx: number; tx: number }> = {};
          for (const n of net2) m2[n.name] = { rx: n.rx, tx: n.tx };
          const ifaces = net1.filter((n) => m2[n.name]).map((n) => ({
            name: n.name,
            rxRate: Math.max(0, (m2[n.name].rx - n.rx) / dt),
            txRate: Math.max(0, (m2[n.name].tx - n.tx) / dt),
          }));
          const virt = /^(lo|vnet\d*|virbr\d*|docker\d*|br-[0-9a-f]+|veth[0-9a-f]+|tap\d*)$/;
          const primary = ifaces.find((i) => !virt.test(i.name) && i.rxRate + i.txRate > 0)
            ?? ifaces.find((i) => !virt.test(i.name)) ?? ifaces[0] ?? null;
          const rxRate = ifaces.reduce((s, i) => s + i.rxRate, 0);
          const txRate = ifaces.reduce((s, i) => s + i.txRate, 0);
          const poolInfo = pool.code === 0 ? parsePoolInfo(pool.out) : null;
          const poolPct = poolInfo && poolInfo.capacity ? (poolInfo.allocation / poolInfo.capacity) * 100 : 0;
          return Response.json({
            ok: true, info: parseDominfo(info.out), mem: parseDommemstat(mem.out),
            cpuPct: Math.round(cpuPct * 10) / 10,
            pool: poolInfo,
            poolAlert: poolPct >= POOL_ALERT_PCT ? Math.round(poolPct) : 0,
            net: { primary: primary?.name ?? null, rxRate, txRate, ifaces },
            uptime: up,
          });
        }

        if (p === "/api/isos/downloads" && req.method === "GET") {
          const now = Date.now();
          for (const [id, f] of fetches) {
            if (f.done && now - f.started > 3600_000) fetches.delete(id);
          }
          return Response.json({
            ok: true,
            downloads: [...fetches.values()].map((f) => ({
              id: f.id, name: f.name, url: f.url, received: f.received, total: f.total,
              started: f.started, done: f.done, ok: f.ok, error: f.error,
            })).reverse(),
          });
        }

        if (p === "/api/isos/fetch" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          const targetUrl = String(b.url ?? "").trim();
          let fname: string;
          try {
            fname = sanitizeIsoName(String(b.filename ?? targetUrl.split("?")[0].split("/").pop() ?? ""));
          } catch (e: any) {
            return bad(e.message, 400);
          }
          let host = "";
          try {
            const u = new URL(targetUrl);
            if (u.protocol !== "https:") return bad("https only", 400);
            host = u.hostname.toLowerCase();
          } catch {
            return bad("invalid URL", 400);
          }
          if (!FETCH_ALLOW.includes(host)) return bad("mirror not allowed (see FETCH_ALLOW_HOSTS)", 403);
          let targetDir: string;
          if (curHV().remote) {
            const wd = await remoteWritableIsoDir();
            if (!wd.ok) return bad(wd.error ?? "no writable ISO folder", 500);
            targetDir = wd.dir as string;
          } else {
            targetDir = ISO_DIR;
          }
          if (!targetDir) return bad("no ISO directory configured", 500);
          const finalP = targetDir + "/" + fname;
          const ex = curHV().remote ? await sshRun(["test", "-e", finalP]) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
          if (ex.code === 0) return bad("this ISO already exists", 409);
          const id = randomBytes(8).toString("hex");
          fetches.set(id, { id, name: fname, url: targetUrl, received: 0, total: 0, started: Date.now(), done: false, ok: false, error: "" });
          audit("iso-fetch", T + fname, targetUrl, req);
          void runFetch(id, targetUrl, finalP);
          return Response.json({ ok: true, job: id, message: `download of '${fname}' started` });
        }

        if (p === "/api/cloud-images" && req.method === "GET") {
          const hv = curHV();
          const rp = await resolvePool(url.searchParams.get("pool") ?? undefined);
          const poolName = rp.ok ? (rp.pool as string) : hv.pool;
          const images = [];
          for (const img of Object.values(CLOUD_IMAGES)) {
            const chk = await run(virshCmd(["vol-info", "--pool", poolName, img.vol], hv));
            images.push({ id: img.id, label: img.label, vol: img.vol, url: img.url, pool: poolName, present: chk.code === 0 });
          }
          const downloads = [...fetches.values()]
            .filter((f) => Object.values(CLOUD_IMAGES).some((img) => img.vol === f.name))
            .map((f) => ({ id: f.id, name: f.name, url: f.url, received: f.received, total: f.total, started: f.started, done: f.done, ok: f.ok, error: f.error }))
            .reverse();
          return Response.json({ ok: true, pool: poolName, poolAuto: !!rp.auto, images, downloads });
        }

        if (p === "/api/cloud-images/fetch" && req.method === "POST") {
          const hv = curHV();
          const b = (await req.json().catch(() => ({}))) as any;
          const img = CLOUD_IMAGES[String(b.distro ?? "").trim()];
          if (!img) return bad(`unknown distro (choices: ${Object.keys(CLOUD_IMAGES).join(", ")})`, 400);
          let host = "";
          try {
            const u = new URL(img.url);
            if (u.protocol !== "https:") return bad("https only", 400);
            host = u.hostname.toLowerCase();
          } catch {
            return bad("invalid URL", 400);
          }
          if (!FETCH_ALLOW.includes(host)) return bad("mirror not allowed (see FETCH_ALLOW_HOSTS)", 403);
          const rp = await resolvePool(typeof b.pool === "string" && b.pool.trim() ? b.pool : undefined);
          if (!rp.ok) return bad(rp.error ?? "pool unavailable", 400);
          const poolName = rp.pool as string;
          const poolDir = await poolDirPath(poolName, hv);
          if (!poolDir) return bad(`pool '${poolName}' has no path (dir/fs type required for the cache)`, 400);
          const finalP = poolDir + "/" + img.vol;
          const ex = hv.remote ? await sshRun(["test", "-e", finalP], hv) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
          if (ex.code === 0) {
            // File already on disk but possibly invisible to libvirt
            // (downloaded before the auto refresh, manual copy): synchronous
            // rescan, and success if the volume is now visible.
            await refreshPool(poolName, hv);
            const re = await run(virshCmd(["vol-info", "--pool", poolName, img.vol], hv));
            if (re.code === 0) return Response.json({ ok: true, cached: true, message: `image '${img.label}' already cached (pool '${poolName}')` });
            return bad(`image '${img.label}' already cached (pool '${poolName}')`, 409);
          }
          const id = randomBytes(8).toString("hex");
          // Safeguard: check writability BEFORE downloading 300+ MB
          // (otherwise download loop → Permission denied on write).
          if (hv.remote) {
            const mk = await sshRun(["mkdir", "-p", poolDir], hv);
            if (mk.code !== 0) return bad(`pool directory '${poolDir}' cannot be created on the hypervisor: ${mk.err || ("exit " + mk.code)}`, 500);
            const w = await sshRun(["test", "-w", poolDir], hv);
            if (w.code !== 0) {
              const user = (hv.ssh.split("@")[0] || "user").trim() || "user";
              return bad(`pool '${poolName}' not writable for '${hv.ssh}' (${poolDir}). On the hypervisor, as root: chown ${user}:libvirtd ${poolDir} && chmod 775 ${poolDir}`, 500);
            }
          } else {
            try {
              mkdirSync(poolDir, { recursive: true });
              const probe = poolDir + "/.wtest-" + randomBytes(4).toString("hex");
              writeFileSync(probe, "");
              unlinkSync(probe);
            } catch {
              return bad(`pool '${poolName}' not writable (${poolDir}): check directory owner/permissions on the host`, 500);
            }
          }
          fetches.set(id, { id, name: img.vol, url: img.url, received: 0, total: 0, started: Date.now(), done: false, ok: false, error: "" });
          audit("cloud-fetch", T + img.vol, img.url, req);
          void runFetch(id, img.url, finalP, hv).then(() => verifyCloudImage(id, img.id, finalP, hv)).then(() => {
            // The file was just dropped outside libvirt's control: without a rescan,
            // `vol-info` (GET /api/cloud-images, creation) would stay blind.
            if (fetches.get(id)?.ok) void refreshPool(poolName, hv);
          });
          return Response.json({ ok: true, job: id, message: `download of '${img.label}' started (${img.sumsAlgo} checksum verified at the end)` });
        }

        if (p === "/api/isos/upload" && req.method === "POST") {
          // Raw upload (octet-stream + X-Filename header): streamed without buffering,
          // large ISOs never go through RAM. Behind a reverse proxy, limit
          // is the proxy's body limit; direct (SSH tunnel) there is no limit.
          const rawName = req.headers.get("x-filename") ?? "";
          let fname: string;
          try { fname = sanitizeIsoName(rawName); } catch (e: any) { return bad(e.message, 400); }
          if (!req.body) return bad("empty body", 400);
          let targetDir: string;
          if (curHV().remote) {
            const wd = await remoteWritableIsoDir();
            if (!wd.ok) return bad(wd.error ?? "no writable ISO folder", 500);
            targetDir = wd.dir as string;
          } else {
            targetDir = ISO_DIR;
          }
          if (!targetDir) return bad("no ISO directory configured", 500);
          const finalP = targetDir + "/" + fname;
          const partP = finalP + ".part";
          const ex = curHV().remote ? await sshRun(["test", "-e", finalP]) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
          if (ex.code === 0) return bad("this ISO already exists", 409);
          let received = 0;
          const pump = async (write: (c: Uint8Array) => unknown, done: () => unknown) => {
            for await (const chunk of req.body as any) {
              const u = chunk as Uint8Array;
              received += u.length;
              await write(u);
            }
            await done();
          };
          try {
            if (curHV().remote) {
              if (!curHV().ssh) return bad("curHV().ssh required", 500);
              const mk = await sshRun(["mkdir", "-p", dirname(finalP)]);
              if (mk.code !== 0) return bad("remote directory creation: " + (mk.err || ("exit " + mk.code)), 500);
              const proc = Bun.spawn([...sshBase(), curHV().ssh, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
              const stdin = (proc as any).stdin;
              if (!stdin) throw new Error("ssh stdin unavailable");
              await pump((c) => stdin.write(c), () => stdin.end());
              const [err, code] = await Promise.all([(new Response((proc as any).stderr).text()), (proc as any).exited]);
              if (code !== 0) { await sshRun(["rm", "-f", partP]); return bad("remote write: " + (err || ("exit " + code)), 500); }
              const mv = await sshRun(["mv", partP, finalP]);
              if (mv.code !== 0) { await sshRun(["rm", "-f", partP]); return bad("remote finalization: " + mv.err, 500); }
            } else {
              const w = Bun.file(partP).writer();
              try {
                await pump((c) => w.write(c), () => w.end());
                renameSync(partP, finalP);
              } catch (e: any) {
                try { w.end(); } catch {}
                try { unlinkSync(partP); } catch {}
                throw e;
              }
            }
          } catch (e: any) {
            return bad(e?.message ?? String(e), 500);
          }
          audit("upload", finalP, received + " o", req);
          notify("iso.uploaded", { hv: hv.name, path: finalP, size: received });
          return Response.json({ ok: true, path: finalP, size: received });
        }

        if (p === "/api/vms" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          if (b.pending === true) return createPendingVm(b, req, hv, T);
          return doCreateVm(b, req, hv, T);
        }

        // Creation body (shared: direct creation + finalization of a pending).
        // ignorePendingId = finalization: the reservation in progress does not block.
        async function doCreateVm(b: any, req: Request, hv: HV, T: string, ignorePendingId?: string | null): Promise<Response> {
          const { name, iso, diskSize = "40G", memory = "4G", cpu = 2, method, cloud } = b;
          const isCloud = (method ?? "iso") === "cloud";
          if (method !== undefined && method !== "iso" && method !== "cloud") {
            return bad("invalid method (iso|cloud)", 400);
          }
          // `name` = display (unique, charset unchanged); the libvirt name is a uuidv4.
          const display = String(name ?? "").trim();
          if (!display || !NAME_RE.test(display)) return bad("invalid name (a-z, 0-9, _ - .)");
          let description = "";
          let expiresAt: string | null = null;
          try {
            description = checkVmDescription(b.description ?? "");
            expiresAt = parseExpiryDate(b.expiresAt ?? "");
          } catch (e: any) {
            return bad(e?.message ?? "invalid meta", 400);
          }
          if (!isCloud) {
            if (!iso || String(iso).includes(";") || String(iso).includes("|") || String(iso).includes("$")) return bad("invalid ISO path");
          }
          const memMiB = parseMemToMiB(String(memory));
          const disk = parseDiskToG(String(diskSize));
          const vcpus = Number(cpu);
          if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 64) return bad("invalid cpu (1-64)");
          try {
            if (udb() && resolveVmId(display) !== null) return bad(`name '${display}' already in use`, 409);
          } catch {}
          try {
            if (udb()) {
              const clash = getPendingByDisplay(display);
              if (clash && clash.id !== ignorePendingId) return bad(`name '${display}' already reserved (pending setup)`, 409);
            }
          } catch {}
          // Safety net: unmapped libvirt domain with the same name (created outside the panel).
          const clash = await run(virshCmd(["dominfo", display]));
          if (clash.code === 0) {
            try { if (udb()) setVmName(display, display); } catch {}
            return bad(`name '${display}' already in use`, 409);
          }
          const vmId = randomUUID();

          // Storage pool: must exist AND be active on the hypervisor
          // (otherwise libvirt refuses with "failed to get pool", e.g. no
          // 'default' pool on the host). If the user imposed nothing and
          // the default does not exist, take the first active pool and
          // report it, rather than failing stupidly. Otherwise 400 + list.
          const poolReq = String(b.pool ?? "").trim();
          if (poolReq && !NAME_RE.test(poolReq)) return bad("invalid pool (a-z, 0-9, _ - .)", 400);
          const rp = await resolvePool(poolReq || undefined);
          if (!rp.ok) return bad(rp.error ?? "pool unavailable", 400);
          const poolName = rp.pool as string;

          // P3: immediate assignment to the recipient account (the admin creates for users).
          const own: { user: { id: string; email: string } | null; quota: number | null } = { user: null, quota: null };
          const ownErr = checkOwner(b, own);
          if (ownErr) return ownErr;

          // Cloud-init: strict validation before any write (never injected YAML).
          const cloudOut: { opts: CloudCreateOpts | null } = { opts: null };
          if (isCloud) {
            const cloudErr = checkCloud(b, display, cloudOut);
            if (cloudErr) return cloudErr;
          }
          // Console password: hashed server-side (explicit bcrypt,
          // Bun hashes to argon2 by default, not verifiable by pam_unix),
          // never in clear text in the seed or logs. SSH stays keys-only.
          let cloudHash: string | null = null;
          if (isCloud) {
            const pw = (cloudOut.opts as CloudCreateOpts).password;
            if (pw) {
              try {
                cloudHash = await Bun.password.hash(pw, { algorithm: "bcrypt", cost: 10 });
              } catch {
                return bad("password hashing failed", 500);
              }
            }
          }

          if (curHV().remote) {
            // Remote mode: the volume is created via libvirt on the hypervisor's pool,
            // then virt-install drives the creation remotely (--connect). The ISO must
            // already exist on the hypervisor (remote path).
            if (!curHV().ssh) return bad("curHV().ssh not configured (required in remote mode)", 500);
            // Volume and libvirt domain in uuid; display registered (409 if taken in the meantime).
            const volName = `${vmId}.qcow2`;
            if (isCloud) {
              const img = CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro];
              // The file may have arrived outside libvirt's control: rescan before
              // concluding it is absent (auto-repairs downloads
              // prior to the auto refresh).
              await refreshPool(poolName, curHV());
              const bv = await run(virshCmd(["vol-info", "--pool", poolName, img.vol]));
              if (bv.code !== 0) {
                return bad(`base image '${img.label}' missing from pool '${poolName}': POST /api/cloud-images/fetch {"distro":"${img.id}"} first`, 400);
              }
              const mkvol = await run(virshCmd(["vol-create-as", poolName, volName, disk, "--format", "qcow2", "--backing-vol", img.vol, "--backing-vol-format", "qcow2"]));
              if (mkvol.code !== 0) return bad(`vol-create-as (${poolName}): ${mkvol.err}`, 500);
            } else {
              const mkvol = await run(virshCmd(["vol-create-as", poolName, volName, disk, "--format", "qcow2"]));
              if (mkvol.code !== 0) return bad(`vol-create-as (${poolName}): ${mkvol.err}`, 500);
            }
            try {
              if (udb()) setVmName(vmId, display);
            } catch {
              await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
              return bad(`name '${display}' already in use`, 409);
            }
            // Cloud-init: NoCloud seed generated locally (mkisofs, deterministic),
            // uploaded to the hv and attached as a persistent cdrom (see buildAndUploadSeed).
            let seedPath = "";
            if (isCloud) {
              const co = cloudOut.opts as CloudCreateOpts;
              let userData = "";
              let metaData = "";
              try {
                userData = buildCloudUserData({ hostname: co.hostname, username: co.username, sshKeys: co.sshKeys, sudo: co.sudo, passwordHash: cloudHash });
                metaData = buildCloudMetaData(vmId, co.hostname);
              } catch (e: any) {
                await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
                try { if (udb()) deleteVmName(vmId); } catch {}
                return bad("invalid user-data: " + (e?.message ?? e), 400);
              }
              const seed = await buildAndUploadSeed(curHV(), vmId, userData, metaData);
              if (!seed.ok || !seed.seedPath) {
                await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
                try { if (udb()) deleteVmName(vmId); } catch {}
                return bad("cloud-init seed: " + (seed.error ?? "failed"), 500);
              }
              seedPath = seed.seedPath;
            }
            const instArgs = [
              "virt-install",
              "--connect", effectiveUri(),
              "--name", vmId,
              "--memory", String(memMiB),
              "--vcpus", String(vcpus),
              "--disk", `vol=${poolName}/${volName}`,
              ...(isCloud
                ? ["--import", "--disk", `path=${seedPath},device=cdrom`]
                : ["--cdrom", String(iso)]),
              "--os-variant", "detect=on,require=off",
              "--graphics", `vnc,listen=${VNC_LISTEN}`,
              "--video", "qxl",
              "--serial", "pty",
              "--console", "pty,target.type=serial",
              "--network", "network=default",
              "--boot", "uefi",
              "--noautoconsole",
            ];
            const inst = await run(instArgs);
            if (inst.code !== 0) {
              await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
              if (seedPath) await sshRun(["rm", "-f", seedPath], curHV());
              try { if (udb()) deleteVmName(vmId); } catch {}
              return bad(`virt-install: ${inst.err}`, 500);
            }
            const img2 = isCloud ? CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro] : null;
            audit("create", T + display, `${vcpus}c/${memMiB}M/${disk} pool=${poolName} @${remoteHost()}${img2 ? " cloud:" + img2.id : ""}`, req);
            notify("vm.created", { hv: hv.name, vm: display, cpu: vcpus, memory: memMiB, disk });
            try {
              if (udb()) setVmPool(vmId, poolName);
            } catch {}
            try {
              if (udb()) setVmMeta(vmId, { description, expiresAt });
            } catch {}
            applyOwner(vmId, own, "created", req);
            return Response.json({ ok: true, id: vmId, method: isCloud ? "cloud" : "iso", message: `VM '${display}' created on ${remoteHost()} (${vcpus} CPU, ${memMiB} MiB, ${disk} pool ${poolName}${rp.auto ? " auto" : ""}${img2 ? " cloud " + img2.label + " (seed kept)" : ""})`, pool: poolName, poolAuto: !!rp.auto });
          }

          const diskPath = `${IMAGE_DIR}/${vmId}.qcow2`;
          let seedPathLocal = "";
          if (isCloud) {
            const img = CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro];
            const basePath = ISO_DIR + "/" + img.vol;
            if (!existsSync(basePath)) {
              return bad(`base image '${img.label}' missing (${basePath}), POST /api/cloud-images/fetch {"distro":"${img.id}"} first`, 400);
            }
            const mkimg = await run(["qemu-img", "create", "-b", basePath, "-F", "qcow2", "-f", "qcow2", diskPath]);
            if (mkimg.code !== 0) return bad(`qemu-img: ${mkimg.err}`, 500);
          } else {
            const mkimg = await run(["qemu-img", "create", "-f", "qcow2", diskPath, disk]);
            if (mkimg.code !== 0) return bad(`qemu-img: ${mkimg.err}`, 500);
          }
          try {
            if (udb()) setVmName(vmId, display);
          } catch {
            await run(["rm", "-f", diskPath]);
            return bad(`name '${display}' already in use`, 409);
          }

          const inst = isCloud
            ? await (async () => {
              const co = cloudOut.opts as CloudCreateOpts;
              let userData = "";
              let metaData = "";
              try {
                userData = buildCloudUserData({ hostname: co.hostname, username: co.username, sshKeys: co.sshKeys, sudo: co.sudo, passwordHash: cloudHash });
                metaData = buildCloudMetaData(vmId, co.hostname);
              } catch (e: any) {
                await run(["rm", "-f", diskPath]);
                try { if (udb()) deleteVmName(vmId); } catch {}
                return { code: -1, out: "", err: "invalid user-data: " + (e?.message ?? e) };
              }
              const seed = await buildAndUploadSeed(curHV(), vmId, userData, metaData);
              if (!seed.ok || !seed.seedPath) {
                await run(["rm", "-f", diskPath]);
                try { if (udb()) deleteVmName(vmId); } catch {}
                return { code: -1, out: "", err: "cloud-init seed: " + (seed.error ?? "failed") };
              }
              seedPathLocal = seed.seedPath;
              return run([
                "virt-install",
                "--name", vmId,
                "--memory", String(memMiB),
                "--vcpus", String(vcpus),
                "--disk", `path=${diskPath},format=qcow2`,
                "--import",
                "--disk", `path=${seedPathLocal},device=cdrom`,
                "--os-variant", "detect=on,require=off",
                "--graphics", `vnc,listen=${VNC_LISTEN}`,
                "--video", "qxl",
                "--serial", "pty",
                "--console", "pty,target.type=serial",
                "--network", "network=default",
                "--boot", "uefi",
                "--noautoconsole",
              ]);
            })()
            : await run([
              "virt-install",
              "--name", vmId,
              "--memory", String(memMiB),
              "--vcpus", String(vcpus),
              "--disk", `path=${diskPath},format=qcow2`,
              "--cdrom", String(iso),
              "--os-variant", "detect=on,require=off",
              "--graphics", `vnc,listen=${VNC_LISTEN}`,
              "--video", "qxl",
              "--serial", "pty",
              "--console", "pty,target.type=serial",
              "--network", "network=default",
              "--boot", "uefi",
              "--noautoconsole",
            ]);
          if (inst.code !== 0) {
            await run(["rm", "-f", diskPath]);
            if (seedPathLocal) await run(["rm", "-f", seedPathLocal]);
            try { if (udb()) deleteVmName(vmId); } catch {}
            return bad(inst.err || `virt-install: exit ${inst.code}`, 500);
          }
          audit("create", T + display, `${vcpus}c/${memMiB}M/${disk} local` + (isCloud ? " cloud:" + (cloudOut.opts as CloudCreateOpts).distro : ""), req);
          notify("vm.created", { hv: hv.name, vm: display, cpu: vcpus, memory: memMiB, disk });
          applyOwner(vmId, own, "created", req);
          try {
            if (udb()) setVmMeta(vmId, { pool: poolName, description, expiresAt });
          } catch {}
          return Response.json({ ok: true, id: vmId, method: isCloud ? "cloud" : "iso", message: `VM '${display}' created (${vcpus} CPU, ${memMiB} MiB, ${disk})` + (isCloud ? " cloud " + CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro].label + " (seed kept)" : "") });
        }

        if (p === "/api/vms/pending" && req.method === "GET") {
          if (!udb()) return bad("accounts disabled", 503);
          const all = listPending();
          const mine = role === "admin" ? all : all.filter((pd) => isUserSession && me?.userId === pd.owner);
          return Response.json({ ok: true, pending: mine });
        }

        {
          const pm = p.match(/^\/api\/vms\/pending\/([^/]+)(\/.*)?$/);
          if (pm) {
            if (!udb()) return bad("accounts disabled", 503);
            const pid = decodeURIComponent(pm[1]);
            const rest = pm[2] ?? "";
            const pd = getPending(pid);
            if (!pd) return bad("pending not found", 404);
            const canSee = role === "admin" || (isUserSession && me?.userId === pd.owner);
            if (!canSee) return bad("VM not assigned to this account", 403);
            if (rest === "/setup" && req.method === "POST") {
              const b = (await req.json().catch(() => ({}))) as any;
              const ownerUser = getUserById(pd.owner);
              const b2 = {
                name: pd.display,
                diskSize: String(pd.disk) + "G",
                memory: String(pd.mem) + "M",
                cpu: pd.cpu,
                pool: pd.pool,
                owner: ownerUser?.email ?? pd.owner,
                backupQuota: pd.quota ?? undefined,
                description: pd.description,
                expiresAt: pd.expiresAt ?? undefined,
                method: b.method,
                iso: b.iso,
                cloud: b.cloud,
              };
              const resp = await doCreateVm(b2, req, hv, T, pid);
              const j = (await resp.clone().json().catch(() => null)) as { ok?: boolean } | null;
              if (resp.status >= 200 && resp.status < 300 && j?.ok) {
                deletePending(pid);
                audit("pending", T + pd.display, "setup completed", req);
                notify("vm.pending-done", { hv: hv.name, vm: pd.display });
              }
              return resp;
            }
            if (rest === "" && req.method === "DELETE") {
              if (role !== "admin" && !(isUserSession && me?.userId === pd.owner)) {
                return bad("admin required", 403);
              }
              deletePending(pid);
              audit("pending", T + pd.display, "reservation cancelled", req);
              return Response.json({ ok: true });
            }
            return bad("unknown route", 404);
          }
        }

        if (p === "/api/vms/define" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          const rawXml = String(b.xml ?? "");
          // Hardens passwordless VNC on import.
          const clean = stripGraphicsPasswd(rawXml);
          const xml = clean.xml;
          if (!xml.includes("<domain") || xml.length > 1_000_000) return bad("invalid libvirt XML (max 1 MB)", 400);
          const dname = extractXmlName(xml);
          if (!dname || !NAME_RE.test(dname)) return bad("invalid domain name in the XML", 400);
          const ownD: { user: { id: string; email: string } | null; quota: number | null } = { user: null, quota: null };
          const ownDErr = checkOwner(b, ownD);
          if (ownDErr) return ownDErr;
          const tmp = tmpdir() + "/vm-define-" + randomBytes(6).toString("hex") + ".xml";
          try {
            writeFileSync(tmp, xml);
            const r = await run(virshCmd(["define", tmp]));
            try { unlinkSync(tmp); } catch {}
            if (r.code !== 0) return bad(r.err || "define failed", 500);
          } catch (e: any) {
            try { unlinkSync(tmp); } catch {}
            return bad(e?.message ?? String(e), 500);
          }
          audit("define", T + dname, "XML imported" + (clean.stripped ? " (VNC passwd removed)" : ""), req);
          notify("vm.define", { hv: hv.name, vm: dname });
          // Identity: uuid = domain name, display = optional `name` (default = domain).
          const dispD = String(b.name ?? "").trim() || dname;
          if (!NAME_RE.test(dispD)) {
            await run(virshCmd(["undefine", dname]));
            return bad("invalid display name (a-z, 0-9, _ - .)", 400);
          }
          try {
            if (udb()) setVmName(dname, dispD);
          } catch {
            await run(virshCmd(["undefine", dname]));
            return bad(`name '${dispD}' already in use`, 409);
          }
          applyOwner(dname, ownD, "defined", req);
          return Response.json({ ok: true, id: dname, message: `VM '${dispD}' defined from the XML` });
        }

        if (p === "/api/networks" && req.method === "GET") {
          const r = await run(virshCmd(["net-list", "--all"]));
          if (r.code !== 0) return bad(r.err || "net-list failed", 500);
          return Response.json({ ok: true, networks: parseNetList(r.out) });
        }

        // Storage pools (creation): state + space, with the server default.
        if (p === "/api/pools" && req.method === "GET") {
          if (role !== "admin") return bad("admin required", 403);
          const r = await run(virshCmd(["pool-list", "--all"]));
          if (r.code !== 0) return bad(r.err || "pool-list failed", 500);
          const entries = parsePoolList(r.out);
          const pools = await pool(entries, 4, async (e) => {
            const info = await run(virshCmd(["pool-info", e.name]));
            return { ...e, usage: info.code === 0 ? parsePoolInfo(info.out) : null, isDefault: e.name === curHV().pool };
          });
          return Response.json({ ok: true, pools, defaultPool: curHV().pool });
        }

        if (p === "/api/networks" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          const name = String(b.name ?? "");
          const subnet = String(b.subnet ?? "");
          if (!name || !NAME_RE.test(name)) return bad("invalid network name", 400);
          const sm = subnet.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
          if (!sm || sm.slice(1, 5).some((o) => Number(o) > 255) || Number(sm[5]) > 30 || Number(sm[5]) < 8) {
            return bad("invalid subnet (e.g. 192.168.100.0/24)", 400);
          }
          const gw = `${sm[1]}.${sm[2]}.${sm[3]}.1`;
          // Mask + DHCP range computed from the prefix (not only /24).
          const bits = Number(sm[5]);
          const maskNum = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
          const mask = [(maskNum >>> 24) & 255, (maskNum >>> 16) & 255, (maskNum >>> 8) & 255, maskNum & 255].join(".");
          const ipNum = (Number(sm[1]) << 24) | (Number(sm[2]) << 16) | (Number(sm[3]) << 8) | Number(sm[4]);
          const netNum = (ipNum & maskNum) >>> 0;
          const bcast = (netNum | (~maskNum >>> 0)) >>> 0;
          const n2ip = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
          const gwIp = n2ip(netNum + 1);
          const dhcpFrom = n2ip(netNum + 2);
          const dhcpTo = n2ip(bcast - 1);
          const xml = `<network><name>${name}</name><forward mode='nat'/><bridge stp='on' delay='0'/><ip address='${gwIp}' netmask='${mask}'><dhcp><range start='${dhcpFrom}' end='${dhcpTo}'/></dhcp></ip></network>`;
          const tmp = tmpdir() + "/vm-net-" + randomBytes(6).toString("hex") + ".xml";
          try {
            writeFileSync(tmp, xml);
            const r1 = await run(virshCmd(["net-define", tmp]));
            try { unlinkSync(tmp); } catch {}
            if (r1.code !== 0) return bad(r1.err || "net-define failed", 500);
            await run(virshCmd(["net-autostart", name]));
            const r2 = await run(virshCmd(["net-start", name]));
            if (r2.code !== 0) return bad(r2.err || "net-start failed", 500);
          } catch (e: any) {
            try { unlinkSync(tmp); } catch {}
            return bad(e?.message ?? String(e), 500);
          }
          audit("net-create", T + name, subnet, req);
          notify("net.created", { hv: hv.name, net: name, subnet });
          return Response.json({ ok: true, message: `network '${name}' created (${subnet})` });
        }

        {
          const nm = p.match(/^\/api\/networks\/([^/]+)\/([^/]+)$/);
          if (nm && req.method === "POST") {
            const net = decodeURIComponent(nm[1]);
            const action = nm[2];
            if (!NAME_RE.test(net)) return bad("invalid network name", 400);
            const map: Record<string, string[]> = {
              start: virshCmd(["net-start", net]),
              destroy: virshCmd(["net-destroy", net]),
              autostart: virshCmd(["net-autostart", net]),
              noautostart: virshCmd(["net-autostart", "--disable", net]),
            };
            if (!map[action]) return bad("unknown action (start, destroy, autostart, noautostart)", 400);
            const r = await run(map[action]);
            if (r.code !== 0) return bad(r.err || `${action} failed`, 500);
            audit("net-" + action, T + net, "ok", req);
            return Response.json({ ok: true, message: `${action} -> network ${net}` });
          }
        }

        const m = p.match(/^\/api\/vms\/([^/]+)(\/.*)?$/);
        if (m) {
          const input = decodeURIComponent(m[1]);
          const rest = m[2] ?? "";
          if (!NAME_RE.test(input)) return bad("invalid VM name");
          // Identities: `name` = libvirt uuid (virsh, keys, quotas, tickets…),
          // `dname` = display (audit, notifications, messages). Display or uuid entry.
          const name = vmIdOf(input);
          const dname = vmDisp(name);

          // P3: a "user" session only touches its assigned VMs, and only:
          // power (start/shutdown/reboot/suspend/resume), console, stats, backups (quota).
          // Forbidden: config, schedule, migration, snapshots, quota, deletion.
          if (role === "user") {
            if (!me?.userId || !udb()) return bad("user session required", 403);
            if (vmOwner(name) !== me.userId) return bad("VM not assigned to this account", 403);
            if (
              rest === "/config" ||
              rest === "/schedule" ||
              rest === "/migrate" ||
              rest === "/quota" ||
              rest === "/snapshots" ||
              rest.startsWith("/snapshots/") ||
              (rest === "" && req.method === "DELETE")
            ) {
              return bad("admin required", 403);
            }
          }

          if (rest === "/quota" && req.method === "PUT") {
            if (role !== "admin") return bad("admin required", 403);
            if (!udb()) return bad("accounts disabled", 503);
            const b = (await req.json().catch(() => ({}))) as any;
            const maxQ = Number(b.max);
            if (!Number.isInteger(maxQ) || maxQ < 0 || maxQ > 100) return bad("invalid quota (0-100)", 400);
            setVmQuota(name, maxQ);
            audit("quota", T + dname, `max backups=${maxQ}`, req);
            return Response.json({ ok: true, quota: maxQ });
          }

          if (rest === "/action" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const action = String(b.action ?? "");
            if (!ACTIONS.has(action)) return bad("unknown action (start, shutdown, reboot, destroy, suspend, resume, autostart, noautostart)");
            if (role === "user" && (action === "destroy" || action === "autostart" || action === "noautostart")) {
              return bad("admin required", 403);
            }
            const map: Record<string, string[]> = {
              start: virshCmd(["start", name]),
              shutdown: virshCmd(["shutdown", name]),
              reboot: virshCmd(["reboot", name]),
              destroy: virshCmd(["destroy", name]),
              suspend: virshCmd(["suspend", name]),
              resume: virshCmd(["resume", name]),
              autostart: virshCmd(["autostart", name]),
              noautostart: virshCmd(["autostart", "--disable", name]),
            };
            const r = await run(map[action]);
            if (r.code !== 0) {
              audit("action", T + dname, action + " failed: " + (r.err || ""), req);
              return bad(r.err || `${action} failed`, 500);
            }
            audit("action", T + dname, action, req);
            notify("vm.action", { hv: hv.name, vm: dname, action });
            return Response.json({ ok: true, message: `${action} -> ${dname}` });
          }

          if (rest === "/config" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const errs: string[] = [];
            const applied: string[] = [];
            if (b.cpu !== undefined) {
              const n = Number(b.cpu);
              if (!Number.isInteger(n) || n < 1 || n > 64) return bad("invalid cpu (1-64)");
              const r = await run(virshCmd(["setvcpus", name, "--config", "--count", String(n)]));
              if (r.code !== 0) errs.push(`cpu: ${r.err}`);
              else applied.push(`${n} CPU`);
            }
            if (b.memory !== undefined) {
              const mib = parseMemToMiB(String(b.memory));
              const kib = mib * 1024;
              const r1 = await run(virshCmd(["setmaxmem", name, "--config", String(kib)]));
              const r2 = r1.code === 0 ? await run(virshCmd(["setmem", name, "--config", String(kib)])) : r1;
              if (r2.code !== 0) errs.push(`mem: ${r2.err}`);
              else applied.push(`${mib} MiB`);
            }
            if (!applied.length && errs.length) return bad(errs.join("; "), 500);
            audit("config", T + dname, applied.join(", "), req);
            notify("vm.config", { hv: hv.name, vm: dname, applied });
            return Response.json({ ok: errs.length === 0, message: applied.join(", ") || "nothing to change", warnings: errs });
          }

          if (rest === "/stats" && req.method === "GET") {
            const [ds, mm] = await Promise.all([
              run(virshCmd(["domstats", name, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"])),
              run(virshCmd(["dommemstat", name])),
            ]);
            if (ds.code !== 0) return bad(ds.err || "domstats failed", 500);
            return Response.json({ ok: true, t: Date.now(), stats: parseDomstats(ds.out), mem: parseDommemstat(mm.out) });
          }

          if (rest === "/console" && req.method === "POST") {
            if (!NOVNC_DIR) return bad("console disabled (NOVNC_DIR empty)", 404);
            const xml = await run(virshCmd(["dumpxml", name]));
            if (xml.code !== 0) return bad(xml.err || "dumpxml failed", 500);
            // Hardens passwordless VNC (noVNC token instead) before issuing the token.
            let g;
            try {
              ({ g } = await ensureNoVncPasswd(name, xml.out, req));
            } catch (e: any) {
              return bad(e?.message ?? "VNC cleanup failed", 500);
            }
            if (!g) return bad("no graphical console on this VM", 400);
            if (g.type !== "vnc" && g.type !== "spice") return bad(`console ${g.type} not supported`, 400);
            // Self-contained port: -1/0 = no graphical server. When stopped this is
            // normal (actionable message); when running it is the boot race
            // (the port appears a few seconds after the state) → we retry.
            if (!(g.port > 0)) {
              const st = await run(virshCmd(["domstate", name]));
              const running = st.code === 0 && /^running/i.test(st.out.trim());
              if (!running) return bad("start the VM first (no graphical console while stopped)", 400);
              for (let i = 0; i < 4; i++) {
                await new Promise((r) => setTimeout(r, 1500));
                const fresh = await run(virshCmd(["dumpxml", name]));
                if (fresh.code !== 0) break;
                const gf = parseGraphics(fresh.out);
                if (gf && gf.port > 0) { g = gf; break; }
              }
              if (!(g.port > 0)) return bad("graphical console not ready yet; retry in a few seconds", 400);
            }
            let host = g.listen;
            if (!host || host === "0.0.0.0" || host === "::" || host === "[::]") {
              host = curHV().remote ? (remoteHost() ?? "") : "127.0.0.1";
            }
            if (!host) return bad("console host undetermined", 500);
            const token = randomBytes(16).toString("hex");
            const cb = (await req.json().catch(() => ({}))) as any;
            // Read-only link: long TTL + noVNC view_only (VNC only).
            const viewOnly = cb.viewOnly === true;
            const ttl = viewOnly ? 600_000 : CONSOLE_TOKEN_TTL_MS;
            consoleTokens.set(token, { host, port: g.port, expires: Date.now() + ttl });
            const base = (CONSOLE_URL_BASE || `http://${HOST}:${PORT}`).replace(/\/$/, "");
            const u = new URL(base);
            const port = u.port || (u.protocol === "https:" ? "443" : "80");
            const enc = u.protocol === "https:" ? "true" : "false";
            // noVNC does NOT pass the page's query to the WS handshake: the token
            // travels INSIDE the `path` param (standard URL resolution → /websockify?token=…).
            // The custom SPICE console.html reads its own separate ?token=.
            const page = g.type === "vnc" ? "/console/vnc.html" : "/spice/console.html";
            const pathQ = g.type === "vnc" ? `websockify?token=${token}` : "websockify";
            const tokQ = g.type === "vnc" ? "" : `&token=${token}`;
            const voQ = g.type === "vnc" && viewOnly ? "&view_only=true" : "";
            const urlOut = `${base}${page}?host=${encodeURIComponent(u.hostname)}&port=${port}&path=${pathQ}${tokQ}${voQ}&encrypt=${enc}&autoconnect=true&reconnect=true`;
            audit("console", T + dname, g.type + (viewOnly ? " view-only" : ""), req);
            return Response.json({ ok: true, url: urlOut, client: g.type, viewOnly, expiresIn: Math.round(ttl / 1000) });
          }

          if (rest === "/stats-ticket" && req.method === "POST") {
            const ticket = randomBytes(16).toString("hex");
            statTickets.set(ticket, { name, hv: hv.name, expires: Date.now() + 60_000 });
            return Response.json({ ok: true, ticket, path: "/ws/stats?name=" + encodeURIComponent(name) + "&ticket=" + ticket });
          }

          if (rest === "/serial-ticket" && req.method === "POST") {
            const ticket = randomBytes(16).toString("hex");
            serialTickets.set(ticket, { name, hv: hv.name, expires: Date.now() + 60_000 });
            audit("serial", T + dname, "serial console ticket", req);
            return Response.json({ ok: true, ticket, path: "/ws/serial?name=" + encodeURIComponent(name) + "&ticket=" + ticket });
          }

          if (rest === "/history" && req.method === "GET") {
            const range = url.searchParams.get("range") ?? "live";
            const db = metricsDb();
            if (!db) return bad("history disabled (STATS_DB_FILE empty)", 404);
            const now = Date.now();
            const span = range === "7d" ? 7 * 86400 * 1000 : range === "24h" ? 86400 * 1000 : range === "1h" ? 3600 * 1000 : 15 * 60 * 1000;
            // bun:sqlite .all() returns OBJECTS ({t, cpu, …}), not tuples:
            // reading r[0] gave undefined everywhere → empty `{}` on the client.
            const rows = db.query("SELECT t,cpu,mem,rx,tx,rd,wr,vcpus FROM samples WHERE vm = ? AND hv = ? AND t >= ? ORDER BY t").all(name, hv.name, now - span) as Array<{ t: number; cpu: number; mem: number; rx: number; tx: number; rd: number; wr: number; vcpus: number }>;
            const all = rows.map((r) => ({ t: r.t, cpu: r.cpu, mem: r.mem, rx: r.rx, tx: r.tx, rd: r.rd, wr: r.wr, vcpus: r.vcpus }));
            const stride = Math.max(1, Math.ceil(all.length / 400));
            return Response.json({ ok: true, points: all.filter((_, i) => i % stride === 0) });
          }

          if (rest === "/schedule" && req.method === "GET") {
            return Response.json({ ok: true, schedules: readSchedules()[hv.name]?.[name] ?? [] });
          }

          if (rest === "/schedule" && req.method === "PUT") {
            const b = (await req.json().catch(() => ({}))) as any;
            const list = Array.isArray(b.schedules) ? b.schedules : null;
            if (!list) return bad("'schedules' field required (array)", 400);
            const clean: ScheduleEntry[] = [];
            for (const e of list) {
              if (!e || typeof e !== "object") return bad("invalid entry", 400);
              const action = String(e.action ?? "");
              const at = String(e.at ?? "");
              const days = Array.isArray(e.days) ? e.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
              if (!["start", "shutdown", "reboot", "snapshot", "backup"].includes(action)) return bad("invalid action (start|shutdown|reboot|snapshot|backup)", 400);
              if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) return bad("invalid time (HH:MM)", 400);
              if (!days.length) return bad("days required (0=Sun … 6=Sat)", 400);
              const keepRaw = e.keep === undefined ? (action === "snapshot" ? 7 : action === "backup" ? 3 : undefined) : Number(e.keep);
              if (keepRaw !== undefined && (!Number.isInteger(keepRaw) || keepRaw < 1 || keepRaw > 30)) return bad("invalid keep (1-30)", 400);
              clean.push({ id: /^[A-Za-z0-9_-]{1,32}$/.test(String(e.id ?? "")) ? String(e.id) : randomBytes(4).toString("hex"), action, at, days, enabled: e.enabled !== false, ...(keepRaw !== undefined ? { keep: keepRaw } : {}) });
            }
            const all = readSchedules();
            if (!all[hv.name]) all[hv.name] = {};
            all[hv.name][name] = clean;
            try { writeSchedules(all); } catch (err: any) { return bad("write failed: " + (err?.message ?? err), 500); }
            audit("schedule", T + dname, `${clean.length} entry(ies)`, req);
            notify("vm.schedule", { hv: hv.name, vm: dname, count: clean.length });
            return Response.json({ ok: true, schedules: clean });
          }

          if (rest === "/xml" && req.method === "GET") {
            const r = await run(virshCmd(["dumpxml", name]));
            if (r.code !== 0) return bad(r.err || "dumpxml failed", 500);
            return Response.json({ ok: true, xml: r.out });
          }

          if (rest === "/migrate" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const dest = String(b.dest ?? MIGRATE_DEST ?? "").trim();
            if (!dest || dest.length > 256 || /\s/.test(dest)) return bad("invalid destination (see MIGRATE_DEST)", 400);
            // Cloud-init overlays: no live migration (backing store local to the hv).
            if (await volHasBacking(vmPool(name), `${name}.qcow2`, hv)) {
              return bad("migration refused: cloud-init overlay disk (full copy required: qemu-img convert, see CLOUD-INIT.md §4)", 400);
            }
            const id = newJob(`migration ${dname} → ${dest}`);
            audit("migrate", T + dname, dest, req);
            notify("vm.migrated", { hv: hv.name, vm: dname, dest, queued: true });
            void (async () => {
              const j = jobs.get(id);
              if (!j) return;
              try {
                const r = await run(virshCmd(["migrate", "--live", "--persistent", "--undefinesource", name, dest]));
                j.done = true;
                j.ok = r.code === 0;
                j.error = r.code === 0 ? "" : (r.err || "migration failed");
                j.result = { dest };
                audit("migrate", T + dname, `${dest} -> ${j.ok ? "ok" : j.error}`, undefined);
                notify("vm.migrated", { hv: hv.name, vm: dname, dest, ok: j.ok, error: j.error });
              } catch (e: any) {
                j.done = true;
                j.error = e?.message ?? String(e);
              }
            })();
            return Response.json({ ok: true, job: id, message: `migration of '${dname}' started (job ${id})` });
          }

          if (rest === "/backups" && req.method === "GET") {
            const list = await listBackups(name);
            if (!list.ok) return bad(list.error, 500);
            return Response.json({ ok: true, backups: list.rows });
          }

          if (rest === "/backups" && req.method === "POST") {
            if (role === "user") {
              const q = vmQuota(name);
              const existing = await listBackups(name);
              if (!existing.ok) return bad(existing.error, 500);
              if (existing.rows.length >= q) {
                return bad(`backup quota reached (${existing.rows.length}/${q}); ask the admin`, 403);
              }
            }
            const id = newJob(`backup ${dname}`);
            audit("backup", T + dname, "requested", req);
            notify("vm.backup", { hv: hv.name, vm: dname, queued: true });
            void runBackup(name, id);
            return Response.json({ ok: true, job: id, message: `backup of '${dname}' started (job ${id})` });
          }

          {
            const bm = rest.match(/^\/backups\/([^/]+)(\/.*)?$/);
            if (bm) {
              const file = decodeURIComponent(bm[1]);
              const sub = bm[2] ?? "";
              if (!/^[A-Za-z0-9._-]+\.qcow2$/.test(file)) return bad("invalid backup name", 400);
              if (sub === "/restore" && req.method === "POST") {
                const id = newJob(`restore ${dname}@${file}`);
                audit("restore", T + dname, file, req);
                notify("vm.restored", { hv: hv.name, vm: dname, file, queued: true });
                void runRestore(name, file, id);
                return Response.json({ ok: true, job: id, message: `restore started (job ${id})` });
              }
              if (!sub && req.method === "DELETE") {
                const target = BACKUP_DIR + "/" + file;
                const r = curHV().remote ? await sshRun(["rm", "-f", target]) : await run(["rm", "-f", target]);
                if (r.code !== 0) return bad(r.err || "deletion failed", 500);
                audit("backup-delete", T + dname, file, req);
                notify("vm.backup", { hv: hv.name, vm: dname, file, deleted: true });
                return Response.json({ ok: true, message: `backup '${file}' deleted` });
              }
            }
          }

          if (rest === "/snapshots" && req.method === "GET") {
            const r = await run(virshCmd(["snapshot-list", name]));
            if (r.code !== 0) return bad(r.err || "snapshot-list failed", 500);
            return Response.json({ ok: true, snapshots: parseSnapshotList(r.out) });
          }

          if (rest === "/snapshots" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const snap = String(b.name ?? "");
            if (!snap || !NAME_RE.test(snap)) return bad("invalid snapshot name (a-z, 0-9, _ - .)", 400);
            const desc = String(b.description ?? "");
            // --atomic: all or nothing (a partial hot snapshot leaves orphan overlays).
            const args = virshCmd(["snapshot-create-as", name, snap, "--atomic"]);
            if (desc) args.push("--description", desc);
            if (b.diskOnly !== false) args.push("--disk-only");
            const r = await run(args);
            if (r.code !== 0) return bad(r.err || "snapshot creation failed", 500);
            // Check that the snapshot really exists (a partial --atomic must never go unnoticed).
            const chk = await run(virshCmd(["snapshot-info", name, snap]));
            if (chk.code !== 0) return bad("snapshot created but unreadable: " + (chk.err || "verification failed"), 500);
            audit("snapshot", T + dname, snap, req);
            notify("vm.snapshot", { hv: hv.name, vm: dname, snapshot: snap });
            return Response.json({ ok: true, message: `snapshot '${snap}' created` });
          }

          if (rest.startsWith("/snapshots/")) {
            const parts = rest.slice("/snapshots/".length).split("/");
            const snap = decodeURIComponent(parts[0] ?? "");
            if (!snap || !NAME_RE.test(snap)) return bad("invalid snapshot name", 400);
            if (parts[1] === "revert" && req.method === "POST") {
              const r = await run(virshCmd(["snapshot-revert", name, snap]));
              if (r.code !== 0) return bad(r.err || "restore failed", 500);
              audit("revert", T + dname, snap, req);
              notify("vm.reverted", { hv: hv.name, vm: dname, snapshot: snap });
              return Response.json({ ok: true, message: `VM restored to '${snap}'` });
            }
            if (!parts[1] && req.method === "DELETE") {
              const r = await run(virshCmd(["snapshot-delete", name, snap]));
              if (r.code !== 0) return bad(r.err || "deletion failed", 500);
              audit("snapshot-delete", T + dname, snap, req);
              return Response.json({ ok: true, message: `snapshot '${snap}' deleted` });
            }
          }

          if (rest === "" && req.method === "DELETE") {
            const delStorage = url.searchParams.get("deleteStorage") !== "false";
            await run(virshCmd(["destroy", name]));
            const warnings: string[] = [];
            if (delStorage) {
              // No --remove-all-storage: the local backend rejects these flags
              // ("unsupported flags (0x2)"). The volume is deleted explicitly,
              // on the VM's actual pool (not the default, otherwise "disk kept" wrongly).
              const vd = await run(virshCmd(["vol-delete", `${name}.qcow2`, "--pool", vmPool(name)]));
              if (vd.code !== 0 && !/no storage vol/i.test(vd.err)) {
                warnings.push("disk: " + (vd.err || "vol-delete failed"));
              }
            }
            const args = virshCmd(["undefine", name, "--nvram"]);
            // NB: `--delete-snapshots` is an ambiguous prefix resolved to
            // `--delete-storage-volume-snapshots` (requires --remove-all-storage).
            // `--snapshots-metadata` which deletes the metadata without the storage.
            if (delStorage) args.push("--snapshots-metadata");
            const r = await run(args);
            if (r.code !== 0) return bad(r.err || "undefine failed", 500);
            // Possible cloud-init seed (deliberately kept at boot): best-effort.
            if (delStorage) {
              if (curHV().remote) {
                const wd = await remoteWritableIsoDir().catch(() => null);
                if (wd && wd.ok && wd.dir) await sshRun(["rm", "-f", wd.dir + `/${name}-seed.iso`], curHV());
              } else {
                await run(["rm", "-f", ISO_DIR + `/${name}-seed.iso`]);
              }
            }
            audit("delete", T + dname, delStorage ? "+disk" : "", req);
            notify("vm.deleted", { vm: dname });
            try {
              unassignVm(name);
            } catch {}
            try {
              if (udb()) deleteVmName(name);
            } catch {}
            return Response.json({ ok: true, message: `VM '${dname}' deleted`, warnings });
          }
        }

        return bad("unknown route", 404);
      } catch (e: any) {
        return bad(e?.message ?? String(e), 500);
      }
}

// ---------- server ----------
const server = Bun.serve<{ target?: { host: string; port: number }; sock?: any; statName?: string; serialName?: string; hvName?: string; stopStat?: () => void }>({
  port: PORT,
  hostname: HOST,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === "/" || p === "/index.html") {
      const raw = await indexHtmlTemplate();
      const html = raw
        .replace('name="app-version" content="dev"', `name="app-version" content="${APP_VERSION}"`)
        // CSS cache-busting: the browser never mixes old CSS + new JS again.
        .replace(/"\/css\/([\w-]+\.css)"/g, `"/css/$1?v=${APP_VERSION}"`)
        .replace(/"\/xterm\/([\w-]+\.css)"/g, `"/xterm/$1?v=${APP_VERSION}"`);
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE } });
    }
    if (p === "/health") {
      return Response.json({ ok: true, version: APP_VERSION, mode: defaultHv().remote ? "remote" : "local", host: remoteHost(defaultHv()), hypervisors: HVS.length, console: NOVNC_DIR !== "", totpRequired: TOTP_ON, serialSsh: SERIAL_SSH_PORT > 0 && SERIAL_SSH_PUBLIC ? SERIAL_SSH_PUBLIC : null });
    }

    // Static noVNC files (vnc.html + core/vendor/app): public, no secret.
    if (p === "/console/" || p.startsWith("/console/")) {
      if (!NOVNC_DIR) return bad("console disabled (NOVNC_DIR empty)", 404);
      const rel = decodeURIComponent(p.slice("/console/".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return bad("invalid path", 400);
      // noVNC >= 1.5 requests these files if they exist, warning otherwise:
      // we reply {} to avoid 404 noise (no forced setting).
      if (rel === "defaults.json" || rel === "mandatory.json") {
        return new Response("{}", { headers: { "Content-Type": "application/json", ...NO_STORE } });
      }
      const ext = rel.slice(rel.lastIndexOf("."));
      const f = Bun.file(NOVNC_DIR + "/" + rel);
      if (!(await f.exists())) return bad("not found", 404);
      return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", ...NO_STORE } });
    }

    // Vendored SPICE client (spice-html5) + custom console.html page: public, no secret.
    if (p === "/spice/" || p.startsWith("/spice/")) {
      const rel = decodeURIComponent(p.slice("/spice/".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return bad("invalid path", 400);
      const ext = rel.slice(rel.lastIndexOf("."));
      const f = Bun.file(import.meta.dir + "/public/spice/" + rel);
      if (!(await f.exists())) return bad("not found", 404);
      return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", ...NO_STORE } });
    }

    // Front-end assets: CSS as is + TypeScript transpiled on the fly
    // (zero build step, 100% local). /js/x.js <- public/ts/x.ts
    if (p === "/css/" || p.startsWith("/css/")) {
      return servePublicFile(p.slice("/css/".length), "css");
    }
    if (p.startsWith("/js/") && p.endsWith(".js")) {
      const rel = decodeURIComponent(p.slice("/js/".length, -".js".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
        return bad("invalid path", 400);
      }
      try {
        const src = readFileSync(import.meta.dir + "/public/ts/" + rel + ".ts", "utf8");
        let js = tsCache.get(rel);
        if (js === undefined) {
          js = tsTranspiler.transformSync(src);
          tsCache.set(rel, js);
        }
        return new Response(js, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...NO_STORE } });
      } catch {
        return bad("not found", 404);
      }
    }

    // Vendored xterm.js client (serial terminal): public, no secret.
    if (p === "/xterm/" || p.startsWith("/xterm/")) {
      return servePublicFile(decodeURIComponent(p.slice("/xterm/".length)), "xterm");
    }

    // WebSocket → TCP bridge (VNC or SPICE, pure byte relay). Auth = token
    // ephemeral in query (the browser cannot set a header in WS).
    // TTL only, not single use: clients reconnect (reconnect=true).
    if (p === "/websockify" || p === "/websockify/") {
      if (!NOVNC_DIR) return new Response("console disabled", { status: 404 });
      const token = url.searchParams.get("token") ?? "";
      const sess = token ? consoleTokens.get(token) : undefined;
      if (!sess || sess.expires < Date.now()) return new Response("forbidden", { status: 403 });
      const upgraded = srv.upgrade(req, {
        data: { target: { host: sess.host, port: sess.port } },
        headers: { "Sec-WebSocket-Protocol": "binary" },
      });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }

    // Serial console: ephemeral ticket (POST /api/vms/:name/serial-ticket),
    // then wss://…/ws/serial?name=X&ticket=Y. Relays `virsh console --force`.
    if (p === "/ws/serial") {
      const token = url.searchParams.get("ticket") ?? "";
      const qn = url.searchParams.get("name") ?? "";
      const sess = token ? serialTickets.get(token) : undefined;
      if (!sess || sess.expires < Date.now() || sess.name !== qn || !NAME_RE.test(qn)) {
        return new Response("forbidden", { status: 403 });
      }
      serialTickets.delete(token);
      const upgraded = srv.upgrade(req, { data: { serialName: qn, hvName: sess.hv } });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }

    // Live stats per socket: ephemeral ticket (POST /api/vms/:name/stats-ticket),
    // then wss://.../ws/stats?name=X&ticket=Y. Push every 2 s, no polling.
    if (p === "/ws/stats") {
      const token = url.searchParams.get("ticket") ?? "";
      const qn = url.searchParams.get("name") ?? "";
      const sess = token ? statTickets.get(token) : undefined;
      if (!sess || sess.expires < Date.now() || sess.name !== qn || !NAME_RE.test(qn)) {
        return new Response("forbidden", { status: 403 });
      }
      statTickets.delete(token);
      const upgraded = srv.upgrade(req, { data: { statName: qn, hvName: sess.hv } });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }

    if (p.startsWith("/api/")) {
      return handleApi(req, url, p);
    }

    return bad("not found", 404);
  },

  websocket: {
    async open(ws) {
      const d = ws.data as any;
      if (d.statName) { startStatLoop(ws as any); return; }
      if (d.serialName) { startSerial(ws as any, d.serialName); return; }
      const t = d.target;
      if (!t) { try { ws.close(1008, "no target"); } catch {} return; }
      try {
        const sock = await Bun.connect({
          hostname: t.host, port: t.port,
          socket: {
            data(_s, buf) { try { ws.sendBinary(buf); } catch {} },
            close() { try { ws.close(); } catch {} },
            error() { try { ws.close(); } catch {} },
          },
        });
        ws.data.sock = sock;
      } catch {
        try { ws.close(1011, "tcp failed"); } catch {}
      }
    },
    message(ws, msg) {
      const dd = ws.data as any;
      if (dd.serialProc) {
        try {
          const sink = dd.serialProc.stdin as any;
          if (typeof msg === "string") sink.write(msg);
          else sink.write(msg instanceof Uint8Array ? msg : new Uint8Array(msg as ArrayBuffer));
        } catch {}
        return;
      }
      const sock = ws.data.sock;
      if (!sock) return;
      try {
        if (typeof msg === "string") sock.write(msg);
        else sock.write(msg instanceof Uint8Array ? msg : new Uint8Array(msg as ArrayBuffer));
      } catch {}
    },
    close(ws) { try { (ws.data as any).stopStat?.(); } catch {} try { (ws.data as any).sock?.end(); } catch {} try { serialDetach((ws.data as any).serialProc); } catch {} },
  },
});

// Serial console: `virsh console --force` relayed on the socket.
// Ctrl+] (0x1d) detaches on the virsh side → the proc exits → we close the WS.
// Clean detach of a serial console: Ctrl+] (virsh escape character)
// then a safety kill; otherwise the `virsh console` child of `script`
// survives as an orphan and keeps the console busy.
function serialDetach(proc: any): void {
  if (!proc) return;
  try {
    (proc.stdin as any)?.write("\x1d");
  } catch {}
  setTimeout(() => {
    try {
      proc.kill();
    } catch {}
  }, 500);
}

async function startSerial(ws: any, name: string): Promise<void> {
  const hv: HV = hvByName(ws.data?.hvName) ?? defaultHv();
  const dec = new TextDecoder();
  let proc: any;
  // `virsh console` requires a controlling terminal: `script -qec` allocates a
  // PTY (stdin/stdout remain pipes on the Bun side). Without it: "Cannot run
  // interactive console without a controlling TTY".
  const cmd = virshCmd(["console", "--force", name], hv).map(sq).join(" ");
  try {
    proc = Bun.spawn(["script", "-qec", cmd, "/dev/null"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e: any) {
    try { ws.send("\r\n[could not start virsh console: " + (e?.message ?? e) + "]\r\n"); } catch {}
    try { ws.close(); } catch {}
    return;
  }
  ws.data.serialProc = proc;
  let errText = "";
  (async () => {
    try {
      errText = await new Response(proc.stderr).text();
    } catch {}
  })();
  (async () => {
    try {
      for await (const chunk of proc.stdout) {
        try {
          ws.send(dec.decode(chunk as Uint8Array, { stream: true }));
        } catch {
          break;
        }
      }
    } catch {}
  })();
  const code = await proc.exited.catch(() => -1);
  try { ws.data.serialProc = null; } catch {}
  // Fast exit + stderr = the VM probably has no serial console.
  if (errText.trim()) {
    try { ws.send("\r\n[virsh console: " + errText.trim().split("\n").slice(0, 3).join(" | ") + "]\r\n"); } catch {}
  } else if (code !== 0) {
    try { ws.send("\r\n[console closed (exit " + code + "); Ctrl+] to detach]\r\n"); } catch {}
  }
  try { ws.close(); } catch {}
  // No kill here: close(ws) → serialDetach() handles it (clean detach).
}
async function startStatLoop(ws: any) {
  const name: string = ws.data.statName;
  const hv: HV = hvByName(ws.data.hvName) ?? defaultHv();
  let alive = true;
  ws.data.stopStat = () => { alive = false; };
  while (alive) {
    try {
      const [ds, mm] = await Promise.all([
        run(virshCmd(["domstats", name, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"], hv)),
        run(virshCmd(["dommemstat", name], hv)),
      ]);
      if (!alive) break;
      try {
        if (ds.code === 0) ws.send(JSON.stringify({ ok: true, t: Date.now(), stats: parseDomstats(ds.out), mem: parseDommemstat(mm.out) }));
        else ws.send(JSON.stringify({ ok: false, error: ds.err || "domstats failed" }));
      } catch { break; }
    } catch { break; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  try { ws.close(); } catch {}
}

console.log(`vm-manager on http://${HOST}:${server.port} (${REMOTE ? "remote: " + remoteHost() : "local daemon"})`);

// VM identity backfill (vm_names table): existing domains with no row
// (created before uuids, or outside the panel) are registered as is
// (uuid = display = libvirt name). Best-effort, without blocking startup.
void (async () => {
  try {
    if (!udb()) return;
    for (const hv of HVS) {
      try {
        const v = await run(virshCmd(["list", "--all", "--name"], hv));
        if (v.code !== 0) continue;
        backfillVmNames(v.out.split("\n").map((s) => s.trim()).filter(Boolean));
      } catch {}
    }
  } catch {}
})();

// Database-driven hypervisors: one-time Nix import, then the database is
// authoritative; multiplexing SSH config regenerated (included via static Include, see Nix module).
try {
  if (udb()) {
    importNixHVs();
    reloadHVs();
  } else {
    writeHvSshConfig();
  }
} catch (e: any) {
  console.error("[hv] init: " + (e?.message ?? e));
}
// Avatars: writable directory (root service + StateDirectory).
try {
  mkdirSync(AVATAR_DIR, { recursive: true });
} catch (e: any) {
  console.error("[avatar] directory unavailable: " + (e?.message ?? e));
}
if (REMOTE && LIBVIRT_KNOWN_HOSTS_VERIFY === "ignore") {
  console.error("[warn] LIBVIRT_KNOWN_HOSTS_VERIFY=ignore: the hypervisor host key is NOT verified (MITM possible). Prefer known_hosts + verify=normal.");
}

// SSH -> serial proxy (built-in fake sshd, SSH user = VM uuid, panel account pubkeys).
// Inactive by default (SERIAL_SSH_PORT=0). Enabled by NixOS via serialSsh.enable.
if (SERIAL_SSH_PORT > 0) {
  if (!SERIAL_SSH_HOST_KEY_FILE || !existsSync(SERIAL_SSH_HOST_KEY_FILE)) {
    console.error(`[ssh-serial] SERIAL_SSH_PORT=${SERIAL_SSH_PORT} but host key missing (${SERIAL_SSH_HOST_KEY_FILE || "not configured"}); SSH proxy disabled`);
  } else {
    const { startSshSerialProxy } = await import("./ssh-serial.ts");
    startSshSerialProxy({
      host: SERIAL_SSH_HOST,
      port: SERIAL_SSH_PORT,
      hostKeyFile: SERIAL_SSH_HOST_KEY_FILE,
      banner: "",
      lookupKeyOwner: (b64: string) => {
        try {
          const db = udb();
          if (!db) return null;
          const u = findUserBySshKey(b64);
          return u ? { id: u.id, email: u.email } : null;
        } catch {
          return null;
        }
      },
      ownerOfVm: (vm: string) => {
        // `vm` is already the uuid (checked by the proxy, never a display).
        try {
          if (!udb()) return null;
          return vmOwner(vm);
        } catch {
          return null;
        }
      },
      virshArgs: (vm: string) => {
        // Same pipeline as /ws/serial: `virsh console` requires a controlling
        // terminal, `script -qec` allocates a PTY (stdin/stdout = pipes).
        const cmd = virshCmd(["console", "--force", vm]).map(sq).join(" ");
        return ["script", "-qec", cmd, "/dev/null"];
      },
      audit: (action, target, detail, ip) => auditIp(action, target, detail, ip),
      notify,
    });
  }
}
