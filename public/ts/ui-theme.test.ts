// Custom theme: readable ink + preset integrity (no DOM).
import { ACCENTS, BGS, inkFor, mixHex, deriveBg, hexToHsv, hsvToHex } from "./ui-theme.js";

let fails = 0;
const eq = (got: unknown, want: unknown, label: string) => {
  const c = JSON.stringify(got) === JSON.stringify(want);
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

eq(inkFor("#ffffff"), "#09090b", "white → black ink");
eq(inkFor("#000000"), "#fafafa", "black → white ink");
eq(inkFor("#38bdf8"), "#09090b", "sky blue → black ink");
eq(inkFor("#1e3a8a"), "#fafafa", "midnight blue → white ink");
eq(inkFor("fff"), "#09090b", "short hex supported");
eq(inkFor("anything"), "#fafafa", "invalid → white (safe)");

eq(ACCENTS[0], { id: "default", color: null }, "default monochrome preset");
eq(new Set(ACCENTS.map((a) => a.id)).size, ACCENTS.length, "ids accents uniques");
eq(
  ACCENTS.every((a) => a.color === null || /^#[0-9a-fA-F]{6}$/.test(a.color)),
  true,
  "valid hex accents"
);
eq(
  ACCENTS.filter((a) => a.color).every((a) => inkFor(a.color as string) === "#09090b"),
  true,
  "presets readable with black ink"
);

eq(BGS[0], { id: "default", vars: null }, "default background = theme");
eq(new Set(BGS.map((b) => b.id)).size, BGS.length, "unique background ids");
const BG_KEYS = ["--bg", "--bg2", "--card", "--border", "--border-soft", "--txt", "--mut", "--faint", "--hover", "--hover2"];
eq(
  BGS.filter((b) => b.vars).every((b) => BG_KEYS.every((k) => /^#[0-9a-fA-F]{6}$/.test((b.vars as Record<string, string>)[k] ?? ""))),
  true,
  "complete backgrounds + valid hex"
);

eq(mixHex("#ffffff", "#000000", 0.5), "#808080", "mix 50/50");
eq(mixHex("#ff0000", "#0000ff", 1), "#ff0000", "mix weight 1 = a");
eq(mixHex("#ff0000", "#0000ff", 0), "#0000ff", "mix weight 0 = b");
eq(mixHex("fff", "#000000", 0.5), "#808080", "short hex mix");
eq(deriveBg("nope"), null, "invalid background rejected");
const night = deriveBg("#080d16");
eq(night?.["--bg"], "#080d16", "free background: base kept");
eq(night?.["--txt"], "#fafafa", "dark background → white ink");
eq(deriveBg("#f4f4f5")?.["--txt"], "#09090b", "light background → black ink");
eq(
  night !== null && BG_KEYS.every((k) => /^#[0-9a-fA-F]{6}$/.test(night[k] ?? "")),
  true,
  "custom background: complete set + valid hex"
);
eq(deriveBg("#080d16")?.["--card"] !== "#080d16", true, "card distinct from the background");

// HSV conversions (custom popover).
eq(hexToHsv("#ff0000"), { h: 0, s: 100, v: 100 }, "red");
eq(hexToHsv("#ffffff"), { h: 0, s: 0, v: 100 }, "white");
eq(hexToHsv("#000000"), { h: 0, s: 0, v: 0 }, "black");
eq(hexToHsv("#38bdf8")?.h, 198, "sky blue hue");
eq(hexToHsv("nope"), null, "invalid hex rejected");
eq(hsvToHex(0, 100, 100), "#ff0000", "red reverse");
eq(hsvToHex(120, 100, 100), "#00ff00", "green reverse");
eq(hsvToHex(0, 0, 100), "#ffffff", "white reverse");
eq(hsvToHex(0, 0, 0), "#000000", "black reverse");
eq(hsvToHex(360 + 199, 50, 50), hsvToHex(199, 50, 50), "hue modulo 360");
eq(hexToHsv(hsvToHex(199, 84, 97))?.h, 199, "hue round trip");

if (fails) {
  throw new Error(fails + " failure(s)");
}
console.log("custom theme OK");
