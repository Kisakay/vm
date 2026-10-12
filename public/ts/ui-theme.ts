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
}

export function bgPreset(): string {
  try {
    return localStorage.getItem("vm_bg") || "default";
  } catch {
    return "default";
  }
}

export function setBg(id: string): void {
  const root = document.documentElement;
  for (const b of BGS) {
    if (!b.vars) continue;
    for (const k of Object.keys(b.vars)) root.style.removeProperty(k);
  }
  const p = BGS.find((b) => b.id === id);
  if (p?.vars) {
    for (const [k, v] of Object.entries(p.vars)) root.style.setProperty(k, v);
  }
  try {
    if (p?.vars) localStorage.setItem("vm_bg", id);
    else localStorage.removeItem("vm_bg");
  } catch {
    /* storage unavailable */
  }
}

/** To call at boot after initTheme (inline overrides win over the theme). */
export function initCustomTheme(): void {
  setAccent(accent());
  if (bgPreset() !== "default") setBg(bgPreset());
}
