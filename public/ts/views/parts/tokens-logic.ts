/**
 * Personal access tokens - pure helpers of the settings tab and the
 * accounts dialog (tested in tokens-logic.test.ts). The server stays the
 * judge: these mirror `server/src/routes/tokens.rs` (name, expiry rules)
 * and `server/src/scopes.rs` (catalogue shape) so the form can say what is
 * wrong before sending.
 */

export type ScopeLevel = "user" | "admin";

/** One entry of `GET /api/auth/scopes`. */
export interface ScopeInfo {
  id: string;
  level: ScopeLevel;
  label: { fr: string; en: string };
  description: { fr: string; en: string };
}

/** One entry of `GET /api/auth/tokens` (never the secret). */
export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  created_at: number;
  last_used_at: number | null;
  last_used_ip: string;
  expires_at: number | null;
  expired: boolean;
}

export type ExpiryChoice = "30" | "90" | "365" | "never" | "date";
export const EXPIRY_CHOICES: readonly ExpiryChoice[] = ["30", "90", "365", "never", "date"];

const DAY = 86_400_000;
/** Server limit (`pat::MAX_LIFETIME_MS`). */
export const MAX_DAYS = 3650;
/** "Expires soon" warning window. */
export const SOON_DAYS = 7;

/** Same rule as the server: 1-64 characters, no control character. */
export function validTokenName(name: string): boolean {
  const n = name.trim();
  // eslint-disable-next-line no-control-regex
  return n.length > 0 && [...n].length <= 64 && !/[\u0000-\u001f\u007f-\u009f]/.test(n);
}

/** Catalogue split for the checklist (admin group only when non-empty). */
export function groupScopes(list: readonly ScopeInfo[]): { user: ScopeInfo[]; admin: ScopeInfo[] } {
  return { user: list.filter((s) => s.level === "user"), admin: list.filter((s) => s.level === "admin") };
}

/** "2026-12-31" → end of that local day (ms), or null when malformed. */
export function endOfLocalDay(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
  if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
  return d.getTime();
}

/** Expiry part of the creation body, or an error key for the date field. */
export function expiryBody(choice: ExpiryChoice, date: string, now: number): { expiresInDays: number } | { expiresAt: number } | Record<string, never> | { error: "date_invalid" | "date_past" | "date_far" } {
  if (choice === "never") return {};
  if (choice !== "date") return { expiresInDays: Number(choice) };
  const at = endOfLocalDay(date);
  if (at === null) return { error: "date_invalid" };
  if (at <= now) return { error: "date_past" };
  if (at > now + MAX_DAYS * DAY) return { error: "date_far" };
  return { expiresAt: at };
}

/** `YYYY-MM-DD` of a local date (min/max of the date input). */
export function isoDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export type TokenState = "active" | "soon" | "expired";

export function tokenState(t: Pick<ApiToken, "expires_at" | "expired">, now: number): TokenState {
  if (t.expired || (t.expires_at !== null && t.expires_at <= now)) return "expired";
  if (t.expires_at !== null && t.expires_at - now <= SOON_DAYS * DAY) return "soon";
  return "active";
}

/** Newest first, expired ones last. */
export function sortTokens(list: readonly ApiToken[], now: number): ApiToken[] {
  const rank = (t: ApiToken) => (tokenState(t, now) === "expired" ? 1 : 0);
  return [...list].sort((a, b) => rank(a) - rank(b) || b.created_at - a.created_at || a.id.localeCompare(b.id));
}

/** Label of a scope id in `lang` (the id itself when unknown). */
export function scopeLabel(id: string, catalogue: readonly ScopeInfo[], lang: "fr" | "en"): string {
  return catalogue.find((s) => s.id === id)?.label[lang] ?? id;
}

/** A read-only GET each scope allows, in order of preference. */
const TRY: ReadonlyArray<[string, string]> = [
  ["account:read", "/api/auth/verify"],
  ["vms:read", "/api/vms"],
  ["containers:read", "/api/containers"],
  ["admin:users", "/api/users"],
  ["admin:audit", "/api/audit?limit=20"],
  ["admin:host", "/api/host/stats"],
  ["admin:isos", "/api/isos"],
  ["admin:networks", "/api/networks"],
  ["admin:nodes", "/api/hypervisors"],
  ["admin:public-ips", "/api/public-ips"],
];

/** First call to try with a new token, using a GET its scopes allow
 * (shell-safe: the token is `[a-z0-9_]`, the URL is quoted). */
export function curlExample(origin: string, token: string, scopes: readonly string[]): string {
  const path = TRY.find(([s]) => scopes.includes(s))?.[1] ?? "/api/auth/verify";
  return `curl -H "Authorization: Bearer ${token}" '${origin}${path}'`;
}
