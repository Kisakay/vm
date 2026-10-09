// Pure parsers (testable) for virsh output. No side effects.
export interface NetStat { name: string; rxBytes: number; txBytes: number; rxPkts: number; txPkts: number }
export interface BlockStat { name: string; rdBytes: number; wrBytes: number }
export interface DomStats {
  cpuTimeNs: number; vcpus: number;
  memCurrentKib: number; memMaxKib: number;
  net: NetStat[]; block: BlockStat[];
}

const num = (v: string | undefined): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

// parse `virsh domstats --cpu-total --balloon --vcpu --interface --block`
export function parseDomstats(out: string): DomStats {
  const kv: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9_.-]+)=(\S+)\s*$/);
    if (m) kv[m[1]] = m[2];
  }
  const nets: Record<string, NetStat> = {};
  const blocks: Record<string, BlockStat> = {};
  for (const [k, v] of Object.entries(kv)) {
    let m = k.match(/^(net\.\d+)\.(rx\.bytes|tx\.bytes|rx\.pkts|tx\.pkts)$/);
    if (m) {
      const n = (nets[m[1]] ??= { name: m[1], rxBytes: 0, txBytes: 0, rxPkts: 0, txPkts: 0 });
      if (m[2] === "rx.bytes") n.rxBytes = num(v);
      if (m[2] === "tx.bytes") n.txBytes = num(v);
      if (m[2] === "rx.pkts") n.rxPkts = num(v);
      if (m[2] === "tx.pkts") n.txPkts = num(v);
      continue;
    }
    m = k.match(/^(block\.\d+)\.(rd\.bytes|wr\.bytes)$/);
    if (m) {
      const b = (blocks[m[1]] ??= { name: m[1], rdBytes: 0, wrBytes: 0 });
      if (m[2] === "rd.bytes") b.rdBytes = num(v);
      else b.wrBytes = num(v);
    }
  }
  return {
    cpuTimeNs: num(kv["cpu.time"]),
    vcpus: num(kv["vcpu.current"]) || num(kv["vcpu.maximum"]) || 1,
    memCurrentKib: num(kv["balloon.current"]),
    memMaxKib: num(kv["balloon.maximum"]),
    net: Object.values(nets),
    block: Object.values(blocks),
  };
}

// parse `virsh dommemstat` ("key value" lines)
export function parseDommemstat(out: string): Record<string, number> {
  const m: Record<string, number> = {};
  for (const line of out.split("\n")) {
    const mm = line.match(/^\s*([a-z_]+)\s+(\d+)/);
    if (mm) m[mm[1]] = Number(mm[2]);
  }
  return m;
}

export interface OsInfo { family: "windows" | "linux" | "other"; label: string }

// OS detection from `virsh dumpxml` (+ name as fallback).
// virt-install writes the detected os-variant in the libosinfo metadata.
export function detectOS(xml: string, name: string): OsInfo {
  const low = (xml + "\n" + name).toLowerCase();
  const meta = xml.match(/libosinfo:os[^>]*id="([^"]+)"/)?.[1]?.toLowerCase() ?? "";
  const desc = (xml.match(/<description>([\s\S]*?)<\/description>/)?.[1] ?? "").toLowerCase();
  const hay = meta + " " + desc + " " + low;
  if (/microsoft|win1[01]|win11|windows|win2k|win-/.test(hay)) {
    const v = hay.match(/windows\s?(11|10|8\.1|8|7|xp|server\s?\d*)/)?.[0] ?? "Windows";
    return { family: "windows", label: v.replace(/\s+/g, " ").trim().replace(/^./, (c) => c.toUpperCase()) };
  }
  const distro: Array<[RegExp, string]> = [
    [/ubuntu/, "Ubuntu"], [/debian/, "Debian"], [/fedora/, "Fedora"],
    [/rhel|red hat|centos|rocky|alma/, "RHEL"], [/arch/, "Arch"], [/nixos/, "NixOS"],
    [/opensuse|sles/, "openSUSE"], [/gentoo/, "Gentoo"], [/alpine/, "Alpine"],
    [/freebsd/, "FreeBSD"], [/macos|darwin/, "macOS"],
  ];
  for (const [re, label] of distro) if (re.test(hay)) return { family: "linux", label };
  if (/linux/.test(hay)) return { family: "linux", label: "Linux" };
  return { family: "other", label: "Other" };
}

export interface Graphics { type: string; port: number; listen: string };

// <graphics type='vnc' port='5901' autoport='yes' listen='0.0.0.0'>
export function parseGraphics(xml: string): Graphics | null {
  const g = xml.match(/<graphics\s+([^>]*?)\/?>/);
  if (!g) return null;
  const attr = (n: string) => g[1].match(new RegExp(n + "='([^']*)'"))?.[1] ?? g[1].match(new RegExp(n + '="([^"]*)"'))?.[1] ?? "";
  return { type: attr("type") || "?", port: Number(attr("port")) || 0, listen: attr("listen") || "" };
}

export interface DiskDev { type: string; device: string; target: string; source: string }

// parse `virsh domblklist --details` (header + lines)
export function parseDomblklist(out: string): DiskDev[] {
  const rows: DiskDev[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S.*?)\s*$/);
    if (!m) continue;
    if (/^type$/i.test(m[1]) || /^-+$/.test(m[1])) continue;
    rows.push({ type: m[1], device: m[2], target: m[3], source: m[4] });
  }
  return rows;
}

export interface IsoFile { path: string; size: number };

// parse `ls -l --block-size=1` (regular .iso files, names with spaces OK,
// day/month order varies with the locale).
export function parseLsL(out: string, dir: string): IsoFile[] {
  const rows: IsoFile[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^([bcdlsp-])[rwxst-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+[\d:]+\s+(.+)$/);
    if (!m || m[1] !== "-") continue;
    if (!m[3].toLowerCase().endsWith(".iso")) continue;
    rows.push({ path: dir + "/" + m[3], size: Number(m[2]) });
  }
  return rows;
}

export interface Snapshot { name: string; created: string; state: string }

// parse `virsh snapshot-list` (table Name / Creation Time / State)
export function parseSnapshotList(out: string): Snapshot[] {
  const rows: Snapshot[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\S+)\s+(.+?)\s+(\S+)\s*$/);
    if (!m) continue;
    if (/^name$/i.test(m[1]) || /^-+$/.test(m[1])) continue;
    rows.push({ name: m[1], created: m[2], state: m[3] });
  }
  return rows;
}

// Safe ISO file name (basename, .iso, no shell characters).
export function sanitizeIsoName(input: string): string {
  const name = (input.split(/[\\/]/).pop() ?? "").trim();
  if (!name.toLowerCase().endsWith(".iso")) throw new Error("the file must have the .iso extension");
  if (name.length > 128 || name.length <= 4) throw new Error("invalid file name");
  if (name.startsWith("-") || name.startsWith(".")) throw new Error("invalid file name");
  if (!/^[A-Za-z0-9._+() @-]+$/.test(name)) throw new Error("invalid name (a-z, 0-9, spaces, . _ + ( ) @ -)");
  return name;
}
