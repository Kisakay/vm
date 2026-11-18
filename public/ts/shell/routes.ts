/**
 * Route table + navigation entries of the cabinet rail.
 *
 * To add a screen: create `views/<name>.ts` exporting `mount(root, ctx)`,
 * add a route here (lazy `load`), a title key, and - if it belongs in the
 * rail - a NAV entry. Roles listed in `roles` are enforced by the guard
 * (the server enforces them too; this only hides).
 */
import type { RouteDef } from "../core/router.js";
import type { IconName } from "../core/icons.js";
import type { Key } from "../core/i18n.js";
import type { Role } from "../core/types.js";

export interface AppRoute extends RouteDef {
  /** Title key for the top bar (views may override with setTitle). */
  title: Key;
  /** Roles allowed (default: every signed-in role). */
  roles?: readonly Role[];
}

const ALL: readonly Role[] = ["admin", "reader", "user"];

export const ROUTES: AppRoute[] = [
  { path: "/dashboard", nav: "dashboard", title: "nav_dashboard", load: () => import("../views/dashboard.js") },
  { path: "/machines", nav: "machines", title: "nav_machines", load: () => import("../views/machines.js") },
  { path: "/vm/:name", nav: "machines", title: "nav_machines", load: () => import("../views/detail.js") },
  { path: "/ct/:name", nav: "machines", title: "nav_machines", load: () => import("../views/container.js") },
  { path: "/setup/:id", nav: "machines", title: "setup_title", roles: ["admin", "user"], load: () => import("../views/setup.js") },
  { path: "/create", nav: "create", title: "nav_create", roles: ["admin"], load: () => import("../views/create.js") },
  { path: "/isos", nav: "isos", title: "nav_isos", roles: ["admin", "reader"], load: () => import("../views/isos.js") },
  { path: "/networks", nav: "networks", title: "nav_networks", roles: ["admin", "reader"], load: () => import("../views/networks.js") },
  { path: "/public-ips", nav: "public-ips", title: "nav_public_ips", roles: ["admin"], load: () => import("../views/public-ips.js") },
  { path: "/nodes", nav: "nodes", title: "nav_nodes", roles: ["admin"], load: () => import("../views/nodes.js") },
  { path: "/accounts", nav: "accounts", title: "nav_accounts", roles: ["admin"], load: () => import("../views/accounts.js") },
  { path: "/audit", nav: "audit", title: "nav_audit", roles: ["admin"], load: () => import("../views/audit.js") },
  { path: "/settings", nav: "settings", title: "nav_settings", load: () => import("../views/settings.js") },
  { path: "/roadmap", nav: "roadmap", title: "nav_roadmap", roles: ["admin"], load: () => import("../views/roadmap.js") },
];

/** Old hashes kept working (bookmarks). */
export const ALIASES: Record<string, string> = {
  "/hypervisors": "#/nodes",
  "/users": "#/accounts",
};

export interface NavEntry {
  id: string;
  href: string;
  label: Key;
  icon: IconName;
  roles: readonly Role[];
  /** Seam above this entry (groups without eyebrow labels). */
  group: 0 | 1 | 2;
}

export const NAV: NavEntry[] = [
  { id: "dashboard", href: "#/dashboard", label: "nav_dashboard", icon: "layout-dashboard", roles: ALL, group: 0 },
  { id: "machines", href: "#/machines", label: "nav_machines", icon: "server", roles: ALL, group: 0 },
  { id: "create", href: "#/create", label: "nav_create", icon: "plus", roles: ["admin"], group: 0 },
  { id: "isos", href: "#/isos", label: "nav_isos", icon: "disc-3", roles: ["admin", "reader"], group: 1 },
  { id: "networks", href: "#/networks", label: "nav_networks", icon: "network", roles: ["admin", "reader"], group: 1 },
  { id: "public-ips", href: "#/public-ips", label: "nav_public_ips", icon: "globe", roles: ["admin"], group: 1 },
  { id: "nodes", href: "#/nodes", label: "nav_nodes", icon: "hard-drive", roles: ["admin"], group: 1 },
  { id: "accounts", href: "#/accounts", label: "nav_accounts", icon: "users", roles: ["admin"], group: 2 },
  { id: "audit", href: "#/audit", label: "nav_audit", icon: "scroll-text", roles: ["admin"], group: 2 },
  { id: "roadmap", href: "#/roadmap", label: "nav_roadmap", icon: "milestone", roles: ["admin"], group: 2 },
];
