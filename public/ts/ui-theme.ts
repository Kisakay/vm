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
