import { describe, expect, test } from "bun:test";
import { curlExample, endOfLocalDay, expiryBody, groupScopes, isoDay, scopeLabel, sortTokens, tokenState, validTokenName, type ApiToken, type ScopeInfo } from "./tokens-logic.js";

const DAY = 86_400_000;
const sc = (id: string, level: "user" | "admin"): ScopeInfo => ({ id, level, label: { fr: "fr " + id, en: "en " + id }, description: { fr: "", en: "" } });
const tok = (id: string, created: number, expires: number | null, expired = false): ApiToken => ({
  id,
  name: id,
  prefix: "kvm_pat_" + id,
  scopes: [],
  created_at: created,
  last_used_at: null,
  last_used_ip: "",
  expires_at: expires,
  expired,
});

describe("token name (mirror of routes/tokens.rs)", () => {
  test("1-64 characters, no control character", () => {
    expect(validTokenName("ci")).toBe(true);
    expect(validTokenName("  ")).toBe(false);
    expect(validTokenName("x".repeat(64))).toBe(true);
    expect(validTokenName("x".repeat(65))).toBe(false);
    expect(validTokenName("\u00e9".repeat(64))).toBe(true);
    expect(validTokenName("a\nb")).toBe(false);
  });
});

describe("scope catalogue", () => {
  test("grouped by level, labels per language", () => {
    const list = [sc("vms:read", "user"), sc("admin:vms", "admin"), sc("vms:power", "user")];
    const g = groupScopes(list);
    expect(g.user.map((s) => s.id)).toEqual(["vms:read", "vms:power"]);
    expect(g.admin.map((s) => s.id)).toEqual(["admin:vms"]);
    expect(groupScopes([sc("vms:read", "user")]).admin).toEqual([]);
    expect(scopeLabel("vms:read", list, "fr")).toBe("fr vms:read");
    expect(scopeLabel("gone:x", list, "en")).toBe("gone:x");
  });
});

describe("expiry", () => {
  const now = new Date(2026, 10, 18, 12, 0, 0).getTime();

  test("presets and no expiry", () => {
    expect(expiryBody("30", "", now)).toEqual({ expiresInDays: 30 });
    expect(expiryBody("365", "", now)).toEqual({ expiresInDays: 365 });
    expect(expiryBody("never", "", now)).toEqual({});
  });

  test("custom date = end of that local day, future, at most 10 years", () => {
    expect(expiryBody("date", "2026-12-31", now)).toEqual({ expiresAt: new Date(2026, 11, 31, 23, 59, 59, 999).getTime() });
    // Today still works (end of day is in the future).
    expect("expiresAt" in expiryBody("date", "2026-11-18", now)).toBe(true);
    expect(expiryBody("date", "2026-11-17", now)).toEqual({ error: "date_past" });
    expect(expiryBody("date", "2040-01-01", now)).toEqual({ error: "date_far" });
    expect(expiryBody("date", "", now)).toEqual({ error: "date_invalid" });
    expect(expiryBody("date", "2026-02-30", now)).toEqual({ error: "date_invalid" });
  });

  test("date helpers round-trip", () => {
    expect(isoDay(new Date(2027, 0, 5, 8).getTime())).toBe("2027-01-05");
    expect(endOfLocalDay("2027-01-05")).toBe(new Date(2027, 0, 5, 23, 59, 59, 999).getTime());
    expect(endOfLocalDay("05/01/2027")).toBeNull();
  });
});

describe("token list", () => {
  const now = 100 * DAY;
  test("state: active, expiring within 7 days, expired", () => {
    expect(tokenState(tok("a", 0, null), now)).toBe("active");
    expect(tokenState(tok("a", 0, now + 30 * DAY), now)).toBe("active");
    expect(tokenState(tok("a", 0, now + 2 * DAY), now)).toBe("soon");
    expect(tokenState(tok("a", 0, now - 1), now)).toBe("expired");
    expect(tokenState(tok("a", 0, now + DAY, true), now)).toBe("expired");
  });

  test("newest first, expired last", () => {
    const list = [tok("old", 1, null), tok("dead", 9, now - 1), tok("new", 5, null)];
    expect(sortTokens(list, now).map((t) => t.id)).toEqual(["new", "old", "dead"]);
  });
});

describe("curl example", () => {
  test("uses a GET the token's scopes allow", () => {
    const tk = "kvm_pat_0123abcd_" + "a".repeat(64);
    expect(curlExample("https://vm.ex", tk, ["account:read", "vms:read"])).toBe(`curl -H "Authorization: Bearer ${tk}" 'https://vm.ex/api/auth/verify'`);
    expect(curlExample("https://vm.ex", tk, ["vms:power", "vms:read"])).toContain("'https://vm.ex/api/vms'");
    expect(curlExample("https://vm.ex", tk, ["admin:audit"])).toContain("/api/audit?limit=20");
    expect(curlExample("https://vm.ex", tk, ["vms:console"])).toContain("/api/auth/verify");
  });
});
