// QR SVG: deterministic, finder pattern present, well-formed SVG.
import { qrSvg } from "./qr.js";

let fails = 0;
const eq = (got: unknown, want: unknown, label: string) => {
  const c = JSON.stringify(got) === JSON.stringify(want);
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

const URL = "otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example";
const a = qrSvg(URL);
const b = qrSvg(URL);
eq(a, b, "deterministic");
eq(a.startsWith("<svg") && a.includes("</svg>") && a.includes('fill="#fff"'), true, "svg + quiet zone");
eq(/width="(\d+)"/.exec(a)?.[1] === /height="(\d+)"/.exec(a)?.[1], true, "square");
eq((a.match(/<rect /g) || []).length > 100, true, "modules present");
// "x" (1 octet) → version 1 (21 modules) : dim = (21 + 2*2) * 5 = 125.
eq(/width="(\d+)"/.exec(qrSvg("x"))?.[1], "125", "dimension version 1");
eq(qrSvg(URL) !== qrSvg(URL + "y"), true, "distinct content");
eq(a.includes('viewBox="0 0 '), true, "viewBox present");

if (fails) {
  throw new Error(fails + " failure(s)");
}
console.log("qr OK");
