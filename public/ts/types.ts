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
}

export interface DiskDev {
  type: string;
  device: string;
  target: string;
  source: string;
}

export interface VM {
  name: string;
  state: string;
  autostart: boolean;
  cpu: number;
  maxMemKiB: number;
  usedMemKiB: number;
  disks: DiskDev[];
  id: string;
  os: OsInfo;
  graphics: Graphics | null;
}

export interface IsoFile {
  path: string;
  size: number;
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
  net: { primary: string | null; rxRate: number; txRate: number; ifaces: HostIfaceRate[] };
  uptime: { sec: number; kernel: string };
}

export interface EnvInfo {
  mode: string;
  host: string | null;
  console: boolean;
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
  | "roadmap"
  | "settings"
  | "vm";
