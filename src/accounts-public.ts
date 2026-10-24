// accounts-public.ts - Login / invitation / reset (no auth).
import { bad } from "./respond.js";
import { noteFail, clientIp, clientOf } from "./ratelimit.js";
import { udb } from "./store.js";
import { getUserByEmail, getUserById, setUserPassword, deleteUserTokens, createToken, consumeToken, peekToken, purgeTokens } from "./users.js";
import { isValidEmail, totpVerify, passwordPolicy } from "./lib.js";
import { sessSetRaw, SESSION_TTL_MS } from "./sessions.js";
import { audit } from "./audit.js";
import { sendReset } from "./mailer.js";
import { RESET_TTL_MS } from "./config.js";
import { randomBytes } from "node:crypto";

/** Last self-service reset mail per account (anti mail-bombing, 1/min). */
const lastResetAt = new Map<string, number>();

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
      await Bun.password.hash("decoy-anti-enumeration").catch(() => null); // ~constant time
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
    audit("user-login", u.email, "12h session", req);
    return Response.json({ ok: true, session: sess, role: dbRole, user_id: u.id, email: u.email, first_name: u.first_name ?? "", last_name: u.last_name ?? "", avatar: u.avatar ?? "", expiresIn: SESSION_TTL_MS / 1000 });
  }

  if (p === "/api/auth/set-password") {
    const pol = passwordPolicy(String(b.password ?? ""));
    if (pol) return bad(pol, 400);
    const raw = String(b.token ?? "");
    // Peek first: an invalid/inactive account must not burn the link, and we
    // want a precise reason in the audit log ("it says expired" → why?).
    const peek = peekToken(raw);
    if (!peek) {
      noteFail(clientIp(req));
      audit("user-password", "?", "failed: unknown token", req);
      return Response.json({ ok: false, error: "invalid or expired link", code: "invalid" }, { status: 400 });
    }
    if (peek.expired) {
      purgeTokens();
      audit("user-password", "?", "failed: expired link", req);
      return Response.json({ ok: false, error: "link expired", code: "expired" }, { status: 400 });
    }
    const u = getUserById(peek.userId);
    if (!u || !u.active) {
      noteFail(clientIp(req));
      audit("user-password", u?.email ?? "?", "failed: account disabled or deleted", req);
      return bad("invalid or expired link", 400);
    }
    const c = consumeToken(raw);
    if (!c) {
      // Race: consumed by another tab between peek and consume.
      noteFail(clientIp(req));
      audit("user-password", u.email, "failed: token already used", req);
      return bad("invalid or expired link", 400);
    }
    setUserPassword(u.id, await Bun.password.hash(String(b.password)));
    deleteUserTokens(u.id);
    const kind = c.kind || peek.kind || "reset";
    audit("user-password", u.email, kind === "invite" ? "initial password set" : "password reset", req);
    return Response.json({ ok: true });
  }

  if (p === "/api/auth/reset-request") {
    const email = String(b.email ?? "").trim().toLowerCase();
    const u = isValidEmail(email) ? getUserByEmail(email) : null;
    // Always OK (anti-enumeration). Send for every active account - including
    // invited-but-not-yet-activated ones (no pass_hash): before, those got
    // NOTHING, so "forgot password" on a fresh invite was a silent dead end.
    if (u && u.active) {
      // Anti mail-bombing: at most one reset mail per account per minute.
      const last = lastResetAt.get(u.id) ?? 0;
      if (Date.now() - last >= 60_000) {
        lastResetAt.set(u.id, Date.now());
        const raw = createToken(u.id, "reset", RESET_TTL_MS);
        void sendReset(u.email, raw);
        audit("user-reset", u.email, u.pass_hash ? "link sent" : "link sent (not activated yet)", req);
      }
    }
    return Response.json({ ok: true });
  }

  return null;
}
