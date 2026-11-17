/**
 * Inventory domain logic, pure (unit-tested in inventory.test.ts):
 * normalisation of the API payload (VMs, Incus containers, pending
 * delegated VMs), the unified `Machine` model the rack renders, filters,
 * sorting, counts and CPU maths.
 */
import type { Container, CtUsage, OsInfo, PendingVm, VM } from "./types.js";
import { clamp, pctOf } from "./format.js";

/** LED colour of a rack unit. */
export type Led = "run" | "idle" | "fault" | "frozen" | "busy";
export type MachineKind = "vm" | "ct" | "pending";

export interface Machine {
  /** Unique across kinds: "vm:web", "ct:db", "pending:<id>". */
  key: string;
  kind: MachineKind;
  name: string;
  /** Raw state from libvirt / Incus ("running", "shut off", "frozen"…). */
  state: string;
  led: Led;
  os: OsInfo;
  /** vCPU count (VM), CPU limit (container, 0 = unlimited). */
  vcpus: number;
  memUsedMiB: number | null;
  /** Allocation (VM) or limit (container), 0 = unlimited. */
  memTotalMiB: number;
  memPct: number | null;
  ip: string | null;
  owner: string | null | undefined;
  description: string | null;
  expiresAt: string | null;
  vm?: VM;
  ct?: Container;
  pending?: PendingVm;
}

// ------------------------------------------------------------------ VMs

export type VmStateKind = "run" | "pause" | "busy" | "crash" | "off";

/** libvirt state ("running", "shut off", "in shutdown", "paused"…) → kind. */
export function vmStateKind(state: string | null | undefined): VmStateKind {
  const s = String(state || "").toLowerCase();
  if (/crash/.test(s)) return "crash";
  if (/in shutdown|shutting/.test(s)) return "busy";
  if (/paus|pmsuspend|suspend/.test(s)) return "pause";
  if (/running|idle|blocked/.test(s)) return "run";
  return "off";
}

const VM_LED: Record<VmStateKind, Led> = { run: "run", pause: "frozen", busy: "busy", crash: "fault", off: "idle" };

export function vmRunning(v: Pick<VM, "state">): boolean {
  return vmStateKind(v.state) === "run";
}

// ------------------------------------------------------------ containers

export type CtStateKind = "run" | "pause" | "crash" | "off" | "unknown";

export function ctStateKind(state: string | null | undefined): CtStateKind {
  const s = String(state || "").toLowerCase();
  if (s === "running") return "run";
  if (s === "frozen" || s === "freezing") return "pause";
  if (s === "error") return "crash";
  if (s === "stopped" || s === "stopping") return "off";
  return "unknown";
}

const CT_LED: Record<CtStateKind, Led> = { run: "run", pause: "frozen", crash: "fault", off: "idle", unknown: "idle" };

export function ctRunning(c: Pick<Container, "state">): boolean {
  return ctStateKind(c.state) === "run";
}

export type CtAction = "start" | "stop" | "restart" | "freeze" | "unfreeze" | "kill";

/** Lifecycle actions offered for a container state. */
export function ctActions(state: string | null | undefined): CtAction[] {
  const k = ctStateKind(state);
  if (k === "run") return ["stop", "restart", "freeze"];
  if (k === "pause") return ["unfreeze", "stop"];
  if (k === "crash") return ["start", "kill"];
  if (k === "off") return ["start"];
  return ["start", "stop"];
}

export type VmAction = "start" | "shutdown" | "reboot" | "destroy" | "suspend" | "resume";

/** Lifecycle actions offered for a VM state. */
export function vmActions(state: string | null | undefined): VmAction[] {
  const k = vmStateKind(state);
  if (k === "run") return ["shutdown", "reboot", "suspend", "destroy"];
  if (k === "pause") return ["resume", "destroy"];
  if (k === "busy" || k === "crash") return ["destroy"];
  return ["start"];
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function normUsage(u: unknown): CtUsage | null {
  if (!u || typeof u !== "object") return null;
  const o = u as Record<string, unknown>;
  return { cpuNs: num(o.cpuNs), memBytes: num(o.memBytes), diskBytes: num(o.diskBytes), rxBytes: num(o.rxBytes), txBytes: num(o.txBytes), procs: num(o.procs) };
}

function normOs(o: unknown, fallback: OsInfo): OsInfo {
  if (o && typeof o === "object") {
    const x = o as Record<string, unknown>;
    const fam = x.family === "windows" || x.family === "linux" ? x.family : fallback.family;
    return { family: fam, label: typeof x.label === "string" && x.label ? x.label : fallback.label };
  }
  return fallback;
}

/** One container from the API, tolerant of missing fields; null without a usable name. */
export function normalizeContainer(raw: unknown): Container | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === "string" && o.name ? o.name : typeof o.id === "string" ? o.id : "";
  if (!name) return null;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : []);
  return {
    kind: "container",
    name,
    id: typeof o.id === "string" && o.id ? o.id : name,
    state: typeof o.state === "string" ? o.state.toLowerCase() : "unknown",
    image: typeof o.image === "string" ? o.image : "",
    os: normOs(o.os, { family: "linux", label: "Linux" }),
    cpu: num(o.cpu),
    memMiB: num(o.memMiB),
    diskGiB: num(o.diskGiB),
    usage: normUsage(o.usage),
    ipv4: strs(o.ipv4),
    ipv6: strs(o.ipv6),
    createdAt: str(o.createdAt),
    owner: o.owner === undefined ? undefined : str(o.owner),
    description: str(o.description),
    expiresAt: str(o.expiresAt),
  };
}

/** `containers` of an inventory payload; absent (no Incus) → []. Names are unique. */
export function containersOf(payload: unknown): Container[] {
  const arr = payload && typeof payload === "object" ? (payload as { containers?: unknown }).containers : undefined;
  if (!Array.isArray(arr)) return [];
  const out: Container[] = [];
  const seen = new Set<string>();
  for (const r of arr) {
    const c = normalizeContainer(r);
    if (c && !seen.has(c.name)) {
      seen.add(c.name);
      out.push(c);
    }
  }
  return out;
}

/** VMs of an inventory payload (entries without a name are dropped). */
export function vmsOf(payload: unknown): VM[] {
  const arr = payload && typeof payload === "object" ? (payload as { vms?: unknown }).vms : undefined;
  if (!Array.isArray(arr)) return [];
  return arr.filter((v): v is VM => !!v && typeof v === "object" && typeof (v as VM).name === "string" && !!(v as VM).name);
}

export function pendingOf(payload: unknown): PendingVm[] {
  const arr = payload && typeof payload === "object" ? (payload as { pending?: unknown }).pending : undefined;
  if (!Array.isArray(arr)) return [];
  return arr.filter((p): p is PendingVm => !!p && typeof p === "object" && typeof (p as PendingVm).id === "string");
}

export interface Inventory {
  vms: VM[];
  cts: Container[];
  pending: PendingVm[];
}

export function inventoryOf(payload: unknown): Inventory {
  return { vms: vmsOf(payload), cts: containersOf(payload), pending: pendingOf(payload) };
}

// --------------------------------------------------------------- machines

export function vmMachine(v: VM): Machine {
  const kind = vmStateKind(v.state);
  const total = num(v.maxMemKiB) / 1024;
  // Stopped: libvirt reports Used = Max, only the allocation is honest.
  const used = kind === "run" || kind === "pause" ? num(v.usedMemKiB) / 1024 : null;
  return {
    key: "vm:" + v.name,
    kind: "vm",
    name: v.name,
    state: v.state,
    led: VM_LED[kind],
    os: v.os && v.os.label ? v.os : { family: "other", label: "" },
    vcpus: num(v.cpu),
    memUsedMiB: used,
    memTotalMiB: total,
    memPct: used === null ? null : pctOf(used, total),
    ip: null,
    owner: v.owner,
    description: v.description ?? null,
    expiresAt: v.expiresAt ?? null,
    vm: v,
  };
}

export function ctMachine(c: Container): Machine {
  const kind = ctStateKind(c.state);
  const live = kind === "run" || kind === "pause";
  const used = live && c.usage ? c.usage.memBytes / 1048576 : null;
  return {
    key: "ct:" + c.name,
    kind: "ct",
    name: c.name,
    state: c.state,
    led: CT_LED[kind],
    os: c.os,
    vcpus: c.cpu,
    memUsedMiB: used,
    memTotalMiB: c.memMiB,
    memPct: used === null ? null : pctOf(used, c.memMiB),
    ip: c.ipv4[0] ?? c.ipv6[0] ?? null,
    owner: c.owner,
    description: c.description ?? null,
    expiresAt: c.expiresAt ?? null,
    ct: c,
  };
}

export function pendingMachine(p: PendingVm): Machine {
  return {
    key: "pending:" + p.id,
    kind: "pending",
    name: p.display,
    state: "pending",
    led: "busy",
    os: { family: "other", label: "" },
    vcpus: num(p.cpu),
    memUsedMiB: null,
    memTotalMiB: num(p.mem),
    memPct: null,
    ip: null,
    owner: p.owner,
    description: p.description || null,
    expiresAt: p.expiresAt,
    pending: p,
  };
}

/** Every unit of the rack, pending setups first, then VMs and containers. */
export function machinesOf(inv: Inventory): Machine[] {
  return [...inv.pending.map(pendingMachine), ...inv.vms.map(vmMachine), ...inv.cts.map(ctMachine)];
}

export type KindFilter = "all" | "vm" | "ct";
export type OwnerScope = "all" | "mine" | "others";
export type SortKey = "name" | "state" | "cpu" | "ram";

export interface RackFilter {
  q: string;
  kind: KindFilter;
  owner: OwnerScope;
}

/** Owner scope only applies to admins with a known email. */
export function inScope(owner: string | null | undefined, scope: OwnerScope, isAdmin: boolean, me: string | null): boolean {
  if (!isAdmin || scope === "all") return true;
  const m = (me || "").toLowerCase();
  if (!m) return true;
  const mine = (owner || "").toLowerCase() === m;
  return scope === "mine" ? mine : !mine;
}

/** Text filter: name, description, OS, IP addresses, owner. */
export function matches(m: Machine, q: string): boolean {
  const s = (q || "").trim().toLowerCase();
  if (!s) return true;
  const hay = [m.name, m.description || "", m.os.label, m.owner || "", m.ip || "", ...(m.ct ? [...m.ct.ipv4, ...m.ct.ipv6, m.ct.image] : [])];
  return hay.some((x) => x.toLowerCase().includes(s));
}

export function filterMachines(list: readonly Machine[], f: RackFilter, ctx: { isAdmin: boolean; me: string | null }): Machine[] {
  return list.filter((m) => {
    if (f.kind === "vm" && m.kind === "ct") return false;
    if (f.kind === "ct" && m.kind !== "ct") return false;
    return matches(m, f.q) && inScope(m.owner, f.owner, ctx.isAdmin, ctx.me);
  });
}

const LED_RANK: Record<Led, number> = { fault: 0, busy: 1, run: 2, frozen: 3, idle: 4 };

/**
 * Sort (stable): pending setups always first; `cpu`/`ram` put the hottest
 * on top; ties fall back to the name.
 */
export function sortMachines(list: readonly Machine[], key: SortKey, cpu: (m: Machine) => number | null = () => null): Machine[] {
  const byName = (a: Machine, b: Machine) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  const val = (m: Machine): number => {
    if (key === "state") return LED_RANK[m.led];
    if (key === "cpu") return -(cpu(m) ?? -1);
    if (key === "ram") return -(m.memPct ?? -1);
    return 0;
  };
  return [...list].sort((a, b) => {
    const pa = a.kind === "pending" ? 0 : 1;
    const pb = b.kind === "pending" ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return val(a) - val(b) || byName(a, b);
  });
}

export type LedCounts = Record<Led, number>;

export function ledCounts(list: readonly Machine[]): LedCounts {
  const c: LedCounts = { run: 0, idle: 0, fault: 0, frozen: 0, busy: 0 };
  for (const m of list) c[m.led]++;
  return c;
}

// ----------------------------------------------------------------- CPU

/**
 * Container CPU % from two cumulative `usage.cpuNs` samples. 100 % = all
 * `cores` busy for the interval. null when unusable (first sample, counter
 * reset, unknown core count).
 */
export function ctCpuPct(prevNs: number, curNs: number, dtMs: number, cores: number | null): number | null {
  if (!(dtMs > 0) || !(cores && cores > 0) || curNs < prevNs) return null;
  const pct = ((curNs - prevNs) / (dtMs * 1e6) / cores) * 100;
  return Number.isFinite(pct) ? clamp(pct, 0, 100) : null;
}

/** Last CPU % of a `/history` series (points are oldest first). */
export function lastCpu(points: ReadonlyArray<{ t: number; cpu: number }> | null | undefined, nowMs: number, maxAgeMs = 120_000): number | null {
  if (!points || !points.length) return null;
  const p = points[points.length - 1];
  if (!p || !Number.isFinite(p.cpu) || nowMs - p.t > maxAgeMs) return null;
  return clamp(p.cpu, 0, 100);
}

/** Host core count from `virsh nodeinfo` (`CPU(s)`). */
export function hostCores(info: Record<string, string> | null | undefined): number | null {
  const n = Number((info && (info["CPU(s)"] || info.CPU)) || 0);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Host RAM: used = total − free − buffers/cache (like `free`), in KiB. */
export function hostMem(mem: Record<string, number> | null | undefined): { total: number; used: number; cache: number } {
  const m = mem || {};
  const total = num(m.total);
  const cache = num(m.buffers) + num(m.cached);
  const used = Math.max(0, total - num(m.free) - cache);
  return { total, used, cache };
}
