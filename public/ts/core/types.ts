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
  /** Guest account of the SSH command ("" = unknown: cloud-init user, or set by the owner). */
  sshUser?: string;
  /** Filled for the admin: owner + backup quota. */
  owner?: string | null;
  quota?: number;
  /** Meta (wizard step 1): description + expiration date. */
  description?: string | null;
  expiresAt?: string | null;
  /** Public IP relayed by an edge (docs/public-ips.md). */
  publicIp?: { address: string; internal: string | null } | null;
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
  /** RAM allocated to the VM (balloon.current), not what it uses. */
  memCurrentKib: number;
  memMaxKib: number;
  /** RAM in use: the guest's own view when its balloon driver reports it, else a host-side estimate. */
  memUsedKib?: number;
  memFromGuest?: boolean;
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

/** Relay VPS that owns public IPs (GET /api/edges). */
export interface Edge {
  id: string;
  name: string;
  ssh: string;
  host: string;
  outIface: string;
  wgIface: string;
  node: string;
  subnet: string;
  network: string;
  /** 1 once the host key is trusted. */
  active: number;
  /** Last state push: null never, 1 ok, 0 failed. */
  syncOk: number | null;
  syncAt: number;
  syncError: string;
  publicKey: string | null;
  ips: number;
  assigned: number;
}

/** One finding of `kisavm-edge check`. */
export interface EdgeCheck {
  id: string;
  level: "error" | "warn" | "info";
  ok: boolean;
  detail: string;
}

/** POST /api/edges/:id/test */
export interface EdgeTest {
  fingerprint: string | null;
  trusted: boolean;
  check: { ok: boolean; subnet?: string; checks: EdgeCheck[] } | null;
  error: string;
  publicKey: string | null;
}

/** GET /api/public-ips */
export interface PublicIp {
  address: string;
  edgeId: string;
  edgeName: string | null;
  label: string;
  notes: string;
  /** libvirt uuid, null = free. */
  vm: string | null;
  vmName: string | null;
  hv: string | null;
  internal: string | null;
  mac: string | null;
  nicAdded: number;
  dedicated: number;
}

/** Result of an assignment. */
export interface PublicIpAssignment {
  address: string;
  internal: string;
  mac: string;
  nicAdded: boolean;
  live: boolean;
  antiSpoof: boolean;
  dedicated: boolean;
  warnings: string[];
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
