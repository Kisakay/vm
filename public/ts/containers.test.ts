// Pure container helpers: state, usage, filters, payload, limits.
import {
  ctStateKind,
  ctActions,
  ctActionNeedsConfirm,
  normalizeContainer,
  containersOf,
  ctMemUse,
  usageLevel,
  fmtMiB,
  showsVms,
  showsCts,
  inScope,
  ctMatches,
  filterContainers,
  ctSortVal,
  ctTotals,
  parseSizeMiB,
  sizeArg,
  limitsBody,
  validName,
  sshKeyLines,
  incusAvailable,
  imageTakesKeys,
} from "./containers.js";
import type { Container } from "./types.js";

let fails = 0;
const eq = (got: unknown, want: unknown, label: string) => {
  const c = JSON.stringify(got) === JSON.stringify(want);
  console.log((c ? "ok  - " : "FAIL- ") + label + (c ? "" : " → " + JSON.stringify(got) + " ≠ " + JSON.stringify(want)));
  if (!c) fails++;
};

const mk = (o: Partial<Container>): Container =>
  normalizeContainer({ name: "ct", id: "ct-000000000000", state: "running", cpu: 2, memMiB: 2048, diskGiB: 10, ...o }) as Container;

// State classification.
eq(ctStateKind("running"), "run", "running → run");
eq(ctStateKind("Running"), "run", "case ignored");
eq(ctStateKind("frozen"), "pause", "frozen → pause");
eq(ctStateKind("stopped"), "off", "stopped → off");
eq(ctStateKind("error"), "crash", "error → crash");
eq(ctStateKind("unknown"), "unknown", "unknown");
eq(ctStateKind(undefined), "unknown", "undefined → unknown");
eq(ctActions("running"), ["stop", "restart", "freeze"], "running actions");
eq(ctActions("frozen"), ["unfreeze", "stop"], "frozen actions");
eq(ctActions("stopped"), ["start"], "stopped actions");
eq(ctActions("error"), ["start", "kill"], "error actions");
eq(ctActionNeedsConfirm("start"), false, "start without confirmation");
eq(ctActionNeedsConfirm("stop") && ctActionNeedsConfirm("restart") && ctActionNeedsConfirm("freeze"), true, "stop/restart/freeze confirmed");

// Payload normalisation / merging.
const full = normalizeContainer({
  kind: "container",
  name: "web-ct",
  id: "ct-1a2b3c4d5e6f",
  state: "Running",
  image: "Debian 13 (trixie)",
  os: { family: "linux", label: "Debian" },
  cpu: 2,
  memMiB: 2048,
  diskGiB: 10,
  usage: { cpuNs: 1, memBytes: 104857600, diskBytes: 2, rxBytes: 3, txBytes: 4, procs: 23 },
  ipv4: ["10.42.0.17"],
  createdAt: "2026-11-17T08:00:00Z",
  owner: null,
  description: "",
  expiresAt: null,
});
eq(full?.state, "running", "state normalized to lowercase");
eq(full?.usage?.procs, 23, "usage kept");
eq(full?.owner, null, "owner null kept");
eq(full?.description, null, "empty description → null");
const partial = normalizeContainer({ name: "x" });
eq(
  [partial?.cpu, partial?.memMiB, partial?.usage, partial?.ipv4, partial?.os.label, partial?.state, partial?.id],
  [0, 0, null, [], "Linux", "unknown", "x"],
  "partial object: neutral values, never NaN/undefined"
);
eq(normalizeContainer({ cpu: 2 }), null, "no name → ignored");
eq(normalizeContainer(null), null, "null → ignored");
eq(normalizeContainer({ name: "n", cpu: "abc", memMiB: -5, ipv4: ["1.2.3.4", 7, ""] })?.ipv4, ["1.2.3.4"], "ipv4 filtered");
eq(normalizeContainer({ name: "n", cpu: "abc", memMiB: -5 })?.cpu, 0, "invalid cpu → 0");
eq(containersOf({ vms: [] }), [], "payload without containers (old backend) → []");
eq(containersOf({ containers: "nope" }), [], "containers not an array → []");
eq(containersOf(null), [], "payload null → []");
eq(containersOf({ containers: [{ name: "a" }, { name: "a" }, { name: "b" }, 3] }).map((c) => c.name), ["a", "b"], "duplicates and junk dropped");

// Usage.
eq(ctMemUse(mk({ usage: { cpuNs: 0, memBytes: 512 * 1048576, diskBytes: 0, rxBytes: 0, txBytes: 0, procs: 1 } })), { usedMiB: 512, limitMiB: 2048, pct: 25 }, "RAM 512/2048 = 25 %");
eq(ctMemUse(mk({ state: "stopped", usage: { cpuNs: 0, memBytes: 512 * 1048576, diskBytes: 0, rxBytes: 0, txBytes: 0, procs: 0 } })), { usedMiB: 0, limitMiB: 2048, pct: null }, "stopped: no usage");
eq(ctMemUse(mk({ memMiB: 0, usage: { cpuNs: 0, memBytes: 1048576 * 300, diskBytes: 0, rxBytes: 0, txBytes: 0, procs: 1 } })).pct, null, "no limit: no %");
eq(ctMemUse(mk({ memMiB: 100, usage: { cpuNs: 0, memBytes: 1048576 * 300, diskBytes: 0, rxBytes: 0, txBytes: 0, procs: 1 } })).pct, 100, "capped at 100 %");
eq(ctMemUse(mk({ usage: null })).usedMiB, 0, "usage absent → 0");
eq([usageLevel(null), usageLevel(50), usageLevel(70), usageLevel(90)], ["", "", "warn", "crit"], "bar thresholds");
const U = { m: "MiB", g: "GiB" };
eq([fmtMiB(512, U), fmtMiB(2048, U), fmtMiB(1536, U), fmtMiB(NaN, U)], ["512 MiB", "2 GiB", "1.5 GiB", "0 MiB"], "fmtMiB");

// Kind / owner / text filters.
eq([showsVms("all"), showsVms("vm"), showsVms("ct")], [true, true, false], "VM filter");
eq([showsCts("all"), showsCts("vm"), showsCts("ct")], [true, false, true], "container filter");
eq(inScope("a@x", "mine", true, "A@x"), true, "mine (case ignored)");
eq(inScope("b@x", "mine", true, "a@x"), false, "mine excludes others");
eq(inScope(null, "others", true, "a@x"), true, "others includes unassigned");
eq(inScope("b@x", "mine", false, "a@x"), true, "non-admin: no owner filter");
eq(inScope("b@x", "mine", true, null), true, "no email: no filter");
const web = mk({ name: "web", image: "Debian 13", ipv4: ["10.0.0.5"], description: "Front nginx" });
eq([ctMatches(web, ""), ctMatches(web, "WEB"), ctMatches(web, "debian"), ctMatches(web, "10.0.0"), ctMatches(web, "nginx"), ctMatches(web, "zzz")], [true, true, true, true, true, false], "text filter: name, image, IP, description");
const list = [web, mk({ name: "db", owner: "me@x" }), mk({ name: "ci", owner: "other@x" })];
eq(filterContainers(list, { q: "", kind: "vm", scope: "all", isAdmin: true, me: "me@x" }).length, 0, "VM type: no containers");
eq(filterContainers(list, { q: "", kind: "ct", scope: "mine", isAdmin: true, me: "me@x" }).map((c) => c.name), ["db"], "containers + mine");
eq(filterContainers(list, { q: "", kind: "all", scope: "others", isAdmin: true, me: "me@x" }).map((c) => c.name), ["web", "ci"], "all + others");
eq([ctSortVal(web, "mem"), ctSortVal(web, "state"), ctSortVal(web, "name")], [2048 * 1024, 0, "web"], "sort keys compatible with VMs");

// Totals (dashboard).
eq(
  ctTotals([
    mk({ cpu: 2, memMiB: 1024, usage: { cpuNs: 0, memBytes: 100 * 1048576, diskBytes: 0, rxBytes: 0, txBytes: 0, procs: 1 } }),
    mk({ state: "stopped", cpu: 0, memMiB: 0 }),
  ]),
  { count: 2, running: 1, cpu: 2, cpuUnlimited: 1, memMiB: 1024, memUnlimited: 1, memUsedMiB: 100 },
  "totals: limits ≠ reservations, unlimited counted separately"
);

// Sizes / limits editor.
eq([parseSizeMiB("2G"), parseSizeMiB("512M"), parseSizeMiB("10 GiB"), parseSizeMiB("1.5g"), parseSizeMiB("2048"), parseSizeMiB("1T")], [2048, 512, 10240, 1536, 2048, 1048576], "tailles");
eq([parseSizeMiB(""), parseSizeMiB("abc"), parseSizeMiB("0G"), parseSizeMiB("-2G")], [null, null, null, null], "invalid sizes");
eq([sizeArg(2048), sizeArg(1536)], ["2G", "1536M"], "size → API argument");
const cur = { cpu: 2, memMiB: 2048, diskGiB: 10 };
eq(limitsBody(cur, { cpu: "4", memory: "2G", disk: "10" }), { ok: true, body: { cpu: 4 } }, "only what changes is sent");
eq(limitsBody(cur, { cpu: "2", memory: "4G", disk: "20" }), { ok: true, body: { memory: "4G", disk: "20G" } }, "RAM + disk (GiB by default)");
eq(limitsBody(cur, { cpu: "2", memory: "2G", disk: "5" }), { ok: false, error: "disk_shrink" }, "disk: never shrink");
eq(limitsBody(cur, { cpu: "0", memory: "", disk: "" }), { ok: false, error: "cpu" }, "cpu out of range");
eq(limitsBody(cur, { cpu: "", memory: "lots", disk: "" }), { ok: false, error: "memory" }, "unreadable RAM");
eq(limitsBody(cur, { cpu: "2", memory: "2048M", disk: "10G" }), { ok: false, error: "nothing" }, "nothing to change");
eq(limitsBody({ cpu: 0, memMiB: 0, diskGiB: 0 }, { cpu: "1", memory: "", disk: "8" }), { ok: true, body: { cpu: 1, disk: "8G" } }, "from unlimited / pool default");

eq(normalizeContainer({ name: "v6", ipv6: ["fd42::17", 1], createdAt: null })?.ipv6, ["fd42::17"], "ipv6 filtered");
eq(normalizeContainer({ name: "v6", createdAt: null })?.createdAt, null, "createdAt null accepted");
eq(ctMatches(normalizeContainer({ name: "z", ipv6: ["fd42::ABCD"] }) as Container, "abcd"), true, "text filter on IPv6");
eq([imageTakesKeys({ cloud: true }), imageTakesKeys({ cloud: false }), imageTakesKeys({}), imageTakesKeys(null)], [true, false, true, true], "SSH keys depending on the cloud variant");

// Names, keys, node capability.
eq([validName("web-1.prod_x"), validName(""), validName("a b"), validName("x".repeat(64))], [true, false, false, false], "names");
eq(sshKeyLines(" ssh-ed25519 AAA a@b \n\n# comment\nssh-rsa BBB"), ["ssh-ed25519 AAA a@b", "ssh-rsa BBB"], "SSH keys");
const hvs = [{ name: "a", incus: true }, { name: "b", incus: false }, { name: "c" }];
eq([incusAvailable(hvs, "a", false), incusAvailable(hvs, "b", true), incusAvailable(hvs, "c", true)], [true, false, false], "per-node capability (missing = no)");
eq([incusAvailable([], "", true), incusAvailable([], "", undefined)], [true, false], "without a node list: /health");

if (fails) {
  throw new Error(fails + " failure(s)");
}
console.log("containers OK");
