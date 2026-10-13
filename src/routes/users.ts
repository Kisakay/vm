// users.ts - Routes /api/users (admin).
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { udb, vmDisp, vmIdOf } from "../store.js";
import { assignVm, countAdmins, createToken, createUser, deleteUserAccount, deleteUserKey, deleteUserTokens, getUserByEmail, getUserById, listUserKeys, listUsers, ownedVms, resolveVmId, setUserActive, setUserEmail, setUserProfile, setUserRole, setVmName, setVmQuota, unassignVm } from "../../users.js";
import { isValidEmail, validateProfileName } from "../../lib.js";
import { APP_URL, INVITE_TTL_MS, NAME_RE, RESET_TTL_MS } from "../config.js";
import { sendAssigned, sendInvite, sendReset } from "../mailer.js";
import { audit } from "../audit.js";
import { revokeUserSessions } from "../sessions.js";
import { avatarFileOf } from "../avatars.js";
import { unlinkSync } from "node:fs";
import { run, virshCmd } from "../exec.js";

export async function handleUserRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, p, role, me } = ctx;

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
                if (owned.length) {
                  const names = owned.map((id) => vmDisp(id));
                  void sendAssigned(tgt.email, names).then((mailed) => {
                    audit("assign", tgt.email, `transfer mail ${mailed ? "sent" : "not sent (SMTP down)"} (${names.join(", ")})`, req);
                  });
                }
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
            revokeUserSessions(u.id);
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
          const added: string[] = [];
          for (const [vm, q] of want) {
            if (!current.has(vm)) added.push(vmDisp(vm));
            assignVm(vm, u.id);
            if (q !== null) setVmQuota(vm, q);
          }
          audit("assign", u.email, `VMs: ${[...want.keys()].map((id) => vmDisp(id)).join(", ") || "(none)"}`, req);
          if (added.length) {
            void sendAssigned(u.email, added).then((mailed) => {
              audit("assign", u.email, `assignment mail ${mailed ? "sent" : "not sent (SMTP down)"} (${added.join(", ")})`, req);
            });
          }
          return Response.json({ ok: true, vms: ownedVms(u.id).map((id) => vmDisp(id)) });
        }

        // SSH keys of accounts (serial proxy `ssh -p 2222 <vm>@…`).

  return null;
}
