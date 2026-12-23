/**
 * Pure logic of the VM screen (#/vm/:name), unit-tested in
 * vm-model.test.ts: metric windows and rates from /ws/stats samples and
 * /history points, schedule edits, client mirrors of the server's input
 * rules (memory, disk size, migration URI, snapshot name), the
 * "a job is running" (409) detection, tracked jobs, SSH proxy command.
 * No DOM, no app state.
 */
import type { SchedEntry, StatsSample } from "../../core/types.js";

// ----------------------------------------------------------------- metrics

export type Range = "live" | "1h" | "24h" | "7d";
export const RANGES: readonly Range[] = ["live", "1h", "24h", "7d"];

/** Time span each range covers (server: `history_span_ms`). */
export function rangeWindowMs(r: Range): number {
  if (r === "7d") return 7 * 86_400_000;
  if (r === "24h") return 86_400_000;
  if (r === "1h") return 3_600_000;
  return 15 * 60_000;
}

export interface Pt {
  t: number;
  v: number;
}

/** CPU %, memory MiB, network kbit/s (rx/tx), disk KiB/s (rd/wr). */
export interface MetricSeries {
  cpu: Pt[];
  mem: Pt[];
  rx: Pt[];
  tx: Pt[];
  rd: Pt[];
  wr: Pt[];
}

export type MetricKey = keyof MetricSeries;
export const METRIC_KEYS: readonly MetricKey[] = ["cpu", "mem", "rx", "tx", "rd", "wr"];

export function emptySeries(): MetricSeries {
  return { cpu: [], mem: [], rx: [], tx: [], rd: [], wr: [] };
}

export const MAX_POINTS = 600;

/**
 * Appends a point and drops what fell out of the window. Non-finite
 * values are skipped (one NaN used to break the whole chart). Points
 * older than the newest are ignored (out-of-order frame).
 */
export function pushPoint(a: Pt[], t: number, v: number, winMs: number, max = MAX_POINTS): Pt[] {
  if (!Number.isFinite(t) || !Number.isFinite(v)) return a;
  if (a.length && t < a[a.length - 1].t) return a;
  a.push({ t, v });
  const cut = t - winMs;
  let drop = 0;
  while (drop < a.length - 2 && a[drop].t < cut) drop++;
  if (a.length - drop > max) drop = a.length - max;
  if (drop) a.splice(0, drop);
  return a;
}

/** Guest CPU % from two `cpu.time` readings (ns) over `dtSec`, on `vcpus`. */
export function cpuPercent(prevNs: number, curNs: number, dtSec: number, vcpus: number): number | null {
  if (!(dtSec > 0) || !Number.isFinite(prevNs) || !Number.isFinite(curNs) || curNs < prevNs) return null;
  const busy = (curNs - prevNs) / 1e9;
  const pct = (busy / dtSec / Math.max(1, vcpus || 1)) * 100;
  return Math.min(100, Math.max(0, pct));
}

/** Raw counters of a stats sample (sums over every NIC / disk). */
export interface Counters {
  t: number;
  cpuNs: number;
  rx: number;
  tx: number;
  rd: number;
  wr: number;
}

export function countersOf(s: StatsSample): Counters {
  const st = s.stats;
  let rx = 0;
  let tx = 0;
  let rd = 0;
  let wr = 0;
  for (const n of st.net || []) {
    rx += n.rxBytes || 0;
    tx += n.txBytes || 0;
  }
  for (const b of st.block || []) {
    rd += b.rdBytes || 0;
    wr += b.wrBytes || 0;
  }
  return { t: s.t, cpuNs: st.cpuTimeNs, rx, tx, rd, wr };
}

export interface Rates {
  /** null on the first sample (no baseline yet). */
  cpu: number | null;
  /** kbit/s */
  rx: number;
  tx: number;
  /** KiB/s */
  rd: number;
  wr: number;
}

/**
 * Rates between two readings. A counter going backwards (guest reboot,
 * NIC hot-plug) yields 0 for that counter rather than a negative spike.
 */
export function ratesBetween(prev: Counters | null, cur: Counters, vcpus: number): Rates | null {
  if (!prev) return null;
  const dt = (cur.t - prev.t) / 1000;
  if (!(dt > 0)) return null;
  const d = (a: number, b: number) => Math.max(0, b - a) / dt;
  return {
    cpu: cpuPercent(prev.cpuNs, cur.cpuNs, dt, vcpus),
    rx: (d(prev.rx, cur.rx) * 8) / 1000,
    tx: (d(prev.tx, cur.tx) * 8) / 1000,
    rd: d(prev.rd, cur.rd) / 1024,
    wr: d(prev.wr, cur.wr) / 1024,
  };
}

/** One `/history` point (nullable columns: a sqlite NULL is a gap). */
export interface HistPoint {
  t: number;
  cpu: number | null;
  mem: number | null;
  rx: number | null;
  tx: number | null;
  rd: number | null;
  wr: number | null;
  vcpus: number | null;
}

/** Fills series from history points (already rates, persisted by the server). */
export function seriesFromHistory(points: readonly HistPoint[], winMs: number): MetricSeries {
  const s = emptySeries();
  for (const p of points) {
    for (const k of METRIC_KEYS) {
      const v = p[k];
      if (v !== null && v !== undefined) pushPoint(s[k], p.t, Number(v), winMs);
    }
  }
  return s;
}

export function lastValue(a: readonly Pt[]): number | null {
  return a.length ? a[a.length - 1].v : null;
}

// --------------------------------------------------------------- schedules

export type SchedAction = "start" | "shutdown" | "reboot" | "snapshot" | "backup";
export const SCHED_ACTIONS: readonly SchedAction[] = ["start", "shutdown", "reboot", "snapshot", "backup"];

/** Does this scheduled action keep a rotation (`keep` copies)? */
export function schedKeeps(action: string): boolean {
  return action === "snapshot" || action === "backup";
}

/** Server default rotation when `keep` is omitted. */
export function schedDefaultKeep(action: string): number {
  return action === "backup" ? 3 : 7;
}

/** Display order of the week (Monday first); values stay 0 = Sunday … 6 = Saturday. */
export const WEEK_ORDER: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

/** Short label of a day set: every day, weekdays, weekend, or null (list them). */
export function daysPreset(days: readonly number[]): "all" | "weekdays" | "weekend" | null {
  const set = new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6));
  const has = (xs: number[]) => xs.every((d) => set.has(d)) && set.size === xs.length;
  if (set.size === 7) return "all";
  if (has([1, 2, 3, 4, 5])) return "weekdays";
  if (has([0, 6])) return "weekend";
  return null;
}

/** Days sorted Monday first, deduplicated. */
export function sortDays(days: readonly number[]): number[] {
  return WEEK_ORDER.filter((d) => days.includes(d));
}

/** `HH:MM`, 24 h (server: `hhmm_ok`). */
export function validTime(at: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(at);
}

/** Body of `PUT /schedule`: the current list (ids kept) with `add` appended. */
export function scheduleWith(cur: readonly SchedEntry[], add: { action: string; at: string; days: number[]; keep?: number }): SchedEntry[] {
  const out = cur.map(cleanEntry);
  const e: SchedEntry = { id: "", action: add.action, at: add.at, days: sortDays(add.days), enabled: true };
  if (schedKeeps(add.action)) e.keep = Math.max(1, Math.min(30, Math.round(add.keep ?? schedDefaultKeep(add.action))));
  out.push(e);
  return out;
}

export function scheduleWithout(cur: readonly SchedEntry[], id: string): SchedEntry[] {
  return cur.filter((e) => e.id !== id).map(cleanEntry);
}

export function scheduleToggled(cur: readonly SchedEntry[], id: string, enabled: boolean): SchedEntry[] {
  return cur.map((e) => cleanEntry(e.id === id ? { ...e, enabled } : e));
}

function cleanEntry(s: SchedEntry): SchedEntry {
  const e: SchedEntry = { id: s.id, action: s.action, at: s.at, days: [...s.days], enabled: s.enabled !== false };
  if (s.keep !== undefined && s.keep !== null) e.keep = s.keep;
  return e;
}

// ------------------------------------------------------------ input rules

/** Memory field → MiB (server: `parse_mem_to_mib`: "4G", "4096M", "4096"). */
export function parseMemMiB(input: string): number | null {
  const t = input.replace(/\s+/g, "").toUpperCase();
  const m = /^(\d+(?:\.\d+)?)(K|KB|KIB|M|MB|MIB|G|GB|GIB)?$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2] ?? "M";
  const mib = Math.round(u.startsWith("K") ? n / 1024 : u.startsWith("G") ? n * 1024 : n);
  return mib >= 1 && mib <= 2 ** 32 ? mib : null;
}

/** Shortest exact memory input for an allocation in KiB ("8G", "1536M"). */
export function memInput(kib: number): string {
  const mib = Math.round((Number.isFinite(kib) && kib > 0 ? kib : 0) / 1024);
  if (mib >= 1024 && mib % 1024 === 0) return mib / 1024 + "G";
  return mib + "M";
}

/** Disk size field → bytes (server: `parse_disk_to_g` + `size_bytes`; no unit = G). */
export function parseDiskBytes(input: string): number | null {
  const t = input.replace(/\s+/g, "").toUpperCase();
  const m = /^(\d+(?:\.\d+)?)([GMK])?$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  if (!(n > 0)) return null;
  const mult = m[2] === "M" ? 1024 ** 2 : m[2] === "K" ? 1024 : 1024 ** 3;
  return Math.round(n * mult);
}

/** Normalised size sent to the server ("60" → "60G"). */
export function diskInput(input: string): string {
  const t = input.replace(/\s+/g, "").toUpperCase();
  return /[GMK]$/.test(t) ? t : t + "G";
}

/** libvirt URI for `virsh migrate` (server: `check_migrate_dest`). */
export function validMigrateDest(dest: string): boolean {
  if (!dest || dest.length > 256 || /\s/.test(dest) || dest.startsWith("-")) return false;
  const i = dest.indexOf("://");
  if (i <= 0) return false;
  return /^[A-Za-z0-9+]+$/.test(dest.slice(0, i)) && dest.length > i + 3;
}

/** Snapshot name (server: `valid_name`). */
export function validSnapName(n: string): boolean {
  return /^[a-zA-Z0-9._-]{1,63}$/.test(n) && !n.startsWith("-") && !n.startsWith(".");
}

/** Default snapshot name: `snap-YYYYMMDD-HHMM` (local time). */
export function defaultSnapName(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return "snap-" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
}

/** Is this API failure the "a backup/restore/snapshot job is running" refusal? */
export function isBusyRefusal(status: number | undefined, message: string): boolean {
  return status === 409 && /job is running/i.test(message);
}

// -------------------------------------------------------------- jobs

export type JobKind = "backup" | "restore" | "revert" | "migrate";

/** A server job started from this tab, remembered across navigation. */
export interface TrackedJob {
  id: string;
  kind: JobKind;
  hv: string;
  vm: string;
  /** What the job works on (backup file, snapshot, destination). */
  target: string;
  started: number;
}

export function isTrackedJob(x: unknown): x is TrackedJob {
  if (!x || typeof x !== "object") return false;
  const j = x as Record<string, unknown>;
  return typeof j.id === "string" && typeof j.vm === "string" && typeof j.hv === "string" && typeof j.target === "string" && Number.isFinite(j.started) && ["backup", "restore", "revert", "migrate"].includes(j.kind as string);
}

/** Jobs older than this are forgotten (the server keeps finished jobs 1 h). */
export const JOB_MAX_AGE_MS = 6 * 3_600_000;

export function liveJobs(list: readonly unknown[], now: number): TrackedJob[] {
  return list.filter(isTrackedJob).filter((j) => now - j.started < JOB_MAX_AGE_MS);
}

export function jobsOf(list: readonly TrackedJob[], hv: string, vm: string): TrackedJob[] {
  return list.filter((j) => j.hv === hv && j.vm === vm);
}

/** Elapsed time of a job, "m:ss" (or "h:mm:ss"). */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? h + ":" + String(m).padStart(2, "0") + ":" + ss : m + ":" + ss;
}

// ------------------------------------------------------------ SSH proxy

/** SSH proxy endpoint ("host:port", "[::1]:22", "host") → host + port ("22" when absent). */
function splitEndpoint(endpoint: string): { host: string; port: string } {
  const i = endpoint.lastIndexOf(":");
  const hasPort = i > endpoint.lastIndexOf("]") && i !== -1;
  return { host: hasPort ? endpoint.slice(0, i) : endpoint, port: hasPort ? endpoint.slice(i + 1) : "22" };
}

/** `ssh -p PORT user@host`: the VM serial console through the SSH proxy. */
export function sshCommand(endpoint: string, user: string): string {
  const { host, port } = splitEndpoint(endpoint);
  return (port === "22" ? "ssh " : "ssh -p " + port + " ") + user + "@" + host;
}

/**
 * Real SSH to the guest's own sshd, the proxy as jump host:
 * `ssh -J <uuid>@host:port root@<uuid>` (port omitted when 22).
 */
export function sshJumpCommand(endpoint: string, uuid: string, guestUser = "root"): string {
  const { host, port } = splitEndpoint(endpoint);
  return "ssh -J " + uuid + "@" + host + (port === "22" ? "" : ":" + port) + " " + guestUser + "@" + uuid;
}

// ---------------------------------------------------------------- backups

/**
 * Creation time encoded in a backup file name (`<vm>-YYYYMMDD-HHMMSS.qcow2`,
 * server: `backup_belongs`), as local time; null when it does not match.
 */
export function backupTime(vm: string, file: string): number | null {
  if (!file.startsWith(vm + "-")) return null;
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.qcow2$/.exec(file.slice(vm.length + 1));
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/** Guest account usable in `ssh user@host` (same rule as the server). */
export function validSshUser(s: string): boolean {
  return /^[a-z_][a-z0-9_.-]{0,31}$/.test(s);
}
