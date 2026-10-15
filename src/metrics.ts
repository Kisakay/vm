// metrics.ts - Metrics persistence.
import { STATS_DB, STATS_INTERVAL_MS, STATS_RETENTION_DAYS } from "./config.js";
import { HVS, curHV } from "./hv.js";
import type { HV } from "./types.js";
import { run, virshCmd } from "./exec.js";
import { parseDomstats } from "../lib.js";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { readNet } from "./host.js";

export let mdb: Database | null = null;
export function metricsDb(): Database | null {
  if (!STATS_DB) return null;
  if (mdb) return mdb;
  try {
    mkdirSync(dirname(STATS_DB), { recursive: true });
    mdb = new Database(STATS_DB, { create: true });
    mdb.run("CREATE TABLE IF NOT EXISTS samples (t INTEGER, vm TEXT, cpu REAL, mem INTEGER, rx REAL, tx REAL, rd REAL, wr REAL, vcpus INTEGER)");
    mdb.run("CREATE INDEX IF NOT EXISTS idx_samples ON samples (vm, t)");
    // Host network counters (raw bytes, one row per iface per tick):
    // rates are derived at read time. Fed by recordHostNet on the same
    // interval, so the node panel has history without being left open.
    mdb.run("CREATE TABLE IF NOT EXISTS host_net (t INTEGER, hv TEXT, iface TEXT, rx INTEGER, tx INTEGER)");
    mdb.run("CREATE INDEX IF NOT EXISTS idx_host_net ON host_net (hv, iface, t)");
    try {
      mdb.run("ALTER TABLE samples ADD COLUMN hv TEXT DEFAULT 'default'");
    } catch {
      /* column already there */
    }
    // Verify instead of assuming: a non-conforming schema would
    // silently swallow every INSERT (eaten by the recordMetrics catch).
    const cols = mdb.query("PRAGMA table_info(samples)").all() as Array<{ name: string }>;
    for (const c of ["t", "vm", "cpu", "mem", "rx", "tx", "rd", "wr", "vcpus", "hv"]) {
      if (!cols.some((x) => x.name === c)) throw new Error(`incomplete schema (missing column ${c})`);
    }
    return mdb;
  } catch (e: any) {
    console.error("[stats] sqlite unavailable: " + (e?.message ?? e));
    return null;
  }
}

export const prevCounters = new Map<string, { t: number; cpu: number; rx: number; tx: number; rd: number; wr: number }>();
export let insertWarned = false;
export async function recordMetrics(hv: HV = curHV()): Promise<void> {
  const db = metricsDb();
  if (!db) return;
  try {
    const names = (await run(virshCmd(["list", "--name"], hv))).out.split("\n").map((s) => s.trim()).filter(Boolean);
    const now = Date.now();
    for (const name of names) {
      try {
        const ds = await run(virshCmd(["domstats", name, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"], hv));
        if (ds.code !== 0) continue;
        const s = parseDomstats(ds.out);
        const rx = s.net.reduce((a, n) => a + n.rxBytes, 0);
        const tx = s.net.reduce((a, n) => a + n.txBytes, 0);
        const rd = s.block.reduce((a, b) => a + b.rdBytes, 0);
        const wr = s.block.reduce((a, b) => a + b.wrBytes, 0);
        const key = hv.name + "/" + name;
        const p = prevCounters.get(key);
        let cpu = 0, rrx = 0, rtx = 0, rrd = 0, rwr = 0;
        if (p) {
          const dt = Math.max(1, (now - p.t) / 1000);
          cpu = Math.max(0, Math.min(100, ((s.cpuTimeNs - p.cpu) / (dt * 1e6) / Math.max(s.vcpus, 1)) * 100));
          rrx = Math.max(0, (rx - p.rx) / dt * 8 / 1000);
          rtx = Math.max(0, (tx - p.tx) / dt * 8 / 1000);
          rrd = Math.max(0, (rd - p.rd) / dt / 1024);
          rwr = Math.max(0, (wr - p.wr) / dt / 1024);
        }
        prevCounters.set(key, { t: now, cpu: s.cpuTimeNs, rx, tx, rd, wr });
        // Explicit columns: a drifted schema must never silently shift values.
        try {
          db.run("INSERT INTO samples (t,vm,cpu,mem,rx,tx,rd,wr,vcpus,hv) VALUES (?,?,?,?,?,?,?,?,?,?)", [now, name, cpu, Math.round(s.memCurrentKib / 1024), rrx, rtx, rrd, rwr, s.vcpus, hv.name]);
        } catch (e: any) {
          if (!insertWarned) {
            insertWarned = true;
            console.error("[stats] INSERT failed: " + (e?.message ?? e));
          }
        }
      } catch {
        /* a VM may disappear in the meantime */
      }
    }
    db.run("DELETE FROM samples WHERE t < ?", [now - STATS_RETENTION_DAYS * 86400 * 1000]);
  } catch (e: any) {
    console.error("[stats] record failed: " + (e?.message ?? e));
  }
}

if (STATS_DB && STATS_INTERVAL_MS > 0) {
  setInterval(() => {
    for (const hv of HVS) {
      void recordMetrics(hv).catch((e: any) => console.error("[stats] " + hv.name + ": " + (e?.message ?? e)));
      void recordHostNet(hv).catch((e: any) => console.error("[stats] net " + hv.name + ": " + (e?.message ?? e)));
    }
  }, STATS_INTERVAL_MS);
  console.error(`[stats] sqlite persistence ${STATS_DB} (every ${STATS_INTERVAL_MS / 1000}s, retention ${STATS_RETENTION_DAYS}d)`);
}

/** Background capture of per-interface byte counters (one readNet per tick,
 *  no 600ms double-read: rates are derived at read time). */
export async function recordHostNet(hv: HV = curHV()): Promise<void> {
  const db = metricsDb();
  if (!db) return;
  try {
    const ifaces = await readNet(hv);
    if (!ifaces.length) return;
    const now = Date.now();
    for (const n of ifaces) {
      try {
        db.run("INSERT INTO host_net (t,hv,iface,rx,tx) VALUES (?,?,?,?,?)", [now, hv.name, n.name, n.rx, n.tx]);
      } catch {
        /* single bad row must not kill the tick */
      }
    }
    db.run("DELETE FROM host_net WHERE t < ?", [now - STATS_RETENTION_DAYS * 86400 * 1000]);
  } catch (e: any) {
    console.error("[stats] host net failed: " + (e?.message ?? e));
  }
}

export interface HostNetSeries { name: string; rx: number[]; tx: number[]; times: number[] }

/** Per-iface throughput history (kbit/s, consecutive-sample rates,
 *  counter resets skipped). Downsampled to ~400 points per iface. */
export function hostNetHistory(hvName: string, sinceMs: number): HostNetSeries[] {
  const db = metricsDb();
  if (!db) return [];
  const rows = db.query("SELECT t,iface,rx,tx FROM host_net WHERE hv = ? AND t >= ? ORDER BY iface,t").all(hvName, sinceMs) as Array<{ t: number; iface: string; rx: number; tx: number }>;
  const byIface = new Map<string, Array<{ t: number; rx: number; tx: number }>>();
  for (const r of rows) {
    if (!Number.isFinite(r.t) || !Number.isFinite(r.rx) || !Number.isFinite(r.tx)) continue;
    const a = byIface.get(r.iface) ?? [];
    a.push({ t: r.t, rx: r.rx, tx: r.tx });
    byIface.set(r.iface, a);
  }
  const out: HostNetSeries[] = [];
  for (const [name, pts] of byIface) {
    const rx: number[] = [], tx: number[] = [], times: number[] = [];
    for (let i = 1; i < pts.length; i++) {
      const dt = (pts[i].t - pts[i - 1].t) / 1000;
      if (!(dt > 0)) continue;
      const drx = pts[i].rx - pts[i - 1].rx, dtx = pts[i].tx - pts[i - 1].tx;
      if (drx < 0 || dtx < 0) continue; // counter reset: skip the point
      rx.push((drx / dt) * 8 / 1000);
      tx.push((dtx / dt) * 8 / 1000);
      times.push(pts[i].t);
    }
    const stride = Math.max(1, Math.ceil(rx.length / 400));
    out.push({ name, rx: rx.filter((_, i) => i % stride === 0), tx: tx.filter((_, i) => i % stride === 0), times: times.filter((_, i) => i % stride === 0) });
  }
  return out.sort((a, b) => (b.rx[b.rx.length - 1] || 0) + (b.tx[b.tx.length - 1] || 0) - ((a.rx[a.rx.length - 1] || 0) + (a.tx[a.tx.length - 1] || 0)));
}

// ---------- scheduling (simple HH:MM + days format, no cron) ----------
// Nested format {hv: {vm: [...]}}; legacy flat files {vm: [...]}
// are migrated under the default hv (never overwritten without prior read).