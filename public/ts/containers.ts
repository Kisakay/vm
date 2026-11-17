/**
 * Pure container (Incus / LXC) helpers: normalisation of the API payload,
 * state classification, usage maths, filtering. No DOM, no i18n import →
 * unit-testable with `bun run` (see containers.test.ts).
 */
import type { Container, CtUsage, OsInfo } from "./types.js";

/** Badge kinds shared with VMs (same CSS classes: s-run, s-pause…). */
export type CtStateKind = "run" | "pause" | "crash" | "off" | "unknown";

/** Incus status ("Running", "Frozen", "Stopped", "Error"…) → badge kind. */
export function ctStateKind(state: string | null | undefined): CtStateKind {
  const s = String(state || "").toLowerCase();
  if (s === "running") return "run";
  if (s === "frozen" || s === "freezing") return "pause";
  if (s === "error") return "crash";
  if (s === "stopped" || s === "stopping") return "off";
  return "unknown";
}

export function ctRunning(c: Pick<Container, "state">): boolean {
  return ctStateKind(c.state) === "run";
}

/** Actions offered for a state (cards, table, detail header). */
export type CtAction = "start" | "stop" | "restart" | "freeze" | "unfreeze" | "kill";

export function ctActions(state: string | null | undefined): CtAction[] {
  const k = ctStateKind(state);
  if (k === "run") return ["stop", "restart", "freeze"];
  if (k === "pause") return ["unfreeze", "stop"];
  if (k === "crash") return ["start", "kill"];
  if (k === "off") return ["start"];
  return ["start", "stop"];
}

/** Actions that interrupt a workload: always confirmed first. */
export function ctActionNeedsConfirm(a: CtAction): boolean {
  return a === "stop" || a === "restart" || a === "kill" || a === "freeze";
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function normUsage(u: unknown): CtUsage | null {
  if (!u || typeof u !== "object") return null;
  const o = u as Record<string, unknown>;
  return {
    cpuNs: num(o.cpuNs),
    memBytes: num(o.memBytes),
    diskBytes: num(o.diskBytes),
    rxBytes: num(o.rxBytes),
    txBytes: num(o.txBytes),
    procs: num(o.procs),
  };
}

function normOs(o: unknown): OsInfo {
  if (o && typeof o === "object") {
    const x = o as Record<string, unknown>;
    const fam = x.family === "windows" || x.family === "linux" ? x.family : "linux";
    return { family: fam, label: typeof x.label === "string" && x.label ? x.label : "Linux" };
  }
  return { family: "linux", label: "Linux" };
}

/**
 * One container from the API, tolerant of missing/invalid fields (a partial
 * object must never break the list render: NaN widths, `undefined` labels).
 * Returns null when the entry has no usable name.
 */
export function normalizeContainer(raw: unknown): Container | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === "string" && o.name ? o.name : typeof o.id === "string" ? o.id : "";
  if (!name) return null;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  return {
    kind: "container",
    name,
    id: typeof o.id === "string" && o.id ? o.id : name,
    state: typeof o.state === "string" ? o.state.toLowerCase() : "unknown",
    image: typeof o.image === "string" ? o.image : "",
    os: normOs(o.os),
    cpu: num(o.cpu),
    memMiB: num(o.memMiB),
    diskGiB: num(o.diskGiB),
    usage: normUsage(o.usage),
    ipv4: Array.isArray(o.ipv4) ? o.ipv4.filter((x): x is string => typeof x === "string" && !!x) : [],
    ipv6: Array.isArray(o.ipv6) ? o.ipv6.filter((x): x is string => typeof x === "string" && !!x) : [],
    createdAt: str(o.createdAt),
    owner: o.owner === undefined ? undefined : str(o.owner),
    description: str(o.description),
    expiresAt: str(o.expiresAt),
  };
}

/**
 * `containers` array of an inventory payload (`GET /api/vms`, `/ws/live`).
 * Absent (backend without Incus support) → empty list, never an error.
 */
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

export interface CtMemUse {
  usedMiB: number;
  /** 0 = unlimited. */
  limitMiB: number;
  /** Used / limit in % (0–100), null without a limit or when not running. */
  pct: number | null;
}

/** RAM used vs limit (usage only meaningful while running). */
export function ctMemUse(c: Pick<Container, "state" | "memMiB" | "usage">): CtMemUse {
  const limitMiB = num(c.memMiB);
  const running = ctStateKind(c.state) === "run" || ctStateKind(c.state) === "pause";
  const usedMiB = running && c.usage ? Math.round(num(c.usage.memBytes) / 1048576) : 0;
  const pct = running && limitMiB > 0 ? Math.min(100, Math.round((usedMiB / limitMiB) * 100)) : null;
  return { usedMiB, limitMiB, pct };
}

/** Usage bar level (same thresholds as the VM RAM bar). */
export function usageLevel(pct: number | null): "" | "warn" | "crit" {
  if (pct === null) return "";
  return pct > 85 ? "crit" : pct > 60 ? "warn" : "";
}

/** MiB → compact "512 MiB" / "2 GiB" / "1.5 GiB" (units passed in, localised by the caller). */
export function fmtMiB(mib: number, u: { m: string; g: string }): string {
  const v = num(mib);
  if (v < 1024) return Math.round(v) + " " + u.m;
  const g = v / 1024;
  return (Number.isInteger(g) ? String(g) : g.toFixed(1)) + " " + u.g;
}

/** Machines list kind filter. */
export type MachKind = "all" | "vm" | "ct";

export function showsVms(k: MachKind): boolean {
  return k !== "ct";
}

export function showsCts(k: MachKind): boolean {
  return k !== "vm";
}

export type OwnerScope = "all" | "mine" | "others";

/** Same owner semantics as VMs: only applies to admins with a known email. */
export function inScope(owner: string | null | undefined, scope: OwnerScope, isAdmin: boolean, me: string | null): boolean {
  if (!isAdmin || scope === "all") return true;
  const m = (me || "").toLowerCase();
  if (!m) return true;
  const mine = (owner || "").toLowerCase() === m;
  return scope === "mine" ? mine : !mine;
}

/** Text filter: name, description, image, IPv4. */
export function ctMatches(c: Container, q: string): boolean {
  const s = (q || "").trim().toLowerCase();
  if (!s) return true;
  return (
    c.name.toLowerCase().includes(s) ||
    (c.description || "").toLowerCase().includes(s) ||
    (c.image || "").toLowerCase().includes(s) ||
    c.ipv4.some((ip) => ip.includes(s)) ||
    c.ipv6.some((ip) => ip.toLowerCase().includes(s))
  );
}

export interface CtFilter {
  q: string;
  kind: MachKind;
  scope: OwnerScope;
  isAdmin: boolean;
  me: string | null;
}

export function filterContainers(list: Container[], f: CtFilter): Container[] {
  if (!showsCts(f.kind)) return [];
  return list.filter((c) => ctMatches(c, f.q) && inScope(c.owner, f.scope, f.isAdmin, f.me));
}

/** Sort key shared with the VM table (name / state / cpu / mem / os). */
export function ctSortVal(c: Container, k: string): string | number {
  if (k === "cpu") return c.cpu || 0;
  if (k === "mem") return (c.memMiB || 0) * 1024; // KiB, comparable with VM maxMemKiB
  if (k === "state") return ctRunning(c) ? 0 : 1;
  if (k === "os") return (c.os.label || "").toLowerCase();
  return c.name.toLowerCase();
}

export interface CtTotals {
  count: number;
  running: number;
  /** Sum of CPU limits (unlimited ones excluded, counted apart). */
  cpu: number;
  cpuUnlimited: number;
  /** Sum of memory limits in MiB (unlimited ones excluded). */
  memMiB: number;
  memUnlimited: number;
  /** RAM actually used by running containers (MiB). */
  memUsedMiB: number;
}

/** Dashboard sums: limits are ceilings, not reservations (kept apart from VMs). */
export function ctTotals(list: Container[]): CtTotals {
  const t: CtTotals = { count: 0, running: 0, cpu: 0, cpuUnlimited: 0, memMiB: 0, memUnlimited: 0, memUsedMiB: 0 };
  for (const c of list) {
    t.count++;
    if (ctRunning(c)) t.running++;
    if (c.cpu > 0) t.cpu += c.cpu;
    else t.cpuUnlimited++;
    if (c.memMiB > 0) t.memMiB += c.memMiB;
    else t.memUnlimited++;
    t.memUsedMiB += ctMemUse(c).usedMiB;
  }
  return t;
}

/**
 * Size typed in a form ("2G", "512M", "10 GiB", "1.5g", "2048" = MiB) → MiB.
 * null when unparsable or ≤ 0. Same suffixes as the VM size fields.
 */
export function parseSizeMiB(raw: string): number | null {
  const m = String(raw || "")
    .trim()
    .match(/^(\d+(?:[.,]\d+)?)\s*([kmgt])?(?:i?b|o|io)?$/i);
  if (!m) return null;
  const v = Number(m[1].replace(",", "."));
  const mult: Record<string, number> = { k: 1 / 1024, m: 1, g: 1024, t: 1024 * 1024 };
  const u = (m[2] || "m").toLowerCase();
  const mib = v * mult[u];
  return Number.isFinite(mib) && mib > 0 ? Math.round(mib) : null;
}

/** Size for the API body ("2G" when whole GiB, else "<n>M"). */
export function sizeArg(mib: number): string {
  return mib % 1024 === 0 ? mib / 1024 + "G" : Math.round(mib) + "M";
}

export interface LimitsInput {
  cpu: string;
  memory: string;
  disk: string;
}

export type LimitsResult = { ok: true; body: { cpu?: number; memory?: string; disk?: string } } | { ok: false; error: "cpu" | "memory" | "disk" | "disk_shrink" | "nothing" };

/**
 * Builds the `PUT /limits` body from the editor, sending only what changed.
 * cpu 1–64; memory/disk parsed as sizes; the disk can only grow.
 */
export function limitsBody(cur: Pick<Container, "cpu" | "memMiB" | "diskGiB">, inp: LimitsInput): LimitsResult {
  const body: { cpu?: number; memory?: string; disk?: string } = {};
  const cpuS = inp.cpu.trim();
  if (cpuS !== "") {
    const n = Number(cpuS);
    if (!Number.isInteger(n) || n < 1 || n > 64) return { ok: false, error: "cpu" };
    if (n !== cur.cpu) body.cpu = n;
  }
  const memS = inp.memory.trim();
  if (memS !== "") {
    const m = parseSizeMiB(memS);
    if (m === null) return { ok: false, error: "memory" };
    if (m !== cur.memMiB) body.memory = sizeArg(m);
  }
  const diskS = inp.disk.trim();
  if (diskS !== "") {
    // Disk values default to GiB ("20" = 20 GiB).
    const d = parseSizeMiB(/^\d+(?:[.,]\d+)?$/.test(diskS) ? diskS + "G" : diskS);
    if (d === null) return { ok: false, error: "disk" };
    const curMiB = (cur.diskGiB || 0) * 1024;
    if (curMiB > 0 && d < curMiB) return { ok: false, error: "disk_shrink" };
    if (d !== curMiB) body.disk = sizeArg(d);
  }
  if (!Object.keys(body).length) return { ok: false, error: "nothing" };
  return { ok: true, body };
}

/** Display/snapshot name rule shared with the backend: `[a-zA-Z0-9._-]{1,63}`. */
export function validName(n: string): boolean {
  return /^[a-zA-Z0-9._-]{1,63}$/.test(n);
}

/** SSH keys textarea → list (blank lines and `#` comments dropped). */
export function sshKeyLines(raw: string): string[] {
  return String(raw || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/** SSH keys can only be injected into images with a cloud-init variant (unknown = allowed). */
export function imageTakesKeys(img: { cloud?: boolean } | null | undefined): boolean {
  return !img || img.cloud !== false;
}

/** Node capability: current hypervisor's `incus` flag, `/health` as fallback. */
export function incusAvailable(hvs: Array<{ name: string; incus?: boolean }>, hv: string, healthIncus: boolean | undefined): boolean {
  const cur = hvs.find((h) => h.name === hv);
  if (cur) return cur.incus === true;
  return healthIncus === true;
}
