/** Pure DOM + format helpers (no dependencies). */

/** Gets an element that MUST exist (otherwise a bug → explicit error). */
export function $(s: string): HTMLElement {
  const el = document.querySelector(s);
  if (!el) throw new Error("missing element: " + s);
  return el as HTMLElement;
}

export function $all(s: string): HTMLElement[] {
  return Array.from(document.querySelectorAll(s)) as HTMLElement[];
}

export function input(id: string): HTMLInputElement {
  const el = document.getElementById(id);
  if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLSelectElement)) {
    throw new Error("missing input: " + id);
  }
  return el as HTMLInputElement;
}

/** Inlined Lucide icon (sprite present in index.html). */
export function ic(n: string): string {
  return '<svg class="ic"><use href="#i-' + n + '"/></svg>';
}

export function esc(s: unknown): string {
  return String(s === undefined || s === null ? "" : s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string
  );
}

/** Stable avatar colour derived from an account email/name. */
export function avatarColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return "hsl(" + (h % 360) + " 55% 45%)";
}

/**
 * Account avatar (always rendered): uploaded photo when the account has one,
 * deterministic coloured initial placeholder otherwise. Keeps every account
 * visually identified in lists/nav instead of showing a blank slot.
 */
export function acctAvatar(
  u: { id?: string; email?: string; first_name?: string; last_name?: string; avatar?: string },
  size = 28,
  cls = "",
  id = ""
): string {
  const label = ((u.first_name ?? "") + " " + (u.last_name ?? "")).trim() || u.email || "?";
  const initial = (label.match(/[A-Za-z0-9]/) || ["?"])[0].toUpperCase();
  const img =
    u.avatar && u.id
      ? '<img src="/api/avatar/' + encodeURIComponent(u.id) + '" alt="" loading="lazy" onerror="this.remove()">'
      : "";
  return (
    '<span class="acct-av' +
    (cls ? " " + cls : "") +
    '"' +
    (id ? ' id="' + esc(id) + '"' : "") +
    ' title="' +
    esc(label) +
    '" style="width:' +
    size +
    "px;height:" +
    size +
    "px;font-size:" +
    Math.round(size * 0.42) +
    "px;--av:" +
    avatarColor(u.email || label) +
    '"><span class="acct-av-ini">' +
    esc(initial) +
    "</span>" +
    img +
    "</span>"
  );
}

export function mib(v: number): number {
  return Math.round(v / 1024);
}

function fmtUnits(b: number, units: string[], base: number): string {
  if (b === undefined || b === null) return "–";
  if (b < base) return b + " " + units[0];
  let i = 0;
  while (b >= base && i < units.length - 1) {
    b /= base;
    i++;
  }
  return Math.round(b * 10) / 10 + " " + units[i];
}

export function fmtSize(b: number): string {
  return fmtUnits(b, ["o", "Ko", "Mo", "Go", "To"], 1024);
}

export function fmtSizeEn(b: number): string {
  return fmtUnits(b, ["B", "KB", "MB", "GB", "TB"], 1024);
}

export function osIcon(family: string): string {
  return family === "windows" ? "app-window" : family === "linux" ? "terminal" : "monitor";
}

export function shortIso(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}
