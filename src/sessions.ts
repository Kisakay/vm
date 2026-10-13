// sessions.ts: Persisted sessions + authorization.
import { createHash, timingSafeEqual } from "node:crypto";
import { getUserById } from "../users.js";
import type { ClientInfo } from "../lib.js";
import { API_KEY_HASH, extraKeys, bearerOf } from "./apikey.js";
import { udb } from "./store.js";
import { clientIp, fails, noteFail } from "./ratelimit.js";
import type { Role } from "./types.js";
import { deleteExpiredSessions, deleteSessionByHash, listAllSessions, upsertSession } from "../users.js";

export function roleOf(bearer: string | null): Role | null {
  if (!bearer) return null;
  const h = createHash("sha256").update(bearer).digest();
  if (h.length === API_KEY_HASH.length && timingSafeEqual(h, API_KEY_HASH)) return "admin";
  for (const k of extraKeys) {
    if (h.length === k.hash.length && timingSafeEqual(h, k.hash)) return k.role;
  }
  const s = sessGetRaw(bearer);
  if (s) {
    if (s.expires < Date.now()) {
      sessDelRaw(bearer);
      return null;
    }
    // Fresh role from the database (immediate demotion/deactivation,
    // even without explicit revocation). Fallback: stored role if database is down.
    if (s.userId && udb()) {
      const u = getUserById(s.userId);
      if (!u || !u.active) {
        sessDelRaw(bearer);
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
// sqlite persistence (user_sessions): a server restart no longer logs users out.
// The Map is indexed by sha256 FINGERPRINT of the token (the raw one lives only in
// memory and on the client): hydration at boot recovers exactly the
// same keys, so pre-restart bearers stay valid.
export const SESSION_TTL_MS = 12 * 3600 * 1000;
export const sessions = new Map<string, { role: Role; userId?: string; email?: string; expires: number; createdAt: number; ip: string; client: ClientInfo; label?: string }>();

export const sessHash = (tok: string): string => createHash("sha256").update(tok).digest("hex");
export const cur2hash = (bearer: string | null): string | null => (bearer ? sessHash(bearer) : null);

/** Session write: memory + sqlite (best-effort). Without userId or without database: memory only. */
export function sessSetRaw(tok: string, rec: { role: Role; userId?: string; email?: string; expires: number; createdAt: number; ip: string; client: ClientInfo; label?: string }): void {
  const h = sessHash(tok);
  sessions.set(h, rec);
  if (!rec.userId || !udb()) return;
  try {
    upsertSession({
      token_hash: h, user_id: rec.userId, role: rec.role, email: rec.email ?? "",
      created_at: rec.createdAt, expires: rec.expires, ip: rec.ip,
      client: JSON.stringify(rec.client ?? {}), label: rec.label ?? "",
    });
  } catch (e: any) {
    console.error("[sessions] cannot persist: " + (e?.message ?? e));
  }
}

export function sessGetRaw(bearer: string | null): { role: Role; userId?: string; email?: string; expires: number; createdAt: number; ip: string; client: ClientInfo; label?: string } | undefined {
  if (!bearer) return undefined;
  return sessions.get(sessHash(bearer));
}

export function sessDelHash(h: string): boolean {
  const had = sessions.delete(h);
  if (udb()) {
    try { deleteSessionByHash(h); } catch {}
  }
  return had;
}

export function sessDelRaw(bearer: string | null): boolean {
  if (!bearer) return false;
  return sessDelHash(sessHash(bearer));
}

/** Reloads memory from sqlite at boot (purges expired ones). */
export function hydrateSessions(): void {
  if (!udb()) return;
  try {
    const now = Date.now();
    deleteExpiredSessions(now);
    let n = 0;
    for (const r of listAllSessions()) {
      if (r.expires < now) continue;
      let client: ClientInfo;
      try {
        client = JSON.parse(r.client || "{}") as ClientInfo;
      } catch {
        client = { browser: "?", os: "?", device: "unknown", lang: "?" };
      }
      sessions.set(r.token_hash, {
        role: (r.role === "admin" ? "admin" : r.role === "reader" ? "reader" : "user") as Role,
        userId: r.user_id, email: r.email, expires: r.expires, createdAt: r.created_at,
        ip: r.ip, client, label: r.label,
      });
      n++;
    }
    if (n) console.error(`[sessions] ${n} session(s) restored from sqlite`);
  } catch (e: any) {
    console.error("[sessions] cannot hydrate: " + (e?.message ?? e));
  }
}

/** Revokes an account's sessions (returns the count). Role change/reset/deletion. */
export function revokeUserSessions(userId: string, exceptToken?: string | null): number {
  const exceptHash = exceptToken ? sessHash(exceptToken) : null;
  let n = 0;
  for (const [h, s] of sessions) {
    if (s.userId === userId && h !== exceptHash) {
      sessDelHash(h);
      n++;
    }
  }
  return n;
}

export function sessionOf(bearer: string | null): { role: Role; userId?: string; email?: string; expires: number } | null {
  if (!bearer) return null;
  const s = sessGetRaw(bearer);
  if (!s) return null;
  if (s.expires < Date.now()) {
    sessDelRaw(bearer);
    return null;
  }
  return s;
}

// Accounts database: opened lazily, best-effort (if down, accounts disabled,
export function isAuthorized(req: Request): boolean {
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
