/**
 * Theme: auto (follows the OS) / light ("mist") / dark, plus an accent
 * preset. Applied as `data-theme` / `data-accent` on <html>; the inline
 * bootstrap script of index.html applies the same keys before first paint.
 */
import { signal, computed, effect } from "../core/signal.js";
import { persisted, oneOf } from "../core/storage.js";
import type { Key } from "../core/i18n.js";

export type ThemePref = "auto" | "light" | "dark";
export const THEMES: readonly ThemePref[] = ["auto", "light", "dark"];
export const THEME_LABEL: Record<ThemePref, Key> = { auto: "theme_auto", light: "theme_light", dark: "theme_dark" };

export type Accent = "amber" | "heather" | "sand";
export const ACCENTS: readonly Accent[] = ["amber", "heather", "sand"];
export const ACCENT_LABEL: Record<Accent, Key> = { amber: "accent_amber", heather: "accent_heather", sand: "accent_sand" };

export const themePref = persisted<ThemePref>("vm_theme", "auto", oneOf(THEMES));
export const accent = persisted<Accent>("vm_accent_v3", "amber", oneOf(ACCENTS));

const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;
const osLight = signal(!!mq?.matches);
mq?.addEventListener("change", () => osLight.set(mq.matches));

export const theme = computed<"light" | "dark">(() => (themePref() === "auto" ? (osLight() ? "light" : "dark") : themePref() === "light" ? "light" : "dark"));

export function cycleTheme(): void {
  const i = THEMES.indexOf(themePref.peek());
  themePref.set(THEMES[(i + 1) % THEMES.length]);
}

export function initTheme(): void {
  effect(() => {
    const d = document.documentElement;
    d.dataset.theme = theme();
    d.dataset.accent = accent();
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }
    meta.content = theme() === "light" ? "#EEF2F4" : "#1E2A33";
  });
}
