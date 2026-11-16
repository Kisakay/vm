/** Pure formatting / metric helpers (no DOM, no i18n import → unit-testable). */

/**
 * vCPU usage in % from two cumulative `cpu.time` samples (nanoseconds).
 * 100 % = every vCPU busy for the whole interval. Clamped to [0, 100];
 * null when the interval is unusable (first sample, clock going back…).
 */
export function cpuPercent(prevNs: number, curNs: number, dtSec: number, vcpus: number): number | null {
  if (!(dtSec > 0) || !Number.isFinite(prevNs) || !Number.isFinite(curNs)) return null;
  const busySec = (curNs - prevNs) / 1e9;
  const pct = (busySec / dtSec / Math.max(1, vcpus || 1)) * 100;
  if (!Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, pct));
}

export type UnitLang = "fr" | "en";

/** Throughput split into value + unit. `bits`: input in kbit/s, else in KiB/s. */
export function rateParts(v: number, bits: boolean, lang: UnitLang): { n: string; u: string } {
  const x = Number.isFinite(v) && v > 0 ? v : 0;
  if (bits) {
    if (x >= 1e6) return { n: (x / 1e6).toFixed(1), u: "Gbit/s" };
    if (x >= 1000) return { n: (x / 1000).toFixed(1), u: "Mbit/s" };
    return { n: x.toFixed(0), u: "kbit/s" };
  }
  const u = lang === "fr" ? ["KiB/s", "MiB/s", "GiB/s"] : ["KiB/s", "MiB/s", "GiB/s"];
  if (x >= 1024 * 1024) return { n: (x / 1024 / 1024).toFixed(1), u: u[2] };
  if (x >= 1024) return { n: (x / 1024).toFixed(1), u: u[1] };
  return { n: x.toFixed(0), u: u[0] };
}

/** Plain-text rate (chart axes, SVG <title>: never markup). */
export function rateText(v: number, bits: boolean, lang: UnitLang): string {
  const p = rateParts(v, bits, lang);
  return p.n + " " + p.u;
}

/** Rate with the unit in <small> (big value tiles). */
export function rateHtml(v: number, bits: boolean, lang: UnitLang): string {
  const p = rateParts(v, bits, lang);
  return p.n + " <small>" + p.u + "</small>";
}

/**
 * VNC/SPICE display number shown in badges (":0" = port 5900).
 * libvirt reports port -1 for an autoport display of a stopped VM:
 * no number then (was rendered ":-5901").
 */
export function displayLabel(g: { type: string; port: number } | null | undefined): string {
  if (!g || !g.type || g.type === "?") return "";
  const n = Number(g.port);
  return Number.isInteger(n) && n >= 5900 ? g.type + " :" + (n - 5900) : g.type;
}

export type VmStateKind = "run" | "pause" | "busy" | "crash" | "off";

/** libvirt domain state ("running", "shut off", "in shutdown", "paused"…) → badge kind. */
export function vmStateKind(state: string | null | undefined): VmStateKind {
  const s = String(state || "").toLowerCase();
  if (/crash/.test(s)) return "crash";
  if (/in shutdown|shutting/.test(s)) return "busy";
  if (/paus|pmsuspend|suspend/.test(s)) return "pause";
  if (/running|idle|blocked/.test(s)) return "run";
  return "off";
}

/** ISO-8601 timestamp (UTC "Z" from the backend) → local "YYYY-MM-DD HH:MM:SS". */
export function localStamp(iso: string | undefined | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).replace("T", " ").slice(0, 19);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds())
  );
}

/** JSON array from storage, tolerant of corruption (non-array / invalid JSON → []). */
export function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}
