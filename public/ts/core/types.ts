/**
 * API payload types (shared by every view). Ported from the legacy panel
 *, which mirrors the Rust server JSON.
 */
export interface OsInfo {
  family: "windows" | "linux" | "other";
  label: string;
}

export interface Graphics {
  type: string;
  port: number;
  listen: string;
  /** True when the XML sets a VNC/SPICE password (the backend strips it at console). */
  passwd?: boolean;
}

export interface DiskDev {
  type: string;
  device: string;
  target: string;
  source: string;
}

export interface VM {
  name: string;
  /** Stable libvirt name (uuidv4) - SSH user of the serial proxy. */
  uuid: string;
  state: string;
  autostart: boolean;
  cpu: number;
  maxMemKiB: number;
  usedMemKiB: number;
  disks: DiskDev[];
  id: string;
  os: OsInfo;
  graphics: Graphics | null;
  /** Filled for the admin: owner + backup quota. */
  owner?: string | null;
  quota?: number;
  /** Meta (wizard step 1): description + expiration date. */
  description?: string | null;
  expiresAt?: string | null;
}

/** Incus / LXC system container (`Container`). */
export type CtState = "running" | "stopped" | "frozen" | "error" | "unknown";

export interface CtUsage {
  cpuNs: number;
  memBytes: number;
  diskBytes: number;
  rxBytes: number;
  txBytes: number;
  procs: number;
}

export interface Container {
  kind: "container";
  /** Display name (unique across VMs and containers). */
  name: string;
  /** Stable Incus instance name (`ct-` + 12 hex). */
  id: string;
  state: CtState | string;
  image: string;
  os: OsInfo;
  /** limits.cpu, 0 = unlimited. */
  cpu: number;
  /** limits.memory in MiB, 0 = unlimited. */
  memMiB: number;
  /** Root disk size in GiB, 0 = pool default. */
  diskGiB: number;
  usage: CtUsage | null;
  ipv4: string[];
  ipv6: string[];
  createdAt: string | null;
  /** Admin only, null when unassigned. */
  owner?: string | null;
  description?: string | null;
  expiresAt?: string | null;
}

export interface CtImage {
  id: string;
  label: string;
  os: OsInfo | string;
  /** cloud-init variant available: SSH keys can be injected. */
  cloud?: boolean;
}

export interface CtSnapshot {
  name: string;
  createdAt: string;
  stateful: boolean;
}

export interface PendingVm {
  id: string;
  display: string;
  description: string;
  expiresAt: string | null;
  owner: string;
  cpu: number;
  /** RAM in MiB (like maxMemKiB/1024). */
  mem: number;
  /** Disk in GiB (number). */
  disk: number;
  pool: string;
  quota: number | null;
  createdAt: number;
}

export interface IsoFile {
  path: string;
  size: number;
  distro?: { slug: string; label: string; version: string } | null;
}

export interface IsoDownload {
  id: string;
  name: string;
  url: string;
  received: number;
  total: number;
  started: number;
  done: boolean;
  ok: boolean;
  error: string;
}

export interface Snapshot {
  name: string;
  created: string;
  state: string;
}

export interface NetStat {
  name: string;
  rxBytes: number;
  txBytes: number;
  rxPkts: number;
  txPkts: number;
}

export interface BlockStat {
  name: string;
  rdBytes: number;
  wrBytes: number;
}

export interface DomStats {
  cpuTimeNs: number;
  vcpus: number;
  memCurrentKib: number;
  memMaxKib: number;
  net: NetStat[];
  block: BlockStat[];
}

export interface StatsSample {
  ok: boolean;
  t: number;
  stats: DomStats;
  mem: Record<string, number>;
}

export interface HostIfaceRate {
  name: string;
  rxRate: number;
  txRate: number;
}

export interface HostStats {
  ok: boolean;
  info: Record<string, string>;
  mem: Record<string, number>;
  cpuPct: number;
  pool: { capacity: number; allocation: number; available: number } | null;
  poolAlert: number;
  net: { primary: string | null; rxRate: number; txRate: number; ifaces: HostIfaceRate[] };
  uptime: { sec: number; kernel: string };
}

export interface EnvInfo {
  mode: string;
  host: string | null;
  console: boolean;
  totpRequired: boolean;
  /** Public endpoint of the SSH→serial proxy (host:port), null when not exposed. */
  serialSsh: string | null;
  /** /health: the default node has Incus. */
  incus?: boolean;
}

export interface Hypervisor {
  id: string;
  name: string;
  host: string | null;
  remote: boolean;
  pool: string;
  active?: number;
  uri?: string;
  ssh?: string;
  /** Incus answers on this node (containers available). */
  incus?: boolean;
}

export type Role = "admin" | "reader" | "user";

export interface UserAccount {
  id: string;
  email: string;
  role: string;
  active: number;
  created_at: number;
  vms: string[];
  first_name: string;
  last_name: string;
  avatar: string;
  updated_at: number;
}

/** Displayed profile (sidebar, settings). */
export interface Profile {
  first_name: string;
  last_name: string;
  avatar: string;
  user_id: string;
}

export interface PoolInfo {
  name: string;
  state: string;
  autostart: string;
  usage: { capacity: number; allocation: number; available: number } | null;
  isDefault: boolean;
}

export interface BackupInfo {
  name: string;
  size: number;
}

export interface SchedEntry {
  id: string;
  action: string;
  at: string;
  days: number[];
  enabled: boolean;
  keep?: number;
}

export interface VirtNet {
  name: string;
  state: string;
  autostart: boolean;
  persistent: boolean;
}

export interface AuditEntry {
  t?: string;
  action?: string;
  target?: string;
  detail?: string;
  ip?: string;
  raw?: string;
}

export interface Job {
  label: string;
  started: number;
  done: boolean;
  ok: boolean;
  error: string;
  result?: unknown;
}

export interface HistPoint {
  t: number;
  cpu: number;
  mem: number;
  rx: number;
  tx: number;
  rd: number;
  wr: number;
  vcpus: number;
}

export interface TimedVal {
  t: number;
  v: number;
}

export interface ActEntry {
  t: number;
  text: string;
  ok: boolean;
}

/** /api/audit entry. */
export interface AuditList {
  entries: AuditEntry[];
}

/** GET /api/vms (and the `vms` frame of /ws/live). */
export interface InventoryPayload {
  vms?: VM[];
  pending?: PendingVm[];
  containers?: unknown[];
}

/** GET /api/auth/verify. */
export interface VerifyResponse {
  role?: Role;
  user_id?: string | null;
  email?: string | null;
  first_name?: string;
  last_name?: string;
  avatar?: string;
  totp?: boolean;
  needAdminAccount?: boolean;
}

/** GET /health (public). */
export interface Health {
  ok?: boolean;
  version?: string;
  mode: string;
  host?: string | null;
  hypervisors?: number;
  console?: boolean;
  incus?: boolean;
  totpRequired?: boolean;
  serialSsh?: string | null;
}
