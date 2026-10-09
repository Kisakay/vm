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

if (fails) {
  throw new Error(fails + " failure(s)");
}
console.log("charts: no NaN emitted");
