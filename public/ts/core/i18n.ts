/**
 * i18n: FR / EN with full parity.
 *
 *   t("nav_machines")                        → "Machines"
 *   t("toast_vm_start", { name: "web" })     → "web started"
 *   fmt.bytes(1536)                           → "1.5 KiB"
 *
 * Keys are typed (`Key = keyof typeof fr`): a missing key or a key absent
 * from en.ts is a compile error, and `server/tests/check_front.rs`
 * re-checks parity and usage. Write keys as string literals so the check
 * can see them (`t("nav_machines")`, never `t(prefix + kind)`).
 *
 * `lang` is a signal: reactive text (`() => t("nav_machines")`) updates on switch;
 * views are re-mounted by the shell anyway.
 */
import { fr } from "../i18n/fr.js";
import { en } from "../i18n/en.js";
import { signal } from "./signal.js";
import { getItem, setItem } from "./storage.js";
import * as F from "./format.js";
import type { Lang } from "./format.js";

export type { Lang } from "./format.js";
export type Key = keyof typeof fr;

const DICTS: Record<Lang, Record<Key, string>> = { fr, en };

function detect(): Lang {
  const saved = getItem("vm_lang");
  if (saved === "fr" || saved === "en") return saved;
  const nav = typeof navigator !== "undefined" ? (navigator.language || "") : "";
  return nav.toLowerCase().startsWith("fr") ? "fr" : "en";
}

export const lang = signal<Lang>(detect());

export function setLang(l: Lang): void {
  setItem("vm_lang", l);
  lang.set(l);
  if (typeof document !== "undefined") document.documentElement.lang = l;
}

/** `{name}` placeholders are replaced by `vars` (values are plain text). */
export function interpolate(s: string, vars?: Record<string, string | number>): string {
  if (!vars) return s;
  return s.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export function t(key: Key, vars?: Record<string, string | number>): string {
  const s = DICTS[lang()][key] ?? DICTS.fr[key] ?? key;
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

/** Both dictionaries (parity test). */
export const dictionaries = DICTS;
