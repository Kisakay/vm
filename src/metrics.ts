// metrics.ts: Metrics persistence.
import { STATS_DB, STATS_INTERVAL_MS, STATS_RETENTION_DAYS } from "./config.js";
import { HVS, curHV } from "./hv.js";
import type { HV } from "./types.js";
import { run, virshCmd } from "./exec.js";
import { parseDomstats } from "../lib.js";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export let mdb: Database | null = null;
export function metricsDb(): Database | null {
  if (!STATS_DB) return null;
  if (mdb) return mdb;
  try {
    mkdirSync(dirname(STATS_DB), { recursive: true });
    mdb = new Database(STATS_DB, { create: true });
    mdb.run("CREATE TABLE IF NOT EXISTS samples (t INTEGER, vm TEXT, cpu REAL, mem INTEGER, rx REAL, tx REAL, rd REAL, wr REAL, vcpus INTEGER)");
    mdb.run("CREATE INDEX IF NOT EXISTS idx_samples ON samples (vm, t)");
    try {
      mdb.run("ALTER TABLE samples ADD COLUMN hv TEXT DEFAULT 'default'");
    } catch {
      /* column already there */
    }
    // Verifies instead of assuming: a non-conforming schema would make
    // every INSERT silent (swallowed by the catch in recordMetrics).
    const cols = mdb.query("PRAGMA table_info(samples)").all() as Array<{ name: string }>;
    for (const c of ["t", "vm", "cpu", "mem", "rx", "tx", "rd", "wr", "vcpus", "hv"]) {
      if (!cols.some((x) => x.name === c)) throw new Error(`incomplete schema (column ${c} missing)`);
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
        // Explicit columns: a drifted schema must never shift values silently.
        try {
          db.run("INSERT INTO samples (t,vm,cpu,mem,rx,tx,rd,wr,vcpus,hv) VALUES (?,?,?,?,?,?,?,?,?,?)", [now, name, cpu, Math.round(s.memCurrentKib / 1024), rrx, rtx, rrd, rwr, s.vcpus, hv.name]);
        } catch (e: any) {
          if (!insertWarned) {
            insertWarned = true;
            console.error("[stats] INSERT impossible: " + (e?.message ?? e));
          }
        }
      } catch {
        /* a VM may disappear in the meantime */
      }
    }
    db.run("DELETE FROM samples WHERE t < ?", [now - STATS_RETENTION_DAYS * 86400 * 1000]);
  } catch (e: any) {
    console.error("[stats] save failed: " + (e?.message ?? e));
  }
}

if (STATS_DB && STATS_INTERVAL_MS > 0) {
  setInterval(() => {
    for (const hv of HVS) void recordMetrics(hv).catch((e: any) => console.error("[stats] " + hv.name + ": " + (e?.message ?? e)));
  }, STATS_INTERVAL_MS);
  console.error(`[stats] sqlite persistence ${STATS_DB} (every ${STATS_INTERVAL_MS / 1000}s, retention ${STATS_RETENTION_DAYS}d)`);
}

// ---------- scheduling (simple HH:MM + days format, no cron) ----------
// Nested format {hv: {vm: [...]}}; old flat files {vm: [...]}
// are migrated under the default hv (never overwritten without a prior read).