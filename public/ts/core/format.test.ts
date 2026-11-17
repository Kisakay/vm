import { test, expect } from "bun:test";
import { meterSegments, fmtBytes, fmtBytesPair, fmtPct, fmtRate, fmtDuration, fmtAgo, pctOf, clamp, parseJsonArray } from "./format.js";

test("meterSegments: rounding, minimum one lit segment, hot zone", () => {
  expect(meterSegments(null, 20)).toEqual({ lit: 0, hotFrom: 17, level: "off" });
  expect(meterSegments(0, 20).lit).toBe(0);
  expect(meterSegments(0.4, 20).lit).toBe(1); // a busy machine never looks idle
  expect(meterSegments(50, 20)).toEqual({ lit: 10, hotFrom: 17, level: "ok" });
  expect(meterSegments(85, 20).level).toBe("ok");
  expect(meterSegments(90, 20)).toEqual({ lit: 18, hotFrom: 17, level: "hot" });
  expect(meterSegments(140, 20).lit).toBe(20);
  expect(meterSegments(-5, 20).lit).toBe(0);
  expect(meterSegments(Number.NaN, 20).level).toBe("off");
  expect(meterSegments(50, 40).hotFrom).toBe(34);
});

test("pctOf / clamp", () => {
  expect(pctOf(1, 4)).toBe(25);
  expect(pctOf(5, 4)).toBe(100);
  expect(pctOf(1, 0)).toBeNull();
  expect(clamp(5, 0, 3)).toBe(3);
});

test("bytes are binary units, localised", () => {
  expect(fmtBytes(512, "en")).toBe("512 B");
  expect(fmtBytes(1536, "en")).toBe("1.5 KiB");
  expect(fmtBytes(1536, "fr")).toBe("1.5 KiB");
  expect(fmtBytes(8 * 1024 ** 3, "en")).toBe("8 GiB");
  expect(fmtBytes(-1, "en")).toBe("0 B");
  expect(fmtBytesPair(3.2 * 1024 ** 3, 8 * 1024 ** 3, "en")).toBe("3.2 / 8 GiB");
});

test("percent, rate, duration", () => {
  expect(fmtPct(37.4, "en")).toBe("37%");
  expect(fmtPct(37.4, "fr").replace(/\s/g, " ")).toBe("37 %");
  expect(fmtRate(500, "en")).toBe("500 kbit/s");
  expect(fmtRate(12_300, "en")).toBe("12.3 Mbit/s");
  expect(fmtRate(2_000_000, "fr")).toBe("2 Gbit/s");
  expect(fmtDuration(93784, "fr")).toBe("1 j 2 h");
  expect(fmtDuration(93784, "en")).toBe("1 d 2 h");
  expect(fmtDuration(3900, "en")).toBe("1 h 5 min");
  expect(fmtDuration(42, "en")).toBe("42 s");
});

test("relative time", () => {
  const now = 1_700_000_000_000;
  expect(fmtAgo(now - 3 * 60_000, now, "en")).toBe("3 minutes ago");
  expect(fmtAgo(now - 2 * 3600_000, now, "fr")).toBe("2 hours ago");
});

test("parseJsonArray tolerates garbage", () => {
  expect(parseJsonArray("[1,2]")).toEqual([1, 2]);
  expect(parseJsonArray("{")).toEqual([]);
  expect(parseJsonArray('{"a":1}')).toEqual([]);
  expect(parseJsonArray(null)).toEqual([]);
});
