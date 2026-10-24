// storage.ts - Storage: pools, volumes, backups.
import type { HV } from "./types.js";
import { HVS, curHV } from "./hv.js";
import { run, sq, sshRaw, sshRun, virshCmd } from "./exec.js";
import { vmDisp } from "./store.js";
import { parseHvPoolPath } from "./lib.js";
import { BACKUP_DIR, BACKUP_KEEP } from "./config.js";
import { jobs } from "./jobs.js";
import { mkdirSync } from "node:fs";
import { audit, notify } from "./audit.js";
import { vmState } from "./vms.js";
import { parsePoolList, parseSnapshotList } from "./lib.js";
import { vmPool } from "./users.js";

export async function ensureBackupDir(hv: HV = curHV()): Promise<void> {
  if (hv.remote) {
    await sshRun(["mkdir", "-p", BACKUP_DIR], hv);
  } else {
    mkdirSync(BACKUP_DIR, { recursive: true });
  }
}

export async function volPath(pool: string, vol: string, _hv: HV = curHV()): Promise<string> {
  const r = await run(virshCmd(["vol-path", "--pool", pool, vol]));
  if (r.code !== 0) throw new Error(r.err || "volume not found");
  return r.out.split("\n")[0].trim();
}

/** Pool directory path (dir/fs) via `pool-dumpxml`. Null if not found. */
export async function poolDirPath(pool: string, hv: HV = curHV()): Promise<string | null> {
  const r = await run(virshCmd(["pool-dumpxml", pool], hv));
  if (r.code !== 0) return null;
  return parseHvPoolPath(r.out);
}

/** Notifies libvirt about a file dropped outside its control into a dir/fs pool
 * (downloaded base image, manual copy): without a rescan, `vol-info` stays
 * blind and the wizard blocks on "missing base image". Best-effort. */
export async function refreshPool(poolName: string, hv: HV = curHV()): Promise<boolean> {
  const r = await run(virshCmd(["pool-refresh", "--pool", poolName], hv));
  if (r.code !== 0) audit("cloud-fetch", poolName, "pool-refresh: " + (r.err || ("exit " + r.code)));
  return r.code === 0;
}

/** True if the volume has a backing store (cloud-init overlay). */
export async function volHasBacking(pool: string, vol: string, hv: HV = curHV()): Promise<boolean> {
  const r = await run(virshCmd(["vol-dumpxml", "--pool", pool, vol], hv));
  if (r.code !== 0) return false;
  return /<backingStore>\s*<path>[^<]+<\/path>/.test(r.out);
}

/** Writes a small file on the remote hypervisor (proven ISO upload pattern). */
export async function listBackups(name: string, hv: HV = curHV()): Promise<{ ok: boolean; rows?: Array<{ name: string; size: number }>; error?: string }> {
  await ensureBackupDir(hv);
  const r = hv.remote ? await sshRun(["ls", "-l", "--block-size=1", BACKUP_DIR], hv) : await run(["ls", "-l", "--block-size=1", BACKUP_DIR]);
  if (r.code !== 0) return { ok: true, rows: [] };
  const rows: Array<{ name: string; size: number }> = [];
  for (const line of r.out.split("\n")) {
    const m = line.match(/^([bcdlsp-])[rwxst-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+[\d:]+\s+(.+)$/);
    if (!m || m[1] !== "-" || !m[3].endsWith(".qcow2") || !m[3].startsWith(name + "-")) continue;
    rows.push({ name: m[3], size: Number(m[2]) });
  }
  rows.sort().reverse();
  return { ok: true, rows };
}

export function tsTag(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export async function runBackup(name: string, id: string, hv: HV = curHV()): Promise<void> {
  const j = jobs.get(id);
  const fail = (error: string) => {
    if (j) { j.done = true; j.error = error; }
    audit("backup", T + dname, "failed: " + error);
    notify("vm.backup", { hv: hv.name, vm: dname, ok: false, error });
  };
  const T = HVS.length > 1 ? hv.name + "/" : "";
  const dname = vmDisp(name);
  try {
    if ((await vmState(name, hv)).includes("running")) return fail("power off the VM first (disk is being written)");
    const srcPool = vmPool(name);
    const src = await volPath(srcPool, `${name}.qcow2`, hv).catch(() => null);
    if (!src) return fail(`volume ${srcPool}/${name}.qcow2 not found (VM not created by this panel?)`);
    await ensureBackupDir(hv);
    const file = `${name}-${tsTag()}.qcow2`;
    const dst = BACKUP_DIR + "/" + file;
    const args = ["qemu-img", "convert", "-O", "qcow2", src, dst];
    const r = hv.remote ? await sshRaw(args.map(sq).join(" "), hv) : await run(args);
    if (r.code !== 0) return fail("qemu-img: " + (r.err || ("exit " + r.code)));
    const list = await listBackups(name, hv);
    const rows = (list.rows ?? []).sort().reverse();
    for (const old of rows.slice(Math.max(1, BACKUP_KEEP))) {
      if (hv.remote) await sshRun(["rm", "-f", BACKUP_DIR + "/" + old.name], hv);
      else await run(["rm", "-f", BACKUP_DIR + "/" + old.name]);
    }
    if (j) { j.done = true; j.ok = true; j.result = { file, dir: BACKUP_DIR }; }
    audit("backup", T + dname, file + " ok");
    notify("vm.backup", { hv: hv.name, vm: dname, ok: true, file });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

export async function runRestore(name: string, file: string, id: string, hv: HV = curHV()): Promise<void> {
  const j = jobs.get(id);
  const fail = (error: string) => {
    if (j) { j.done = true; j.error = error; }
    audit("restore", T + dname, file + " failed: " + error);
    notify("vm.restored", { hv: hv.name, vm: dname, file, ok: false, error });
  };
  const T = HVS.length > 1 ? hv.name + "/" : "";
  const dname = vmDisp(name);
  try {
    if ((await vmState(name, hv)).includes("running")) return fail("power off the VM first");
    const dst = await volPath(vmPool(name), `${name}.qcow2`, hv).catch(() => null);
    if (!dst) return fail("target volume not found");
    const src = BACKUP_DIR + "/" + file;
    const args = ["qemu-img", "convert", "-O", "qcow2", src, dst];
    const r = hv.remote ? await sshRaw(args.map(sq).join(" "), hv) : await run(args);
    if (r.code !== 0) return fail("qemu-img: " + (r.err || ("exit " + r.code)));
    if (j) { j.done = true; j.ok = true; j.result = { file }; }
    audit("restore", T + dname, file + " ok");
    notify("vm.restored", { hv: hv.name, vm: dname, file, ok: true });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

// ---------- snapshot restore ----------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Clean snapshot restore (job). The old one-liner `virsh snapshot-revert`
 * ran while the guest was running: libvirt then pivots the live disk under
 * the running OS, which is exactly the "not clean" restore (and plain fails
 * when the snapshot has memory state or was taken while the VM was off).
 *
 * Here: graceful shutdown → wait for "shut off" → revert (retry with
 * `--force` for memory-state snapshots) → verify → restart the VM if it was
 * running before. Any failure restores the original power state.
 */
export async function runSnapshotRevert(name: string, snap: string, id: string, hv: HV = curHV()): Promise<void> {
  const j = jobs.get(id);
  const T = HVS.length > 1 ? hv.name + "/" : "";
  const dname = vmDisp(name);
  const fail = (error: string) => {
    if (j) { j.done = true; j.ok = false; j.error = error; }
    audit("revert", T + dname, snap + " failed: " + error);
    notify("vm.reverted", { hv: hv.name, vm: dname, snapshot: snap, ok: false, error });
  };
  try {
    const state = (await vmState(name, hv)).toLowerCase();
    if (!state) return fail("VM not found");
    if (/crashed/.test(state)) return fail("VM is crashed - force it off first, then restore");
    const wasUp = /running|paused|pmsuspended/.test(state);
    const warnings: string[] = [];

    if (wasUp) {
      const sd = await run(virshCmd(["shutdown", name], hv));
      if (sd.code !== 0) return fail("graceful shutdown failed: " + (sd.err || "exit " + sd.code));
      let off = false;
      for (let i = 0; i < 60; i++) {
        await sleep(1000);
        const st = (await vmState(name, hv).catch(() => "")).toLowerCase();
        if (/shut off/.test(st)) { off = true; break; }
      }
      if (!off) {
        return fail(
          "VM did not shut down within 60s - stop it manually (or force-off) and retry the restore"
        );
      }
    }

    let r = await run(virshCmd(["snapshot-revert", name, snap], hv));
    let forced = false;
    if (r.code !== 0) {
      // A snapshot that carries memory state refuses to revert on a shut-off
      // domain; --force restores the disk state (memory is simply discarded).
      const f = await run(virshCmd(["snapshot-revert", name, snap, "--force"], hv));
      if (f.code === 0) { r = f; forced = true; } else r = f;
    }
    if (r.code !== 0) {
      if (wasUp) await run(virshCmd(["start", name], hv));
      return fail(r.err || "snapshot-revert failed");
    }
    if (forced) warnings.push("memory state not restored (disk only)");

    // Soft verification: libvirt should now report `snap` as current.
    const cur = await run(virshCmd(["snapshot-current", name, "--name"], hv));
    const current = cur.code === 0 ? (cur.out.split("\n")[0] ?? "").trim() : "";
    if (current && current !== snap) warnings.push("libvirt reports current snapshot '" + current + "'");

    if (wasUp) {
      const st = await run(virshCmd(["start", name], hv));
      if (st.code !== 0) {
        warnings.push("restored, but restart failed: " + (st.err || "exit " + st.code));
      } else {
        let up = false;
        for (let i = 0; i < 30; i++) {
          await sleep(500);
          if (/running/.test((await vmState(name, hv).catch(() => "")).toLowerCase())) { up = true; break; }
        }
        if (!up) warnings.push("VM started but not running yet");
      }
    }

    if (j) {
      j.done = true;
      j.ok = true;
      j.result = { snapshot: snap, restarted: wasUp, warnings };
    }
    audit("revert", T + dname, snap + (warnings.length ? " (warnings: " + warnings.join("; ") + ")" : " ok"));
    notify("vm.reverted", { hv: hv.name, vm: dname, snapshot: snap, ok: true, warnings });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

// ---------- scheduled automatic snapshots ----------
// Named auto-YYYYMMDD-HHMM (sortable), disk-only + atomic: hot-safe.
// Retention: NEVER touch anything but auto-* (manual ones are sacred).
export async function runAutoSnapshot(name: string, keep: number, hv: HV = curHV()): Promise<void> {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const snap = `auto-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  const T = HVS.length > 1 ? hv.name + "/" : "";
  const dname = vmDisp(name);
  const ex = await run(virshCmd(["dominfo", name]));
  if (ex.code !== 0) {
    audit("snapshot", T + dname, "scheduled snapshot skipped: unknown VM");
    return;
  }
  const r = await run(virshCmd(["snapshot-create-as", name, snap, "--disk-only", "--atomic", "--description", "auto (scheduled)"]));
  if (r.code !== 0) {
    audit("snapshot", T + dname, `scheduled ${snap} failed: ${r.err}`);
    notify("vm.snapshot", { hv: hv.name, vm: dname, snapshot: snap, ok: false, error: r.err });
    return;
  }
  audit("snapshot", T + dname, `scheduled ${snap} ok`);
  notify("vm.snapshot", { hv: hv.name, vm: dname, snapshot: snap, ok: true, scheduled: true });
  // Retention: keep the `keep` most recent, delete older auto-* ones.
  try {
    const ls = await run(virshCmd(["snapshot-list", name]));
    if (ls.code !== 0) return;
    const auto = parseSnapshotList(ls.out)
      .map((s) => s.name)
      .filter((n) => n.startsWith("auto-"))
      .sort()
      .reverse();
    for (const old of auto.slice(Math.max(1, keep))) {
      const del = await run(virshCmd(["snapshot-delete", name, old]));
      audit("snapshot-delete", T + dname, `${old} (auto rotation) -> ${del.code === 0 ? "ok" : del.err}`);
    }
  } catch (e: any) {
    audit("snapshot-delete", T + dname, "auto rotation failed: " + (e?.message ?? e));
  }
}

// Resolves the storage pool before any volume creation: existence,
// active state (pool-start attempted if inactive), auto-fallback to the first pool
export async function resolvePool(requested?: string): Promise<{ ok: boolean; pool?: string; auto?: boolean; error?: string }> {
  const want = (requested ?? "").trim() || curHV().pool;
  const lp = await run(virshCmd(["pool-list", "--all"]));
  if (lp.code !== 0) return { ok: false, error: lp.err || "pool-list failed" };
  const pools = parsePoolList(lp.out);
  const names = pools.map((p) => p.name);
  const isActive = (n: string): boolean => pools.some((p) => p.name === n && /^active/i.test(p.state || ""));
  if (names.includes(want)) {
    if (isActive(want)) return { ok: true, pool: want };
    const st = await run(virshCmd(["pool-start", want]));
    if (st.code !== 0) return { ok: false, error: `pool '${want}' inactive (pool-start: ${st.err || "failed"})` };
    return { ok: true, pool: want };
  }
  const actives = pools.filter((p) => /^active/i.test(p.state || "")).map((p) => p.name);
  if (!requested && actives.length) return { ok: true, pool: actives[0], auto: true };
  const avail = names.length ? names.join(", ") : "(none)";
  return { ok: false, error: `pool '${want}' not found on hypervisor (pools: ${avail})` };
}
