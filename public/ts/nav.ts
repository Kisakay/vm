import type { RouteName } from "./types.js";

/** Hash navigation + re-render entry point (wired by router.ts, no cycle). */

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

// View generation: bumped on every full route render. Async view code
// captures `viewAlive()` before awaiting and checks it afterwards, so a late
// response never paints (or subscribes) over the view the user moved to.
let viewSeq = 0;

export function bumpView(): number {
  return ++viewSeq;
}

/** Returns a predicate that stays true while the current view is displayed. */
export function viewAlive(): () => boolean {
  const id = viewSeq;
  return () => id === viewSeq;
}

export function setRenderer(fn: () => void): void {
  renderer = fn;
}

/** Re-renders the current view (the router decides soft vs full). */
export function renderCurrent(): void {
  renderer();
}
