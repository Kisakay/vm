// Non-regression: chartSVG must NEVER emit NaN, even with
// garbage data (sqlite NULL, missing fields, desynchronized times).
import { chartSVG } from "./charts.js";

let fails = 0;
const check = (label: string, svg: string) => {
  const bad = /NaN|undefined/.test(svg);
  console.log((bad ? "FAIL- " : "ok  - ") + label);
  if (bad) fails++;
};

const T = [1000, 2000, 3000, 4000];
check("sane values", chartSVG("a", [{ values: [1, 5, 3, 8], times: [...T], color: "#fff", label: "x" }], { windowSec: 60 }));
check(
  "NaN/undefined/null/Infinity in values",
  chartSVG("b", [{ values: [1, NaN, undefined as any, null as any, Infinity, 4], times: [1, 2, 3, 4, 5, 6], color: "#fff", label: "x" }], { windowSec: 60 })
);
check(
  "desynchronized times (shorter)",
  chartSVG("c", [{ values: [1, 2, 3, 4], times: [1, 2], color: "#fff", label: "x" }], { windowSec: 60 })
);
check(
  "times with gaps",
  chartSVG("d", [{ values: [1, 2, 3], times: [1, NaN, 3] as any, color: "#fff", label: "x" }], { windowSec: 60 })
);
check("empty series", chartSVG("e", [{ values: [], times: [], color: "#fff", label: "x" }], { windowSec: 60 }));
check("single point", chartSVG("f", [{ values: [7], times: [9], color: "#fff", label: "x" }], { windowSec: 60 }));

// Clean rewrite: import from charts.js (niceMax exported).
import { niceMax } from "./charts.js";
const eqN = (got: unknown, want: unknown, label: string) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  console.log(((a === b ? "ok  - " : "FAIL- ") + label));
  if (a !== b) fails++;
};
eqN(niceMax(0), 1, "niceMax(0) → 1");
eqN(niceMax(37.2), 50, "niceMax(37.2) → 50");
eqN(niceMax(100), 100, "niceMax(100) → 100");
eqN(niceMax(4096), 5000, "niceMax(4096) → 5000");
eqN(niceMax(NaN), 1, "niceMax(NaN) → 1");

const withLine = chartSVG(
  "g",
  [{ values: [10, 20, 30], times: [1, 2, 3], color: "#fff", label: "x" }],
  { windowSec: 60, lines: [{ v: 80, color: "#fff", label: "threshold" }] }
);
const checkOk = (label: string, cond: boolean) => {
  console.log((cond ? "ok  - " : "FAIL- ") + label);
  if (!cond) fails++;
};
checkOk("threshold outside data included (nice max 80+)", withLine.includes("threshold"));
const titled = chartSVG("h", [{ values: [1, 2], times: [1, 2], color: "#fff", label: "cpu" }], { windowSec: 60 });
checkOk("accessibility title present", titled.includes("<title>cpu:"));
const ratio = chartSVG("i", [{ values: [1, 2], times: [1, 2], color: "#fff", label: "x" }], { windowSec: 60 });
checkOk("no distortion (meet, not none)", ratio.includes('preserveAspectRatio="xMidYMid meet"'));
checkOk("usable fr labels", chartSVG("j", [{ values: [1, 2], times: [1, 2], color: "#fff", label: "x" }], { windowSec: 60, nowLabel: "now" }).includes("now"));

if (fails) {
  throw new Error(fails + " failure(s)");
}
console.log("charts: no NaN emitted");
