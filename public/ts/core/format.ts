/**
 * Pure formatters (no DOM, no global state → unit-tested in format.test.ts).
 * Views call the bound versions exported by i18n.ts (`fmt.bytes(n)` …),
 * which pass the current language.
 */
export type Lang = "fr" | "en";

const LOCALE: Record<Lang, string> = { fr: "fr-FR", en: "en-GB" };

export function locale(lang: Lang): string {
  return LOCALE[lang];
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** `used / total` in % (0–100), null when the total is unknown. */
export function pctOf(used: number, total: number): number | null {
  if (!(total > 0) || !Number.isFinite(used)) return null;
  return clamp((used / total) * 100, 0, 100);
}

export function fmtNumber(n: number, lang: Lang, digits = 0): string {
  return new Intl.NumberFormat(LOCALE[lang], { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(Number.isFinite(n) ? n : 0);
}

/** 37.4 → "37 %" (fr, narrow no-break space) / "37%" (en). */
export function fmtPct(pct: number, lang: Lang, digits = 0): string {
  return new Intl.NumberFormat(LOCALE[lang], { style: "percent", maximumFractionDigits: digits }).format((Number.isFinite(pct) ? pct : 0) / 100);
}

const BYTE_UNITS: Record<Lang, string[]> = {
  fr: ["B", "KiB", "MiB", "GiB", "TiB", "PiB"],
  en: ["B", "KiB", "MiB", "GiB", "TiB", "PiB"],
};

/** Binary units (what libvirt and Incus report): 1536 → "1.5 KiB" / "1.5 KiB". */
export function fmtBytes(bytes: number, lang: Lang, digits = 1): string {
  let v = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let i = 0;
  const u = BYTE_UNITS[lang];
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return fmtNumber(v, lang, i === 0 ? 0 : digits) + " " + u[i];
}

/** Both sides of a "used / total" readout in the unit of the total: "3.2 / 8 GiB". */
export function fmtBytesPair(used: number, total: number, lang: Lang): string {
  const u = BYTE_UNITS[lang];
  let i = 0;
  let t = total > 0 ? total : used;
  while (t >= 1024 && i < u.length - 1) {
    t /= 1024;
    i++;
  }
  const div = Math.pow(1024, i);
  return fmtNumber(used / div, lang, 1) + " / " + fmtNumber(total / div, lang, 1) + " " + u[i];
}

/** Network throughput, input in kbit/s. */
export function fmtRate(kbits: number, lang: Lang): string {
  const x = Number.isFinite(kbits) && kbits > 0 ? kbits : 0;
  if (x >= 1e6) return fmtNumber(x / 1e6, lang, 1) + " Gbit/s";
  if (x >= 1000) return fmtNumber(x / 1000, lang, 1) + " Mbit/s";
  return fmtNumber(x, lang, 0) + " kbit/s";
}

/** Uptime-style duration: 93784 s → "1 j 2 h" / "1 d 2 h". */
export function fmtDuration(sec: number, lang: Lang): string {
  const s = Math.max(0, Math.round(Number.isFinite(sec) ? sec : 0));
  const d = Math.floor(s / 86400);
  const hh = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const dU = lang === "fr" ? "j" : "d";
  if (d > 0) return d + " " + dU + (hh ? " " + hh + " h" : "");
  if (hh > 0) return hh + " h" + (m ? " " + m + " min" : "");
  if (m > 0) return m + " min";
  return s + " s";
}

/** "3 minutes ago" / "il y a 3 minutes" (Intl.RelativeTimeFormat). */
export function fmtAgo(thenMs: number, nowMs: number, lang: Lang): string {
  const rtf = new Intl.RelativeTimeFormat(LOCALE[lang], { numeric: "auto" });
  const s = Math.round((thenMs - nowMs) / 1000);
  const a = Math.abs(s);
  if (a < 45) return rtf.format(s, "second");
  if (a < 2700) return rtf.format(Math.round(s / 60), "minute");
  if (a < 64800) return rtf.format(Math.round(s / 3600), "hour");
  return rtf.format(Math.round(s / 86400), "day");
}

/** ISO date → localised short date + time ("17/11/2026 14:05"). */
export function fmtDateTime(iso: string | number | null | undefined, lang: Lang): string {
  if (iso === null || iso === undefined || iso === "") return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat(LOCALE[lang], { dateStyle: "short", timeStyle: "short" }).format(d);
}

/** ISO date → localised date only. */
export function fmtDate(iso: string | number | null | undefined, lang: Lang): string {
  if (iso === null || iso === undefined || iso === "") return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat(LOCALE[lang], { dateStyle: "medium" }).format(d);
}

export interface MeterState {
  /** Number of lit segments (0…count). */
  lit: number;
  /** Index of the first "hot" (fault-coloured) segment. */
  hotFrom: number;
  /** Highest lit level: "off" (nothing lit / unknown), "ok", "hot". */
  level: "off" | "ok" | "hot";
}

/**
 * Segmented bargraph maths (VU-meter): `pct` (0–100, null = unknown) over
 * `count` segments; segments past `hotAt` % light in the fault colour.
 * Any non-zero load lights at least one segment (a busy machine never
 * looks idle); rounding is to the nearest segment otherwise.
 */
export function meterSegments(pct: number | null, count: number, hotAt = 85): MeterState {
  const n = Math.max(1, Math.floor(count));
  const hotFrom = Math.min(n, Math.ceil((clamp(hotAt, 0, 100) / 100) * n));
  if (pct === null || !Number.isFinite(pct)) return { lit: 0, hotFrom, level: "off" };
  const p = clamp(pct, 0, 100);
  let lit = Math.round((p / 100) * n);
  if (p > 0 && lit === 0) lit = 1;
  return { lit, hotFrom, level: lit === 0 ? "off" : lit > hotFrom ? "hot" : "ok" };
}

/** JSON array from storage, tolerant of corruption. */
export function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}
