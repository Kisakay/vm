/**
 * Hash router.
 *
 *   const router = createRouter({ routes, outlet, guard, onRoute });
 *   router.start();
 *   navigate("#/vm/web");            // scroll to top, focus the page title
 *
 * - Routes are patterns (`/vm/:name`), views are lazy modules
 *   (`() => import("../views/detail.js")`) exporting `mount(root, ctx)`.
 * - Each navigation disposes the previous view's Scope (timers, sockets,
 *   listeners, effects, in-flight requests) before mounting the next.
 * - Guards run before loading: return a hash to redirect, or null.
 * - Back/forward restore the scroll position; `navigate()` scrolls to top.
 *
 * `parseHash` and `matchRoute` are pure (router.test.ts).
 */
import { Scope } from "./scope.js";

export interface ParsedHash {
  /** Path without the leading "#", always starting with "/" ("/vm/web"). */
  path: string;
  query: URLSearchParams;
}

export function parseHash(hash: string): ParsedHash {
  const raw = (hash || "").replace(/^#/, "");
  const qi = raw.indexOf("?");
  let path = qi === -1 ? raw : raw.slice(0, qi);
  const query = new URLSearchParams(qi === -1 ? "" : raw.slice(qi + 1));
  if (!path.startsWith("/")) path = "/" + path;
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return { path, query };
}

/** `/vm/:name` against `/vm/web%20prod` → `{ name: "web prod" }`, or null. */
export function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const ps = pattern.split("/").filter(Boolean);
  const xs = path.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    if (p.startsWith("*")) {
      params[p.slice(1) || "rest"] = xs.slice(i).map(safeDecode).join("/");
      return params;
    }
    if (i >= xs.length) return null;
    if (p.startsWith(":")) params[p.slice(1)] = safeDecode(xs[i]);
    else if (p !== xs[i]) return null;
  }
  return ps.length === xs.length ? params : null;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Builds `#/vm/web%20prod` from a pattern and params. */
export function hrefOf(pattern: string, params: Record<string, string> = {}): string {
  return "#" + pattern.replace(/:([a-zA-Z]+)/g, (_, k: string) => encodeURIComponent(params[k] ?? ""));
}

export interface ViewCtx {
  params: Record<string, string>;
  query: URLSearchParams;
  /** Disposed when the user leaves the view. */
  scope: Scope;
  route: RouteDef;
}

export interface ViewModule {
  /** Renders into `root` (already empty). May return a cleanup. */
  mount(root: HTMLElement, ctx: ViewCtx): void | (() => void) | Promise<void | (() => void)>;
}

export interface RouteDef {
  path: string;
  /** Rail item highlighted for this route. */
  nav?: string;
  load: () => Promise<ViewModule>;
  /** Extra guard for this route (after the global one). */
  guard?: (to: Resolved) => string | null;
}

export interface Resolved {
  route: RouteDef;
  params: Record<string, string>;
  query: URLSearchParams;
  path: string;
}

export function resolve(routes: readonly RouteDef[], hash: string): Resolved | null {
  const { path, query } = parseHash(hash);
  for (const route of routes) {
    const params = matchRoute(route.path, path);
    if (params) return { route, params, query, path };
  }
  return null;
}

export interface RouterOptions {
  routes: RouteDef[];
  outlet: () => HTMLElement;
  /** Hash used for "/" and unknown routes. */
  fallback: string;
  /** Global guard (auth, roles): a hash to redirect to, or null. */
  guard?: (to: Resolved) => string | null;
  /** Called before mount (title, rail highlight). */
  onRoute?: (to: Resolved) => void;
  /** Called after mount (focus management). */
  afterMount?: (to: Resolved, initial: boolean) => void;
  /** A view failed to load / threw while mounting. */
  onError?: (e: unknown, root: HTMLElement) => void;
}

let pushed = false;

/** Programmatic navigation (scrolls to top). Same hash → re-renders. */
export function navigate(hash: string): void {
  pushed = true;
  if (location.hash === hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
  else location.hash = hash;
}

/** Redirect without a history entry. */
export function redirect(hash: string): void {
  pushed = true;
  history.replaceState(null, "", hash);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export interface Router {
  start(): void;
  stop(): void;
  /** Re-mounts the current view (node switched, language changed). */
  refresh(): void;
  current(): Resolved | null;
}

export function createRouter(o: RouterOptions): Router {
  let scope: Scope | null = null;
  let cur: Resolved | null = null;
  let seq = 0;
  let initial = true;
  const scrollPos = new Map<string, number>();

  async function render(): Promise<void> {
    const my = ++seq;
    const hash = location.hash || o.fallback;
    const to = resolve(o.routes, hash);
    if (!to) {
      redirect(o.fallback);
      return;
    }
    const red = o.guard?.(to) ?? to.route.guard?.(to) ?? null;
    if (red && red !== hash) {
      redirect(red);
      return;
    }
    if (cur) scrollPos.set(cur.path + "?" + cur.query.toString(), window.scrollY);
    const restore = !pushed && !initial ? scrollPos.get(to.path + "?" + to.query.toString()) : undefined;
    pushed = false;
    scope?.dispose();
    const s = new Scope();
    scope = s;
    cur = to;
    o.onRoute?.(to);
    const root = o.outlet();
    root.replaceChildren();
    root.setAttribute("aria-busy", "true");
    try {
      const mod = await to.route.load();
      if (my !== seq || !s.alive) return;
      const ret = await s.run(() => mod.mount(root, { params: to.params, query: to.query, scope: s, route: to.route }));
      if (typeof ret === "function") s.add(ret);
    } catch (e) {
      if (my !== seq) return;
      console.error(e);
      o.onError?.(e, root);
    } finally {
      if (my === seq) root.removeAttribute("aria-busy");
    }
    if (my !== seq) return;
    window.scrollTo({ top: restore ?? 0, behavior: "instant" as ScrollBehavior });
    o.afterMount?.(to, initial);
    initial = false;
  }

  const onHash = () => void render();

  return {
    start() {
      if ("scrollRestoration" in history) history.scrollRestoration = "manual";
      window.addEventListener("hashchange", onHash);
      void render();
    },
    stop() {
      window.removeEventListener("hashchange", onHash);
      scope?.dispose();
      scope = null;
      cur = null;
    },
    refresh() {
      pushed = true;
      void render();
    },
    current: () => cur,
  };
}
