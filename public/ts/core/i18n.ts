/**
 * i18n: English strings, looked up by typed key.
 *
 *   t("nav_machines")                        → "Machines"
 *   t("toast_vm_start", { name: "web" })     → "web started"
 *   fmt.bytes(1536)                           → "1.5 KiB"
 *
 * Keys are typed (`Key = keyof typeof en`): an unknown key is a compile
 * error, and `server/tests/check_front.rs` re-checks usage. Write keys as string literals so the check
 * can see them (`t("nav_machines")`, never `t(prefix + kind)`).
 *
 * `lang` stays a signal so formatters and reactive text keep one code path.
 */
import { en } from "../i18n/en.js";
import { signal } from "./signal.js";
import * as F from "./format.js";
import type { Lang } from "./format.js";

export type { Lang } from "./format.js";
export type Key = keyof typeof en;

const DICTS: Record<Lang, Record<Key, string>> = { en };

export const lang = signal<Lang>("en");

/** `{name}` placeholders are replaced by `vars` (values are plain text). */
export function interpolate(s: string, vars?: Record<string, string | number>): string {
  if (!vars) return s;
  return s.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export function t(key: Key, vars?: Record<string, string | number>): string {
  const s = DICTS[lang()][key] ?? key;
  return interpolate(s, vars);
}

/** Plural helper: `tn(n, "rack_count_one", "rack_count_many")` with `{n}` filled. */
export function tn(n: number, one: Key, many: Key, vars: Record<string, string | number> = {}): string {
  return t(n === 1 ? one : many, { n, ...vars });
}

/** Formatters bound to the current language (see format.ts). */
export const fmt = {
  num: (n: number, digits = 0) => F.fmtNumber(n, lang(), digits),
  pct: (n: number, digits = 0) => F.fmtPct(n, lang(), digits),
  bytes: (n: number, digits = 1) => F.fmtBytes(n, lang(), digits),
  mib: (n: number) => F.fmtBytes(n * 1048576, lang()),
  bytesPair: (used: number, total: number) => F.fmtBytesPair(used, total, lang()),
  rate: (kbits: number) => F.fmtRate(kbits, lang()),
  duration: (sec: number) => F.fmtDuration(sec, lang()),
  ago: (ms: number) => F.fmtAgo(ms, Date.now(), lang()),
  dateTime: (v: string | number | null | undefined) => F.fmtDateTime(v, lang()),
  date: (v: string | number | null | undefined) => F.fmtDate(v, lang()),
};

/** Dictionaries by language (tests). */
export const dictionaries = DICTS;
