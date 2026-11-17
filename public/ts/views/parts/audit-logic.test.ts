import { describe, expect, test } from "bun:test";
import type { AuditEntry } from "../../core/types.js";
import { auditActions, filterAudit, isFailure, localDay, NO_FILTER, pageCount, pageOf } from "./audit-logic.js";

const iso = (y: number, mo: number, d: number, h = 12) => new Date(y, mo - 1, d, h).toISOString();
const E: AuditEntry[] = [
  { t: iso(2026, 11, 17, 9), action: "user-create", target: "bob@ex.com", detail: "account created (role user)", ip: "10.0.0.2" },
  { t: iso(2026, 11, 16, 23), action: "vm-start", target: "web-prod", detail: "ok" },
  { t: iso(2026, 11, 15, 0), action: "smtp-test", target: "me@ex.com", detail: "failed: connection refused" },
  { raw: "not json at all" },
];

describe("audit filters", () => {
  test("no filter keeps everything", () => {
    expect(filterAudit(E, NO_FILTER).length).toBe(4);
  });

  test("action is exact, target is a substring", () => {
    expect(filterAudit(E, { ...NO_FILTER, action: "vm-start" }).map((e) => e.target)).toEqual(["web-prod"]);
    expect(filterAudit(E, { ...NO_FILTER, target: "EX.COM" }).length).toBe(2);
  });

  test("free text looks into action, target, detail, ip and raw lines", () => {
    expect(filterAudit(E, { ...NO_FILTER, q: "refused" }).length).toBe(1);
    expect(filterAudit(E, { ...NO_FILTER, q: "10.0.0" }).length).toBe(1);
    expect(filterAudit(E, { ...NO_FILTER, q: "json" }).length).toBe(1);
  });

  test("date range uses local days, inclusive", () => {
    expect(filterAudit(E, { ...NO_FILTER, from: "2026-11-16" }).map((e) => e.action)).toEqual(["user-create", "vm-start"]);
    expect(filterAudit(E, { ...NO_FILTER, to: "2026-11-16" }).map((e) => e.action)).toEqual(["vm-start", "smtp-test"]);
    expect(filterAudit(E, { ...NO_FILTER, from: "2026-11-15", to: "2026-11-15" }).map((e) => e.action)).toEqual(["smtp-test"]);
  });

  test("invalid dates are ignored", () => {
    expect(localDay("17/11/2026")).toBe(null);
    expect(filterAudit(E, { ...NO_FILTER, from: "nope" }).length).toBe(4);
  });

  test("distinct actions, sorted", () => {
    expect(auditActions(E)).toEqual(["smtp-test", "user-create", "vm-start"]);
  });

  test("failure wording", () => {
    expect(isFailure(E[2])).toBe(true);
    expect(isFailure(E[0])).toBe(false);
    expect(isFailure({ detail: "assignment mail not sent (SMTP down)" })).toBe(true);
  });
});

describe("paging", () => {
  const list = Array.from({ length: 120 }, (_, i) => i);
  test("count and slices", () => {
    expect(pageCount(0, 50)).toBe(1);
    expect(pageCount(120, 50)).toBe(3);
    expect(pageOf(list, 2, 50)).toEqual(list.slice(100));
    expect(pageOf(list, 9, 50)).toEqual(list.slice(100));
    expect(pageOf(list, -1, 50)).toEqual(list.slice(0, 50));
  });
});
