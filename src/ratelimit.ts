// ratelimit.ts - Rate limiting, client resolution, setup tokens.
import type { ClientInfo } from "../lib.js";
import { parseClient } from "../lib.js";

export const fails = new Map<string, { n: number; resetAt: number; banUntil: number }>();
export function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || (req as any).socket?.remoteAddress
    || "unknown";
}

/** Session client (browser/OS/device/language): captured at login. */
export function clientOf(req: Request): ClientInfo {
  return parseClient(req.headers.get("user-agent") ?? "", req.headers.get("accept-language") ?? "");
}
export function noteFail(ip: string): void {
  const now = Date.now();
  const st = fails.get(ip);
  const s = st && st.resetAt > now ? st : { n: 0, resetAt: now + 60_000, banUntil: 0 };
  s.n++;
  if (s.n >= 10) s.banUntil = now + 5 * 60_000; // 10 failures/min -> 5 min ban
  fails.set(ip, s);
}

// Onboarding: dedicated rate limit (5 attempts/hour/IP) + step tokens (1 h).
export const onboardFails = new Map<string, { n: number; resetAt: number }>();
export function onboardLimited(ip: string): boolean {
  const now = Date.now();
  const st = onboardFails.get(ip);
  return !!st && st.resetAt > now && st.n >= 5;
}
export function onboardNoteFail(ip: string): void {
  const now = Date.now();
  const st = onboardFails.get(ip);
  const s = st && st.resetAt > now ? st : { n: 0, resetAt: now + 3600_000 };
  s.n++;
  onboardFails.set(ip, s);
}
export const setupTokens = new Map<string, number>();
export function validSetupToken(t: string): boolean {
  const exp = setupTokens.get(t);
  if (!exp) return false;
  if (exp < Date.now()) {
    setupTokens.delete(t);
    return false;
  }
  return true;
}

/** true when no admin account exists: the admin (API key) must create one. */