// Pure helpers behind front bug fixes.
import { cpuPercent, rateText, rateHtml, displayLabel, localStamp, parseJsonArray, vmStateKind } from "./format.js";
import { bumpView, viewAlive } from "./nav.js";

let fails = 0;
const eq = (got: unknown, want: unknown, label: string) => {
  const c = JSON.stringify(got) === JSON.stringify(want);
  console.log((c ? "ok  - " : "FAIL- ") + label + (c ? "" : " → " + JSON.stringify(got) + " ≠ " + JSON.stringify(want)));
  if (!c) fails++;
};

// F-7 - cpu.time is in nanoseconds.
eq(cpuPercent(0, 5e8, 1, 1), 50, "cpu: 0.5 s of CPU in 1 s on 1 vCPU = 50%");
eq(cpuPercent(0, 1e9, 2, 2), 25, "cpu: 1 s out of 2 s × 2 vCPU = 25%");
eq(cpuPercent(0, 2e7, 1, 1), 2, "cpu: nearly idle VM = 2 % (not 100 %)");
eq(cpuPercent(0, 5e9, 1, 1), 100, "cpu: capped at 100");
eq(cpuPercent(5e9, 0, 1, 1), 0, "cpu: counter going backwards (reboot) = 0");
eq(cpuPercent(0, 1e9, 0, 1), null, "cpu : Δt nul = null");
eq(cpuPercent(NaN, 1e9, 1, 1), null, "cpu : NaN = null");
eq(cpuPercent(0, 1e9, 1, 0), 100, "cpu: vcpus 0 treated as 1");

// F-8 - rates: plain text for chart axes, localized units.
eq(rateText(12, true, "fr"), "12 kbit/s", "rate kbit/s");
eq(rateText(1500, true, "en"), "1.5 Mbit/s", "rate Mbit/s");
eq(rateText(2048, false, "fr"), "2.0 MiB/s", "disk fr MiB/s");
eq(rateText(2048, false, "en"), "2.0 MiB/s", "disk in MiB/s");
eq(rateText(NaN, false, "en"), "0 KiB/s", "NaN → 0");
eq(/</.test(rateText(5000, true, "en")), false, "axis text without tag");
eq(rateHtml(12, true, "en"), "12 <small>kbit/s</small>", "tile: unit in <small>");

// F-17 - display number.
eq(displayLabel({ type: "vnc", port: 5901 }), "vnc :1", "vnc :1");
eq(displayLabel({ type: "spice", port: -1 }), "spice", "port -1 (autoport, VM off): no :-5901");
eq(displayLabel({ type: "?", port: 5900 }), "", "unknown type = nothing");
eq(displayLabel(null), "", "no display");

// F-16 - audit timestamps are UTC ISO → local time.
const iso = "2026-01-15T08:09:10.000Z";
const d = new Date(iso);
const p = (n: number) => String(n).padStart(2, "0");
eq(
  localStamp(iso),
  d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()),
  "timestamp converted to local time"
);
eq(localStamp("not a date"), "not a date", "invalid value returned as is");
eq(localStamp(undefined), "", "missing = empty");

// F-19 - corrupted activity log.
eq(parseJsonArray("{}"), [], "JSON object → []");
eq(parseJsonArray("[1,2]"), [1, 2], "array kept");
eq(parseJsonArray("{oops"), [], "invalid JSON → []");
eq(parseJsonArray(null), [], "absent → []");

// UI - VM state badges.
eq(
  ["running", "shut off", "paused", "pmsuspended", "in shutdown", "crashed", "idle", "", "nostate"].map(vmStateKind),
  ["run", "off", "pause", "pause", "busy", "crash", "run", "off", "off"],
  "libvirt states → badge type"
);

// F-14 - view generation token.
bumpView();
const alive = viewAlive();
eq(alive(), true, "current view alive");
bumpView();
eq(alive(), false, "replaced view = dead (late response ignored)");
eq(viewAlive()(), true, "new view alive");

if (fails) throw new Error(fails + " failure(s)");
console.log("format OK");

// --- Session: only the gateway's "unauthorized" logs out (wrong TOTP in a form must not).
{
  const { isSessionGone } = await import("./api.js");
  const okTest = (c: boolean, l: string) => { console.log((c ? "ok  - " : "FAIL- ") + l); if (!c) process.exit(1); };
  okTest(isSessionGone(401, "unauthorized"), "401 unauthorized → logout");
  okTest(isSessionGone(401, null), "401 without body → logout");
  okTest(!isSessionGone(401, "invalid TOTP code"), "401 invalid TOTP → no logout");
  okTest(!isSessionGone(403, "invalid current password"), "403 → no logout");
  okTest(!isSessionGone(500, "unauthorized"), "500 → no logout");
}
