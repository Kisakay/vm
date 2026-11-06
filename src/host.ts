// host.ts - Counters + host stats.
import type { HV } from "./types.js";
import { curHV } from "./hv.js";
import { run, virshCmd, sshRun } from "./exec.js";
import { parseDommemstat, parsePoolInfo, parseProcNetDev } from "./lib.js";
import { parseDominfo } from "./vms.js";
import { HOST_IFACE, POOL_ALERT_PCT } from "./config.js";
import { readFileSync } from "node:fs";

export async function readNet(hv: HV = curHV()): Promise<Array<{ name: string; rx: number; tx: number }>> {
  if (hv.remote) {
    const r = await sshRun(["cat", "/proc/net/dev"], hv);
    return r.code === 0 ? parseProcNetDev(r.out) : [];
  }
  try {
    return parseProcNetDev(readFileSync("/proc/net/dev", "utf8"));
  } catch {
    return [];
  }
}

export async function readUptime(hv: HV = curHV()): Promise<{ sec: number; kernel: string }> {
  if (hv.remote) {
    const [u, k] = await Promise.all([sshRun(["cat", "/proc/uptime"], hv), sshRun(["uname", "-r"], hv)]);
    return { sec: Math.floor(Number(u.out.split(/\s+/)[0]) || 0), kernel: (k.out.split("\n")[0] || "").trim() };
  }
  let sec = 0;
  try {
    sec = Math.floor(Number(readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]));
  } catch {}
  const kr = await run(["uname", "-r"]);
  return { sec, kernel: kr.code === 0 ? kr.out.split("\n")[0].trim() : "" };
}

// ---------- qcow2 backups (powered-off VM required) ----------
/** Host stats (same content as GET /api/host/stats): HTTP and live channel. */
export async function getHostStats(): Promise<{
  info: Record<string, string>; mem: Record<string, number>; cpuPct: number;
  pool: { capacity: number; allocation: number; available: number } | null;
  poolAlert: number;
  net: { primary: string | null; rxRate: number; txRate: number; ifaces: Array<{ name: string; rxRate: number; txRate: number }> };
  uptime: { sec: number; kernel: string };
}> {
  const [info, mem, c1, pool] = await Promise.all([
    run(virshCmd(["nodeinfo"])),
    run(virshCmd(["nodememstats"])),
    run(virshCmd(["nodecpustats"])),
    run(virshCmd(["pool-info", curHV().pool])),
  ]);
  if (info.code !== 0) throw new Error(info.err || "nodeinfo failed");
  const t1 = Date.now();
  const [net1, up] = await Promise.all([readNet(), readUptime()]);
  await new Promise((r) => setTimeout(r, 600));
  const [c2, net2] = await Promise.all([run(virshCmd(["nodecpustats"])), readNet()]);
  const dt = Math.max(0.2, (Date.now() - t1) / 1000);
  const kv = (t: string) => {
    const m: Record<string, string> = {};
    for (const l of t.split("\n")) {
      const mm = l.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(\S+)/);
      if (mm) m[mm[1]] = mm[2];
    }
    return m;
  };
  const a = kv(c1.out), b = kv(c2.out);
  const tot = (o: Record<string, string>) => ["user", "system", "idle", "iowait"].reduce((s, k) => s + (Number(o[k]) || 0), 0);
  const dtot = tot(b) - tot(a), didle = (Number(b.idle) || 0) - (Number(a.idle) || 0);
  const cpuPct = dtot > 0 ? Math.max(0, Math.min(100, (1 - didle / dtot) * 100)) : 0;
  const m2: Record<string, { rx: number; tx: number }> = {};
  for (const n of net2) m2[n.name] = { rx: n.rx, tx: n.tx };
  const ifaces = net1.filter((n) => m2[n.name]).map((n) => ({
    name: n.name,
    rxRate: Math.max(0, (m2[n.name].rx - n.rx) / dt),
    txRate: Math.max(0, (m2[n.name].tx - n.tx) / dt),
  }));
  const virt = /^(lo|vnet\d*|virbr\d*|docker\d*|br-[0-9a-f]+|veth[0-9a-f]+|tap\d*)$/;
  // HOST_IFACE wins when it is actually present (a renamed NIC must not pin
  // the card to a stale name): otherwise fall back to the busiest physical one.
  const primary = (HOST_IFACE ? ifaces.find((i) => i.name === HOST_IFACE) : undefined)
    ?? ifaces.find((i) => !virt.test(i.name) && i.rxRate + i.txRate > 0)
    ?? ifaces.find((i) => !virt.test(i.name)) ?? ifaces[0] ?? null;
  const poolInfo = pool.code === 0 ? parsePoolInfo(pool.out) : null;
  const poolPct = poolInfo && poolInfo.capacity ? (poolInfo.allocation / poolInfo.capacity) * 100 : 0;
  return {
    info: parseDominfo(info.out), mem: parseDommemstat(mem.out),
    cpuPct: Math.round(cpuPct * 10) / 10,
    pool: poolInfo,
    poolAlert: poolPct >= POOL_ALERT_PCT ? Math.round(poolPct) : 0,
    net: {
      primary: primary?.name ?? null,
      rxRate: ifaces.reduce((s, i) => s + i.rxRate, 0),
      txRate: ifaces.reduce((s, i) => s + i.txRate, 0),
      ifaces,
    },
    uptime: up,
  };
}
