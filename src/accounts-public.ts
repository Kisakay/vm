// accounts-public.ts - Login / invitation / reset (no auth).
import { bad } from "./respond.js";
import { noteFail, clientIp, clientOf } from "./ratelimit.js";
import { udb } from "./store.js";
import { getUserByEmail, getUserById, setUserPassword, deleteUserTokens, createToken, consumeToken } from "../users.js";
import { isValidEmail, totpVerify, passwordPolicy } from "../lib.js";
import { sessSetRaw, SESSION_TTL_MS } from "./sessions.js";
import { audit } from "./audit.js";
import { sendReset } from "./mailer.js";
import { RESET_TTL_MS } from "./config.js";
import { randomBytes } from "node:crypto";

export async function publicAccountRoute(p: string, req: Request): Promise<Response | null> {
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
    sessSetRaw(sess, { role: dbRole, userId: u.id, email: u.email, expires: Date.now() + SESSION_TTL_MS, createdAt: Date.now(), ip: clientIp(req), client: clientOf(req) });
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
    const kind = c?.kind ?? "reset";
    audit("user-password", u.email, kind === "invite" ? "initial password set" : "password reset", req);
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
