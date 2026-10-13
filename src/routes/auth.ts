// auth.ts - Routes /api/auth/*.
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { udb } from "../store.js";
import { bumpEmailChangeAttempts, createEmailChange, createUser, deleteEmailChange, deleteUserTokens, getEmailChange, getUserByEmail, getUserById, getUserTotpPending, setUserEmail, setUserPassword, setUserProfile, setUserTotp, setUserTotpPending, updateSessionEmail } from "../../users.js";
import { needAdmin } from "../onboarding.js";
import { TOTP_ON, bearerOf, totpSecret } from "../apikey.js";
import { isValidEmail, newTotpSecret, passwordPolicy, totpAccountUrl, totpVerify, validateProfileName } from "../../lib.js";
import { clientIp, clientOf, noteFail } from "../ratelimit.js";
import { audit } from "../audit.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { SESSION_TTL_MS, sessDelRaw, sessSetRaw, sessions } from "../sessions.js";
import { emailChangeMail, sendMail, smtpConfigFromEnv } from "../../smtp.js";

export async function handleAuthRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, p, role, me } = ctx;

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
          sessSetRaw(sess, { role, expires: Date.now() + SESSION_TTL_MS, createdAt: Date.now(), ip: clientIp(req), client: clientOf(req) });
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
          sessSetRaw(sess2, { role: "admin", userId: u.id, email: u.email, expires: Date.now() + SESSION_TTL_MS, createdAt: Date.now(), ip: clientIp(req), client: clientOf(req) });
          audit("admin-claim", u.email, "first admin account (API key)", req);
          return Response.json({ ok: true, session: sess2, role: "admin", user_id: u.id, email: u.email, first_name: first.trim(), last_name: last.trim(), avatar: "", needAdminAccount: false, expiresIn: SESSION_TTL_MS / 1000 });
        }

        if (p === "/api/auth/session" && req.method === "DELETE") {
          const b = bearerOf(req);
          const revoked = b ? sessDelRaw(b) : false;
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
              await sendMail(cfg, email, m.subject, m.text, m.html);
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
          if (udb()) {
            try { updateSessionEmail(u.id, pend.new_email); } catch {}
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

  return null;
}
