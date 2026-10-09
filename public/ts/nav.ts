import type { RouteName } from "./types.js";

/** Hash navigation + re-render point (wired by router.ts, without a cycle). */

export interface ParsedRoute {
  name: RouteName | string;
  param: string | null;
}

export function parseHash(): ParsedRoute {
  const h = (location.hash || "#/dashboard").replace(/^#\/?/, "");
  const parts = h.split("/");
  return {
    name: parts[0] || "dashboard",
    param: parts[1] ? decodeURIComponent(parts.slice(1).join("/")) : null,
  };
}

export function go(h: string): void {
  if (location.hash === h) renderCurrent();
  else location.hash = h;
}

let renderer: () => void = () => {};

export function setRenderer(fn: () => void): void {
  renderer = fn;
}

/** Re-renders the current view (the router decides soft vs full). */
export function renderCurrent(): void {
  renderer();
}
