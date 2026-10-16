// self.ts - Own-account routes (profile, keys, sessions).
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { udb } from "../store.js";
import { addUserKey, deleteUserKey, getUserById, listUserKeys, setUserAvatar, setUserProfile, updateSessionLabelByHash } from "../../users.js";
import { ClientInfo, avatarKindFromBytes, parseSshPubkey, validateProfileName } from "../../lib.js";
import { audit } from "../audit.js";
import { AVATAR_DIR, AVATAR_MAX, avatarFileOf, avatarPath } from "../avatars.js";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { cur2hash, revokeUserSessions, sessDelHash, sessions } from "../sessions.js";
import { bearerOf } from "../apikey.js";

export async function handleSelfRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, p, role, me } = ctx;

        if (p === "/api/auth/ssh-keys" && req.method === "GET") {
          if (!me?.userId) return bad("user session required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          return Response.json({ ok: true, keys: withKeyField(listUserKeys(me.userId)) });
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
          if (cur.length >= 10) return bad("10 keys max per account", 400);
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
        // Admin: read/add/remove keys of an account.
        {
          const am = p.match(/^\/api\/users\/([0-9a-f]+)\/ssh-keys(?:\/([0-9a-f]+))?$/);
          if (am && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
            if (role !== "admin") return bad("admin required", 403);
            if (!udb()) return bad("accounts disabled", 503);
            const u = getUserById(am[1]);
            if (!u) return bad("account not found", 404);
            if (req.method === "GET") return Response.json({ ok: true, keys: withKeyField(listUserKeys(u.id)) });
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
              if (cur.length >= 10) return bad("10 keys max per account", 400);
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
          if (ef || el) return bad("invalid first/last name (1-64 chars)", 400);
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
            const msg = e?.message ?? String(e);
            if (e?.code === "EROFS" || e?.code === "EACCES" || e?.code === "EPERM") {
              return bad(`avatar storage not writable (${AVATAR_DIR}): check directory ownership and systemd ReadWritePaths (stale unit after rename?)`, 500);
            }
            return bad("write failed: " + msg, 500);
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
          const curHash = cur2hash(bearerOf(req));
          const list: Array<{ id: string; current: boolean; createdAt: number; ip: string; expires: number; client: ClientInfo; label: string }> = [];
          for (const [h, s] of sessions) {
            if (s.userId !== me.userId) continue;
            if (s.expires < Date.now()) continue;
            list.push({
              id: h.slice(0, 16),
              current: h === curHash,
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
            const curHash = cur2hash(bearerOf(req));
            for (const [h, s] of sessions) {
              if (s.userId !== me.userId) continue;
              if (h.slice(0, 16) !== sm[1]) continue;
              if (h === curHash) return bad("current session: use Logout instead", 400);
              sessDelHash(h);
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
            for (const [h, s] of sessions) {
              if (s.userId !== me.userId) continue;
              if (h.slice(0, 16) !== sm[1]) continue;
              (s as any).label = label;
              if (udb()) {
                try { updateSessionLabelByHash(h, label); } catch {}
              }
              audit("user-sessions", me.email ?? me.userId, `session renamed (${sm[1]})`, req);
              return Response.json({ ok: true, label });
            }
            return bad("session not found", 404);
          }
        }

  return null;
}

/** Full `key` ("<type> <b64>") added for the wizards (textarea needs the
 *  complete public key, not just the fingerprint). */
function withKeyField<T extends { key_type: string; key_b64: string }>(rows: T[]): Array<T & { key: string }> {
  return rows.map((r) => ({ ...r, key: r.key_type + " " + r.key_b64 }));
}
