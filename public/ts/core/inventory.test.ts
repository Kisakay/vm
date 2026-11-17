import { test, expect } from "bun:test";
import { normalizeContainer, containersOf, inventoryOf, machinesOf, vmStateKind, vmMachine, ctMachine, filterMachines, sortMachines, ledCounts, ctCpuPct, lastCpu, hostCores, hostMem, vmActions, ctActions, inScope, type Machine } from "./inventory.js";
import type { VM } from "./types.js";

const vm = (o: Partial<VM>): VM => ({ name: "v", uuid: "u", state: "running", autostart: false, cpu: 2, maxMemKiB: 4 * 1048576, usedMemKiB: 1048576, disks: [], id: "1", os: { family: "linux", label: "Debian 13" }, graphics: null, ...o });

test("VM states → kinds → LEDs", () => {
  expect(vmStateKind("running")).toBe("run");
  expect(vmStateKind("shut off")).toBe("off");
  expect(vmStateKind("in shutdown")).toBe("busy");
  expect(vmStateKind("paused")).toBe("pause");
  expect(vmStateKind("crashed")).toBe("crash");
  expect(vmMachine(vm({ state: "paused" })).led).toBe("frozen");
  expect(vmMachine(vm({ state: "crashed" })).led).toBe("fault");
});

test("VM memory: usage only while running", () => {
  const on = vmMachine(vm({}));
  expect(on.memTotalMiB).toBe(4096);
  expect(on.memUsedMiB).toBe(1024);
  expect(on.memPct).toBe(25);
  const off = vmMachine(vm({ state: "shut off", usedMemKiB: 4 * 1048576 }));
  expect(off.memUsedMiB).toBeNull();
  expect(off.memPct).toBeNull();
});

test("containers: tolerant normalisation, dedupe, absent list", () => {
  expect(normalizeContainer(null)).toBeNull();
  expect(normalizeContainer({ id: "ct-1" })?.name).toBe("ct-1");
  const c = normalizeContainer({ name: "db", state: "Running", cpu: "x", memMiB: 512, usage: { memBytes: 268435456, cpuNs: -3 }, ipv4: ["10.0.0.2", 3] })!;
  expect(c.state).toBe("running");
  expect(c.cpu).toBe(0);
  expect(c.usage?.cpuNs).toBe(0);
  expect(c.ipv4).toEqual(["10.0.0.2"]);
  const m = ctMachine(c);
  expect(m.memPct).toBe(50);
  expect(m.ip).toBe("10.0.0.2");
  expect(containersOf({ containers: [{ name: "a" }, { name: "a" }, 1] }).length).toBe(1);
  expect(containersOf({ vms: [] })).toEqual([]);
});

test("inventory → machines, pending first after sort", () => {
  const inv = inventoryOf({ vms: [vm({ name: "web" }), { bad: true }], containers: [{ name: "db", state: "stopped" }], pending: [{ id: "p1", display: "new", description: "", expiresAt: null, owner: "a@b.c", cpu: 2, mem: 2048, disk: 20, pool: "default", quota: null, createdAt: 0 }] });
  expect(inv.vms.length).toBe(1);
  const ms = machinesOf(inv);
  expect(ms.map((m) => m.key)).toEqual(["pending:p1", "vm:web", "ct:db"]);
  expect(sortMachines(ms, "name")[0].kind).toBe("pending");
  expect(ledCounts(ms)).toEqual({ run: 1, idle: 1, fault: 0, frozen: 0, busy: 1 });
});

test("filters: kind, text, owner scope", () => {
  const ms: Machine[] = [vmMachine(vm({ name: "web", owner: "me@x.com" })), vmMachine(vm({ name: "db", owner: "other@x.com", description: "postgres" })), ctMachine(normalizeContainer({ name: "cache", ipv4: ["10.1.2.3"] })!)];
  const ctx = { isAdmin: true, me: "me@x.com" };
  expect(filterMachines(ms, { q: "", kind: "ct", owner: "all" }, ctx).map((m) => m.name)).toEqual(["cache"]);
  expect(filterMachines(ms, { q: "", kind: "vm", owner: "all" }, ctx).length).toBe(2);
  expect(filterMachines(ms, { q: "POSTGRES", kind: "all", owner: "all" }, ctx).map((m) => m.name)).toEqual(["db"]);
  expect(filterMachines(ms, { q: "10.1.2", kind: "all", owner: "all" }, ctx).map((m) => m.name)).toEqual(["cache"]);
  expect(filterMachines(ms, { q: "", kind: "vm", owner: "mine" }, ctx).map((m) => m.name)).toEqual(["web"]);
  expect(inScope("x", "mine", false, "me")).toBe(true); // non-admin: scope ignored
});

test("sort by cpu puts the hottest first, ties by name (numeric)", () => {
  const ms = [vmMachine(vm({ name: "vm10" })), vmMachine(vm({ name: "vm2" })), vmMachine(vm({ name: "vm1" }))];
  const cpu = (m: Machine) => (m.name === "vm2" ? 80 : 10);
  expect(sortMachines(ms, "cpu", cpu).map((m) => m.name)).toEqual(["vm2", "vm1", "vm10"]);
  expect(sortMachines(ms, "name").map((m) => m.name)).toEqual(["vm1", "vm2", "vm10"]);
});

test("CPU maths", () => {
  expect(ctCpuPct(0, 1e9, 1000, 1)).toBe(100);
  expect(ctCpuPct(0, 1e9, 1000, 4)).toBe(25);
  expect(ctCpuPct(5, 1, 1000, 1)).toBeNull(); // counter reset
  expect(ctCpuPct(0, 1, 1000, null)).toBeNull();
  expect(lastCpu([{ t: 1000, cpu: 12 }, { t: 2000, cpu: 42 }], 2500)).toBe(42);
  expect(lastCpu([{ t: 0, cpu: 42 }], 1_000_000)).toBeNull(); // stale
  expect(lastCpu([], 0)).toBeNull();
  expect(hostCores({ "CPU(s)": "8" })).toBe(8);
  expect(hostCores({})).toBeNull();
  expect(hostMem({ total: 1000, free: 200, buffers: 100, cached: 100 })).toEqual({ total: 1000, used: 600, cache: 200 });
});

test("actions offered per state", () => {
  expect(vmActions("running")).toEqual(["shutdown", "reboot", "suspend", "destroy"]);
  expect(vmActions("shut off")).toEqual(["start"]);
  expect(vmActions("paused")).toEqual(["resume", "destroy"]);
  expect(ctActions("frozen")).toEqual(["unfreeze", "stop"]);
  expect(ctActions("error")).toEqual(["start", "kill"]);
});
