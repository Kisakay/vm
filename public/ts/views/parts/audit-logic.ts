/**
 * Pure rules of #/audit (tested in audit-logic.test.ts): filters (action,
 * target, free text, local date range), distinct actions, failure tone,
 * paging.
 */
import type { AuditEntry } from "../../core/types.js";

export interface AuditFilter {
  action: string;
  target: string;
  q: string;
  /** Local dates "YYYY-MM-DD" (inclusive), "" = open. */
  from: string;
  to: string;
}

export const NO_FILTER: AuditFilter = { action: "", target: "", q: "", from: "", to: "" };

/** Local midnight of a "YYYY-MM-DD" date (ms), null when invalid/empty. */
export function localDay(s: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function timeOf(e: AuditEntry): number | null {
  if (!e.t) return null;
  const v = Date.parse(e.t);
  return Number.isNaN(v) ? null : v;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export function filterAudit(entries: readonly AuditEntry[], f: AuditFilter): AuditEntry[] {
  const from = localDay(f.from);
  const toDay = localDay(f.to);
  const to = toDay === null ? null : toDay + 86_400_000; // end of that local day
  const q = fold(f.q.trim());
  const target = fold(f.target.trim());
  return entries.filter((e) => {
    if (e.raw !== undefined && e.action === undefined) {
      // Unparsable line: only the free text can match it.
      return !f.action && !target && from === null && to === null && (!q || fold(e.raw).includes(q));
    }
    if (f.action && e.action !== f.action) return false;
    if (target && !fold(e.target || "").includes(target)) return false;
    if (from !== null || to !== null) {
      const t = timeOf(e);
      if (t === null) return false;
      if (from !== null && t < from) return false;
      if (to !== null && t >= to) return false;
    }
    if (q && !fold([e.action, e.target, e.detail, e.ip].filter(Boolean).join(" ")).includes(q)) return false;
    return true;
  });
}

export function auditActions(entries: readonly AuditEntry[]): string[] {
  return [...new Set(entries.map((e) => e.action).filter((a): a is string => !!a))].sort();
}

/** Failed / refused operation (red marker), from the detail wording. */
export function isFailure(e: AuditEntry): boolean {
  return /\b(fail(ed|ure)?|denied|invalid|refused|error|cannot|not sent)\b/i.test(e.detail || "");
}

export function pageCount(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / size));
}

export function pageOf<T>(list: readonly T[], page: number, size: number): T[] {
  const p = Math.min(Math.max(0, page), pageCount(list.length, size) - 1);
  return list.slice(p * size, p * size + size);
}
