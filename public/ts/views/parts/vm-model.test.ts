import { describe, expect, test } from "bun:test";
import {
  cpuPercent,
  countersOf,
  ratesBetween,
  pushPoint,
  seriesFromHistory,
  rangeWindowMs,
  lastValue,
  daysPreset,
  sortDays,
  validTime,
  scheduleWith,
  scheduleWithout,
  scheduleToggled,
  schedKeeps,
  parseMemMiB,
  memInput,
  parseDiskBytes,
  diskInput,
  validMigrateDest,
  validSnapName,
  defaultSnapName,
  isBusyRefusal,
  liveJobs,
  jobsOf,
  elapsed,
  sshCommand,
  sshJumpCommand,
  validSshUser,
  backupTime,
  JOB_MAX_AGE_MS,
  type Pt,
  type HistPoint,
} from "./vm-model.js";
import type { SchedEntry, StatsSample } from "../../core/types.js";

const sample = (t: number, cpuNs: number, rx = 0, tx = 0, rd = 0, wr = 0): StatsSample => ({
  ok: true,
  t,
  mem: {},
  stats: { cpuTimeNs: cpuNs, vcpus: 2, memCurrentKib: 0, memMaxKib: 0, net: [{ name: "net.0", rxBytes: rx, txBytes: tx, rxPkts: 0, txPkts: 0 }], block: [{ name: "block.0", rdBytes: rd, wrBytes: wr }] },
});

describe("cpu and rates", () => {
  test("cpu time in ns over vcpus", () => {
    // 1 s of busy time over 2 s on 2 vCPU = 25 %
    expect(cpuPercent(0, 1e9, 2, 2)).toBe(25);
    expect(cpuPercent(0, 10e9, 1, 1)).toBe(100); // clamped
    expect(cpuPercent(5, 4, 1, 1)).toBeNull(); // counter went back
    expect(cpuPercent(0, 1, 0, 1)).toBeNull();
    expect(cpuPercent(0, 1e9, 1, 0)).toBe(100); // vcpus unknown → 1
  });
  test("counters sum every NIC and disk", () => {
    const s = sample(1000, 7, 10, 20, 30, 40);
    s.stats.net.push({ name: "net.1", rxBytes: 1, txBytes: 2, rxPkts: 0, txPkts: 0 });
    expect(countersOf(s)).toEqual({ t: 1000, cpuNs: 7, rx: 11, tx: 22, rd: 30, wr: 40 });
  });
  test("rates: kbit/s for the network, KiB/s for the disks", () => {
    const a = countersOf(sample(0, 0, 0, 0, 0, 0));
    const b = countersOf(sample(2000, 2e9, 250_000, 125_000, 2048 * 2, 1024 * 10));
    const r = ratesBetween(a, b, 4)!;
    expect(r.cpu).toBe(25);
    expect(r.rx).toBe(1000); // 125 000 B/s = 1000 kbit/s
    expect(r.tx).toBe(500);
    expect(r.rd).toBe(2);
    expect(r.wr).toBe(5);
    expect(ratesBetween(null, b, 4)).toBeNull();
    expect(ratesBetween(b, b, 4)).toBeNull(); // dt = 0
  });
  test("a counter reset reads as zero, never negative", () => {
    const r = ratesBetween(countersOf(sample(0, 0, 900)), countersOf(sample(1000, 0, 100)), 1)!;
    expect(r.rx).toBe(0);
  });
});

describe("windows", () => {
  test("pushPoint keeps the window and skips garbage", () => {
    const a: Pt[] = [];
    pushPoint(a, 0, 1, 10_000);
    pushPoint(a, 5_000, NaN, 10_000);
    pushPoint(a, 5_000, 2, 10_000);
    pushPoint(a, 20_000, 3, 10_000);
    expect(a.map((p) => p.v)).toEqual([2, 3]); // t=0 dropped, keeps at least 2
    pushPoint(a, 10_000, 9, 10_000); // out of order
    expect(a.length).toBe(2);
  });
  test("pushPoint caps the number of points", () => {
    const a: Pt[] = [];
    for (let i = 0; i < 50; i++) pushPoint(a, i, i, 1e9, 10);
    expect(a.length).toBe(10);
    expect(a[0].v).toBe(40);
  });
  test("history points fill every series, nulls are gaps", () => {
    const pts: HistPoint[] = [
      { t: 1, cpu: 10, mem: 512, rx: 1, tx: 2, rd: 3, wr: 4, vcpus: 2 },
      { t: 2, cpu: null, mem: 600, rx: 1, tx: 2, rd: 3, wr: 4, vcpus: 2 },
    ];
    const s = seriesFromHistory(pts, rangeWindowMs("live"));
    expect(s.cpu.length).toBe(1);
    expect(lastValue(s.mem)).toBe(600);
    expect(lastValue([])).toBeNull();
  });
  test("range spans match the server", () => {
    expect(rangeWindowMs("live")).toBe(900_000);
    expect(rangeWindowMs("1h")).toBe(3_600_000);
    expect(rangeWindowMs("7d")).toBe(604_800_000);
  });
});

describe("schedules", () => {
  const cur: SchedEntry[] = [{ id: "a1", action: "backup", at: "03:00", days: [0, 6], enabled: true, keep: 3 }];
  test("day presets", () => {
    expect(daysPreset([0, 1, 2, 3, 4, 5, 6])).toBe("all");
    expect(daysPreset([5, 4, 3, 2, 1])).toBe("weekdays");
    expect(daysPreset([6, 0])).toBe("weekend");
    expect(daysPreset([1, 3])).toBeNull();
    expect(sortDays([0, 3, 1])).toEqual([1, 3, 0]);
  });
  test("time format", () => {
    expect(validTime("03:00")).toBe(true);
    expect(validTime("23:59")).toBe(true);
    expect(validTime("24:00")).toBe(false);
    expect(validTime("3:00")).toBe(false);
  });
  test("adding keeps the existing ids and clamps keep", () => {
    const out = scheduleWith(cur, { action: "snapshot", at: "01:30", days: [0, 1], keep: 99 });
    expect(out.length).toBe(2);
    expect(out[0]).toEqual(cur[0]);
    expect(out[1]).toEqual({ id: "", action: "snapshot", at: "01:30", days: [1, 0], enabled: true, keep: 30 });
    expect(scheduleWith([], { action: "start", at: "08:00", days: [1] })[0].keep).toBeUndefined();
    expect(schedKeeps("backup")).toBe(true);
    expect(schedKeeps("reboot")).toBe(false);
  });
  test("remove and toggle", () => {
    expect(scheduleWithout(cur, "a1")).toEqual([]);
    expect(scheduleToggled(cur, "a1", false)[0].enabled).toBe(false);
    expect(cur[0].enabled).toBe(true); // not mutated
  });
});

describe("input rules", () => {
  test("memory", () => {
    expect(parseMemMiB("4G")).toBe(4096);
    expect(parseMemMiB("4096")).toBe(4096);
    expect(parseMemMiB(" 1536 mib ")).toBe(1536);
    expect(parseMemMiB("2097152K")).toBe(2048);
    expect(parseMemMiB("4T")).toBeNull();
    expect(parseMemMiB("")).toBeNull();
    expect(parseMemMiB("0")).toBeNull();
    expect(memInput(8388608)).toBe("8G");
    expect(memInput(1572864)).toBe("1536M");
  });
  test("disk size", () => {
    expect(parseDiskBytes("60")).toBe(60 * 1024 ** 3);
    expect(parseDiskBytes("60G")).toBe(60 * 1024 ** 3);
    expect(parseDiskBytes("512m")).toBe(512 * 1024 ** 2);
    expect(parseDiskBytes("0")).toBeNull();
    expect(parseDiskBytes("1T")).toBeNull();
    expect(diskInput("60")).toBe("60G");
    expect(diskInput("60g")).toBe("60G");
  });
  test("migration destination", () => {
    expect(validMigrateDest("qemu+ssh://root@h2/system")).toBe(true);
    expect(validMigrateDest("--desturi=x://y")).toBe(false);
    expect(validMigrateDest("qemu+ssh:// h2")).toBe(false);
    expect(validMigrateDest("h2")).toBe(false);
    expect(validMigrateDest("qemu://")).toBe(false);
  });
  test("snapshot names", () => {
    expect(validSnapName("before-upgrade_1.2")).toBe(true);
    expect(validSnapName("with space")).toBe(false);
    expect(validSnapName("-x")).toBe(false);
    expect(validSnapName(defaultSnapName(new Date(2026, 0, 5, 9, 7)))).toBe(true);
    expect(defaultSnapName(new Date(2026, 0, 5, 9, 7))).toBe("snap-20260105-0907");
  });
  test("busy refusal is the 409 job message only", () => {
    expect(isBusyRefusal(409, "a backup/restore/snapshot job is running on this VM - retry when it is done")).toBe(true);
    expect(isBusyRefusal(409, "name 'x' already used")).toBe(false);
    expect(isBusyRefusal(500, "job is running")).toBe(false);
  });
});

describe("jobs and misc", () => {
  test("tracked jobs are validated, aged and scoped", () => {
    const now = 10 * JOB_MAX_AGE_MS;
    const ok = { id: "j1", kind: "backup", hv: "h", vm: "web", target: "", started: now - 1000 };
    const list = liveJobs([ok, { ...ok, id: "old", started: now - JOB_MAX_AGE_MS - 1 }, { ...ok, kind: "nope" }, null, "x"], now);
    expect(list.map((j) => j.id)).toEqual(["j1"]);
    expect(jobsOf(list, "h", "web").length).toBe(1);
    expect(jobsOf(list, "h2", "web").length).toBe(0);
  });
  test("elapsed", () => {
    expect(elapsed(0)).toBe("0:00");
    expect(elapsed(65_000)).toBe("1:05");
    expect(elapsed(3_725_000)).toBe("1:02:05");
  });
  test("ssh command", () => {
    expect(sshCommand("vm.example.org:2222", "u-1")).toBe("ssh -p 2222 u-1@vm.example.org");
    expect(sshCommand("vm.example.org:22", "u")).toBe("ssh u@vm.example.org");
    expect(sshCommand("vm.example.org", "u")).toBe("ssh u@vm.example.org");
    expect(sshCommand("[::1]:2200", "u")).toBe("ssh -p 2200 u@[::1]");
    expect(sshJumpCommand("vm.example.org:2222", "u-1")).toBe("ssh -J u-1@vm.example.org:2222 root@u-1");
    expect(sshJumpCommand("vm.example.org", "u-1", "debian")).toBe("ssh -J u-1@vm.example.org debian@u-1");
    expect(sshJumpCommand("[::1]:2200", "u")).toBe("ssh -J u@[::1]:2200 root@u");
    expect(sshJumpCommand("vm.example.org:2222", "u-1", "soren")).toBe("ssh -J u-1@vm.example.org:2222 soren@u-1");
    for (const ok of ["root", "soren", "_svc", "web-admin", "a.b"]) expect(validSshUser(ok)).toBe(true);
    for (const no of ["", "Root", "1user", "-x", "a b", "a;b", "x$(id)", "a".repeat(33)]) expect(validSshUser(no)).toBe(false);
  });
});

test("backup file names carry their creation time", () => {
  expect(backupTime("web", "web-20261113-031500.qcow2")).toBe(new Date(2026, 10, 13, 3, 15, 0).getTime());
  expect(backupTime("web", "web-prod-20261113-031500.qcow2")).toBeNull();
  expect(backupTime("web", "web-2026111-031500.qcow2")).toBeNull();
});
