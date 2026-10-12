import type { Theme } from "./types.js";

/** Persisted light/dark theme (data-theme attribute, CSS variables). */

export function theme(): Theme {
  try {
    const v = localStorage.getItem("vm_theme");
    return v === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function setTheme(t: Theme): void {
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem("vm_theme", t);
  } catch {
    /* storage unavailable */
  }
  const b = document.getElementById("theme-btn");
  if (b) b.innerHTML = '<svg class="ic"><use href="#i-' + (t === "dark" ? "sun" : "moon") + '"/></svg>';
}

export function toggleTheme(): void {
  setTheme(theme() === "dark" ? "light" : "dark");
}

export function initTheme(): void {
  setTheme(theme());
}

/* ----- Custom accent + background (persisted, applied on top of the theme) ----- */

export interface AccentPreset {
  id: string;
  /** null = theme default (monochrome). */
  color: string | null;
}

export const ACCENTS: AccentPreset[] = [
  { id: "default", color: null },
  { id: "sky", color: "#38bdf8" },
  { id: "mint", color: "#34d399" },
  { id: "violet", color: "#a78bfa" },
  { id: "amber", color: "#fbbf24" },
  { id: "rose", color: "#fb7185" },
];

export interface BgPreset {
  id: string;
  /** null = theme backgrounds. Otherwise a full set (backgrounds + texts) consistent on its own. */
  vars: Record<string, string> | null;
}

export const BGS: BgPreset[] = [
  { id: "default", vars: null },
  {
    id: "night",
    vars: {
      "--bg": "#080d16",
      "--bg2": "#0b1220",
      "--card": "#0e1626",
      "--border": "#1e293b",
      "--border-soft": "#141d2e",
      "--txt": "#e8eef7",
      "--mut": "#93a3bb",
      "--faint": "#5b6b84",
      "--hover": "#101828",
      "--hover2": "#16202f",
    },
  },
  {
    id: "forest",
    vars: {
      "--bg": "#070d0b",
      "--bg2": "#0a1411",
      "--card": "#0e1a15",
      "--border": "#1d2f27",
      "--border-soft": "#122019",
      "--txt": "#e6f2ea",
      "--mut": "#8fae9c",
      "--faint": "#57705f",
      "--hover": "#0e1a15",
      "--hover2": "#14231c",
    },
  },
];

/** Readable ink (black/white) for a hex color. Pure, tested. */
export function inkFor(hex: string): string {
  const m = hex.replace("#", "");
  const full = m.length === 3 ? m.split("").map((c) => c + c).join("") : m;
  const n = parseInt(full.slice(0, 6), 16);
  if (!Number.isFinite(n)) return "#fafafa";
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.55 ? "#09090b" : "#fafafa";
}

export function accent(): string | null {
  try {
    return localStorage.getItem("vm_accent");
  } catch {
    return null;
  }
}

export function setAccent(hex: string | null): void {
  const root = document.documentElement;
  if (!hex) {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-txt");
  } else {
    root.style.setProperty("--accent", hex);
    root.style.setProperty("--accent-txt", inkFor(hex));
  }
  try {
    if (hex) localStorage.setItem("vm_accent", hex);
    else localStorage.removeItem("vm_accent");
  } catch {
    /* storage unavailable */
  }
  persistThemeVars();
}

/** Mixes two hex colors (#rrggbb): w = share of a (0..1). Pure, tested. */
export function mixHex(a: string, b: string, w: number): string {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return a;
  const m = (x: number, y: number) => Math.round(x * w + y * (1 - w));
  return rgbToHex(m(pa[0], pb[0]), m(pa[1], pb[1]), m(pa[2], pb[2]));
}

function parseHex(hex: string): [number, number, number] | null {
  const m = hex.replace("#", "");
  const full = m.length === 3 ? m.split("").map((c) => c + c).join("") : m;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
  return "#" + h(r) + h(g) + h(b);
}

/** --- Custom color (popover, no OS dialog): pure conversions, tested --- */

export interface HSV {
  h: number;
  s: number;
  v: number;
}

export function hexToHsv(hex: string): HSV | null {
  const m = hex.replace("#", "");
  const full = m.length === 3 ? m.split("").map((c) => c + c).join("") : m;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
  const n = parseInt(full, 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  let h = 0;
  if (d !== 0) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h: Math.round(h), s: Math.round((mx === 0 ? 0 : d / mx) * 100), v: Math.round(mx * 100) };
}

export function hsvToHex(h: number, s: number, v: number): string {
  h = ((Math.round(h) % 360) + 360) % 360;
  s = Math.max(0, Math.min(100, Math.round(s))) / 100;
  v = Math.max(0, Math.min(100, Math.round(v))) / 100;
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return rgbToHex(Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255));
}
/** Full set derived from a free background (consistent texts + hovers). Pure, tested. */
export function deriveBg(hex: string): Record<string, string> | null {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
  const ink = inkFor(hex);
  return {
    "--bg": hex,
    "--bg2": mixHex(ink, hex, 0.04),
    "--card": mixHex(ink, hex, 0.07),
    "--border": mixHex(ink, hex, 0.16),
    "--border-soft": mixHex(ink, hex, 0.09),
    "--txt": ink,
    "--mut": mixHex(ink, hex, 0.62),
    "--faint": mixHex(ink, hex, 0.42),
    "--hover": mixHex(ink, hex, 0.09),
    "--hover2": mixHex(ink, hex, 0.13),
  };
}

export function bgPreset(): string {
  try {
    return localStorage.getItem("vm_bg") || "default";
  } catch {
    return "default";
  }
}

export function bgCustom(): string | null {
  try {
    const v = localStorage.getItem("vm_bg_custom");
    return v && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function setBg(id: string): void {
  const root = document.documentElement;
  for (const b of BGS) {
    if (!b.vars) continue;
    for (const k of Object.keys(b.vars)) root.style.removeProperty(k);
  }
  const p = BGS.find((b) => b.id === id);
  if (p && p.id !== "custom" && p.vars) {
    for (const [k, v] of Object.entries(p.vars)) root.style.setProperty(k, v);
  }
  try {
    if (p && p.id !== "custom" && p.vars) localStorage.setItem("vm_bg", id);
    else if (id !== "custom") localStorage.removeItem("vm_bg");
    else localStorage.setItem("vm_bg", "custom");
  } catch {
    /* storage unavailable */
  }
  persistThemeVars();
}

/** Free background: derives the palette from a hex, persists. */
export function setBgCustom(hex: string): void {
  const vars = deriveBg(hex);
  if (!vars) return;
  const root = document.documentElement;
  for (const b of BGS) {
    if (!b.vars) continue;
    for (const k of Object.keys(b.vars)) root.style.removeProperty(k);
  }
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  try {
    localStorage.setItem("vm_bg", "custom");
    localStorage.setItem("vm_bg_custom", hex);
  } catch {
    /* storage unavailable */
  }
  persistThemeVars();
}

/** Snapshot of the overrides (accent + background) for pre-paint application (inline head). */
function persistThemeVars(): void {
  try {
    const vars: Record<string, string> = {};
    const a = accent();
    if (a) {
      vars["--accent"] = a;
      vars["--accent-txt"] = inkFor(a);
    }
    const bg = bgPreset();
    if (bg === "custom") {
      const hex = bgCustom();
      const d = hex ? deriveBg(hex) : null;
      if (d) Object.assign(vars, d);
    } else {
      const p = BGS.find((b) => b.id === bg);
      if (p?.vars) Object.assign(vars, p.vars);
    }
    if (Object.keys(vars).length) localStorage.setItem("vm_theme_vars", JSON.stringify(vars));
    else localStorage.removeItem("vm_theme_vars");
  } catch {
    /* storage unavailable */
  }
}
export function initCustomTheme(): void {
  setAccent(accent());
  const bg = bgPreset();
  if (bg === "custom") {
    const hex = bgCustom();
    if (hex) setBgCustom(hex);
  } else if (bg !== "default") {
    setBg(bg);
  }
}
