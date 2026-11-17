/**
 * App state (signals): session, identity, nodes, inventory, host stats,
 * rack selection and filters, plus the live channel that feeds them.
 *
 * Lives next to app.ts rather than in core/: core/ holds the generic
 * primitives (signals, router, api, live client) and knows nothing about
 * KisaVM; this module wires them to the app. (The server's asset test
 * also pins the `./store.js` import of the entry module.)
 *
 * Read in effects / reactive props (`inventory()`), write through the
 * functions below - never `.set()` a store signal from a view.
 */
import { signal, computed, batch } from "./core/signal.js";
import { persisted, oneOf, getItem, setItem } from "./core/storage.js";
import { configureApi, endpoints, isStale } from "./core/api.js";
import { createLive, type LiveFrame } from "./core/live.js";
import { inventoryOf, machinesOf, ctCpuPct, hostCores, type Inventory, type Machine, type KindFilter, type OwnerScope, type SortKey } from "./core/inventory.js";
import type { EnvInfo, HostStats, Hypervisor, Role } from "./core/types.js";

// ---------------------------------------------------------------- session

/** Account session token: localStorage, shared by every tab. */
export const SESSION_KEY = "vm_sess";

export const session = signal<string | null>(getItem(SESSION_KEY) || getItem(SESSION_KEY, "session"));

export function setSession(tok: string | null): void {
  session.set(tok);
  setItem(SESSION_KEY, tok);
  setItem(SESSION_KEY, null, "session"); // 1.x location
}

/** API key typed in this tab (legacy, sessionStorage). */
export function apiKey(): string {
  return getItem("vm_key", "session") || "";
}

export function bearer(): string {
  return session.peek() || apiKey();
}

/** Mutable hooks wired by the shell (avoids an import cycle). */
export const hooks = {
  sessionGone: (): void => location.reload(),
};

// --------------------------------------------------------------- identity

export interface Me {
  role: Role;
  email: string | null;
  firstName: string;
  lastName: string;
  avatar: string;
  userId: string;
}

export const me = signal<Me | null>(null);
export const role = computed<Role>(() => me()?.role ?? "reader");
export const isAdmin = computed(() => role() === "admin");
/** Can act on machines (start/stop…): admins and user accounts (own machines). */
export const canOperate = computed(() => role() === "admin" || role() === "user");
/** Signed in with the API key while no admin account exists yet. */
export const needAdmin = signal(false);

export function displayName(m: Me | null): string {
  if (!m) return "";
  return (m.firstName + " " + m.lastName).trim() || m.email || "";
}

/** Own profile edited in Settings (names, email, avatar): the rail follows. */
export function patchMe(patch: Partial<Omit<Me, "role" | "userId">>): void {
  const cur = me.peek();
  if (cur) me.set({ ...cur, ...patch });
}

export const env = signal<EnvInfo>({ mode: "?", host: null, console: false, totpRequired: false, serialSsh: null, incus: false });

// ------------------------------------------------------------------ nodes

export const nodes = signal<Hypervisor[]>([]);
export const node = persisted<string>("vm_hv", "", (s) => s);

export function setNodes(list: Hypervisor[]): void {
  batch(() => {
    nodes.set(list);
    if (!list.some((h) => h.name === node.peek())) node.set(list[0]?.name ?? "");
  });
}

/** Does the selected node run Incus? (node flag, `/health` as fallback) */
export const incusAvailable = computed(() => {
  const cur = nodes().find((h) => h.name === node());
  return cur ? cur.incus === true : env().incus === true;
});

// -------------------------------------------------------------- inventory

export const inventory = signal<Inventory>({ vms: [], cts: [], pending: [] });
/** First inventory received for the current node. */
export const inventoryReady = signal(false);
export const inventoryError = signal<string | null>(null);
export const machines = computed<Machine[]>(() => machinesOf(inventory()));

/** Live CPU % per machine key (containers from usage deltas, VMs from history). */
export const cpu = signal<ReadonlyMap<string, number | null>>(new Map());

export function cpuOf(m: Machine): number | null {
  return cpu().get(m.key) ?? null;
}

const ctSamples = new Map<string, { ns: number; t: number }>();

export function applyInventory(payload: unknown): void {
  const inv = inventoryOf(payload);
  const now = Date.now();
  const cores = hostCores(host.peek()?.info);
  const next = new Map(cpu.peek());
  for (const c of inv.cts) {
    const key = "ct:" + c.name;
    const prev = ctSamples.get(c.name);
    const ns = c.usage?.cpuNs ?? 0;
    if (prev && c.usage) next.set(key, ctCpuPct(prev.ns, ns, now - prev.t, c.cpu > 0 ? c.cpu : cores));
    else if (!c.usage) next.set(key, null);
    ctSamples.set(c.name, { ns, t: now });
  }
  batch(() => {
    inventory.set(inv);
    inventoryReady.set(true);
    inventoryError.set(null);
    cpu.set(next);
    pruneSelection(inv);
  });
}

export function setVmCpu(values: ReadonlyMap<string, number | null>): void {
  const next = new Map(cpu.peek());
  for (const [name, v] of values) next.set("vm:" + name, v);
  cpu.set(next);
}

export async function refreshInventory(signal?: AbortSignal): Promise<void> {
  try {
    applyInventory(await endpoints.inventory({ signal }));
  } catch (e) {
    if (isStale(e)) return;
    inventoryError.set(e instanceof Error ? e.message : String(e));
    throw e;
  }
}

// ------------------------------------------------------------------- host

export interface HostSample {
  t: number;
  cpu: number;
  rx: number;
  tx: number;
}

export const host = signal<HostStats | null>(null);
/** Last ~3 minutes of host samples (sparklines), oldest first. */
export const hostSeries = signal<HostSample[]>([]);
export const HOST_SERIES_MAX = 90;

export function applyHost(h: HostStats): void {
  const s: HostSample = { t: Date.now(), cpu: h.cpuPct || 0, rx: h.net ? (h.net.rxRate * 8) / 1000 : 0, tx: h.net ? (h.net.txRate * 8) / 1000 : 0 };
  batch(() => {
    host.set(h);
    hostSeries.update((list) => [...list.slice(-(HOST_SERIES_MAX - 1)), s]);
  });
}

// ---------------------------------------------------------- rack selection

/** Selected VM names (bulk actions apply to VMs only). */
export const selection = signal<ReadonlySet<string>>(new Set());

export function toggleSelected(name: string, on?: boolean): void {
  const next = new Set(selection.peek());
  const want = on ?? !next.has(name);
  if (want) next.add(name);
  else next.delete(name);
  selection.set(next);
}

export function setSelection(names: Iterable<string>): void {
  selection.set(new Set(names));
}

export function clearSelection(): void {
  if (selection.peek().size) selection.set(new Set());
}

function pruneSelection(inv: Inventory): void {
  const sel = selection.peek();
  if (!sel.size) return;
  const alive = new Set(inv.vms.map((v) => v.name));
  const kept = [...sel].filter((n) => alive.has(n));
  if (kept.length !== sel.size) selection.set(new Set(kept));
}

// ------------------------------------------------------------ rack filter

export const rackQuery = signal("");
export const rackKind = persisted<KindFilter>("vm_kind", "all", oneOf(["all", "vm", "ct"] as const));
export const rackOwner = persisted<OwnerScope>("vm_owner", "all", oneOf(["all", "mine", "others"] as const));
export const rackSort = persisted<SortKey>("vm_sort", "name", oneOf(["name", "state", "cpu", "ram"] as const));

// ------------------------------------------------------------------- live

export const live = createLive({
  ticket: () => endpoints.liveTicket(),
  onFrame: (f: LiveFrame) => {
    if (f.type === "vms" && Array.isArray(f.vms)) applyInventory(f);
    else if (f.type === "host" && f.host && typeof f.host === "object") applyHost(f.host as HostStats);
  },
  poll: async () => {
    await refreshInventory().catch(() => {});
    if (role.peek() !== "user") {
      try {
        applyHost(await endpoints.hostStats());
      } catch {
        /* next tick */
      }
    }
  },
});

/** Switches node: clears node-scoped state and reconnects the live channel. */
export function switchNode(name: string): void {
  if (name === node.peek() || !nodes.peek().some((h) => h.name === name)) return;
  ctSamples.clear();
  batch(() => {
    node.set(name);
    inventory.set({ vms: [], cts: [], pending: [] });
    inventoryReady.set(false);
    cpu.set(new Map());
    host.set(null);
    hostSeries.set([]);
    selection.set(new Set());
  });
  live.restart();
}

configureApi({ bearer, node: () => node.peek(), onSessionGone: () => hooks.sessionGone() });
