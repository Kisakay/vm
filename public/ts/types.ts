export type Dict = Record<string, string>;
export type Lang = "fr" | "en";
export type Theme = "dark" | "light";

export interface OsInfo {
  family: "windows" | "linux" | "other";
  label: string;
}

export interface Graphics {
  type: string;
  port: number;
  listen: string;
  /** true if the XML sets a VNC/SPICE password (the backend strips it at the console). */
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
  /** Stable libvirt name (uuidv4): SSH user of the serial proxy. */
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
  /** Provided for the admin: owner + backup quota. */
  owner?: string | null;
  quota?: number;
  /** Meta (wizard step 1): description + expiration date. */
  description?: string | null;
  expiresAt?: string | null;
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
  /** Public endpoint of the SSH→serial proxy (host:port), null if not exposed. */
  serialSsh: string | null;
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

export type RouteName =
  | "dashboard"
  | "machines"
  | "create"
  | "isos"
  | "networks"
  | "roadmap"
  | "audit"
  | "settings"
  | "users"
  | "hypervisors"
  | "onboarding"
  | "vm"
  | "serial"
  | "setup";
