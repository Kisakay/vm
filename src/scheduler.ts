// scheduler.ts: Scheduling + expirations.
import { SCHEDULE_FILE } from "./config.js";
import { hvByName, defaultHv } from "./hv.js";
import { udb, vmDisp } from "./store.js";
import { listPending, deletePending, listVmMeta } from "../users.js";
import { scheduleDue, todayStr, isExpired } from "../lib.js";
import type { ScheduleEntry } from "../lib.js";
import { run, virshCmd } from "./exec.js";
import { runAutoSnapshot, runBackup } from "./storage.js";
import { newJob } from "./jobs.js";
import { audit, notify } from "./audit.js";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type SchedFile = Record<string, Record<string, ScheduleEntry[]>>;
export function readSchedules(): SchedFile {
  try {
    if (!existsSync(SCHEDULE_FILE)) return {};
    const j = JSON.parse(readFileSync(SCHEDULE_FILE, "utf8")) as unknown;
    if (!j || typeof j !== "object") return {};
    const o = j as Record<string, unknown>;
    const first = Object.values(o)[0];
    if (Array.isArray(first)) return { [defaultHv().name]: o as Record<string, ScheduleEntry[]> };
    return o as SchedFile;
  } catch {
    return {};
  }
}

export function writeSchedules(all: SchedFile): void {
  mkdirSync(dirname(SCHEDULE_FILE), { recursive: true });
  writeFileSync(SCHEDULE_FILE, JSON.stringify(all, null, 2));
}

export const schedDone = new Map<string, string>();
setInterval(() => {
  try {
    const all = readSchedules();
    const now = new Date();
    const stamp = now.toISOString().slice(0, 16);
    for (const [hvName, byVm] of Object.entries(all)) {
      const hv = hvByName(hvName) ?? defaultHv();
      if (!byVm || typeof byVm !== "object") continue;
      for (const [vm, list] of Object.entries(byVm)) {
      const dvm = vmDisp(vm);
      for (const e of scheduleDue(Array.isArray(list) ? list : [], now)) {
        const key = hv.name + "/" + vm + "/" + e.id;
        if (schedDone.get(key) === stamp) continue;
        schedDone.set(key, stamp);
        void (async () => {
          if (e.action === "snapshot") {
            await runAutoSnapshot(vm, e.keep ?? 7, hv);
            return;
          }
          if (e.action === "backup") {
            // qcow2 backup = VM must be powered off; if it is running, runBackup
            // records it as an explicit failure (snapshots are the live path).
            const id = newJob(`scheduled backup ${hv.name}/${dvm}`);
            audit("schedule", hv.name + "/" + dvm, `scheduled backup started (job ${id})`);
            await runBackup(vm, id, hv);
            return;
          }
          const r = await run(virshCmd([e.action, vm], hv));
          audit("schedule", hv.name + "/" + dvm, `${e.action} (${e.at}) -> ${r.code === 0 ? "ok" : r.err}`);
          notify("vm.scheduled", { hv: hv.name, vm: dvm, action: e.action, ok: r.code === 0 });
        })();
      }
      }
    }
    // Expiration (dates, not times): expired pendings cancelled, expired
    // VMs powered off (once a day, best-effort).
    void (async () => {
    try {
      if (udb()) {
        const today = todayStr();
        for (const pd of listPending()) {
          if (!isExpired(pd.expiresAt, today)) continue;
          const key = "exp-pending/" + pd.id;
          if (schedDone.get(key) === today) continue;
          schedDone.set(key, today);
          deletePending(pd.id);
          audit("expiry", pd.display, "pending cancelled (date exceeded)");
          notify("vm.expired", { vm: pd.display, pending: true });
        }
        for (const m of listVmMeta()) {
          if (!isExpired(m.expiresAt, today)) continue;
          const key = "exp-vm/" + m.vm;
          if (schedDone.get(key) === today) continue;
          const st = await run(virshCmd(["dominfo", m.vm]));
          if (st.code !== 0) continue;
          if (!/State:\s*running/i.test(st.out)) {
            schedDone.set(key, today);
            continue;
          }
          const r = await run(virshCmd(["shutdown", m.vm]));
          if (r.code === 0) schedDone.set(key, today);
          audit("expiry", vmDisp(m.vm), r.code === 0 ? "powered off (date exceeded)" : "shutdown failed: " + (r.err || ""));
          notify("vm.expired", { vm: vmDisp(m.vm), ok: r.code === 0 });
        }
      }
    } catch (e: any) {
      console.error("[expiry] " + (e?.message ?? e));
    }
    })();
  } catch (e: any) {
    console.error("[sched] " + (e?.message ?? e));
  }
}, 30_000);