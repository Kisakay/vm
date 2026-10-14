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
