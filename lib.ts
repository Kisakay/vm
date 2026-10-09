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

export interface Graphics { type: string; port: number; listen: string }

// <graphics type='vnc' port='5901' autoport='yes' listen='0.0.0.0'>
export function parseGraphics(xml: string): Graphics | null {
  const g = xml.match(/<graphics\s+([^>]*?)\/?>/);
  if (!g) return null;
  const attr = (n: string) => g[1].match(new RegExp(n + "='([^']*)'"))?.[1] ?? g[1].match(new RegExp(n + '="([^"]*)"'))?.[1] ?? "";
  return { type: attr("type") || "?", port: Number(attr("port")) || 0, listen: attr("listen") || "" };
}
