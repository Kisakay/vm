import { describe, expect, test } from "bun:test";
import { qrMatrix, qrPath } from "./qr.js";

const URL = "otpauth://totp/KisaVM:alice%40ex.com?secret=JBSWY3DPEHPK3PXP&issuer=KisaVM";

/** 7×7 finder pattern: dark ring, light ring, 3×3 dark core. */
function finderAt(m: boolean[][], ox: number, oy: number): boolean {
  for (let y = 0; y < 7; y++)
    for (let x = 0; x < 7; x++) {
      const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
      const want = ring !== 2;
      if (m[oy + y][ox + x] !== want) return false;
    }
  return true;
}

describe("qr", () => {
  test("version 1 for a single byte (21 modules)", () => {
    expect(qrMatrix("x").length).toBe(21);
  });

  test("square matrix, size grows with the payload", () => {
    const m = qrMatrix(URL);
    expect(m.every((r) => r.length === m.length)).toBe(true);
    expect(m.length).toBeGreaterThan(21);
    expect((m.length - 17) % 4).toBe(0); // 17 + 4·version
  });

  test("three finder patterns in the corners", () => {
    const m = qrMatrix(URL);
    const n = m.length;
    expect(finderAt(m, 0, 0)).toBe(true);
    expect(finderAt(m, n - 7, 0)).toBe(true);
    expect(finderAt(m, 0, n - 7)).toBe(true);
  });

  test("timing pattern alternates on row 6", () => {
    const m = qrMatrix(URL);
    for (let x = 8; x < m.length - 8; x++) expect(m[6][x]).toBe(x % 2 === 0);
  });

  test("deterministic, content-dependent", () => {
    expect(qrPath(URL).d).toBe(qrPath(URL).d);
    expect(qrPath(URL).d).not.toBe(qrPath(URL + "x").d);
  });

  test("path covers exactly the dark modules, offset by the quiet zone", () => {
    const m = qrMatrix("hello");
    const { size, d } = qrPath("hello", 4);
    expect(size).toBe(m.length + 8);
    const dark = m.flat().filter(Boolean).length;
    let painted = 0;
    for (const [, x, y, run] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      expect(Number(x)).toBeGreaterThanOrEqual(4);
      expect(Number(y)).toBeGreaterThanOrEqual(4);
      for (let i = 0; i < Number(run); i++) expect(m[Number(y) - 4][Number(x) - 4 + i]).toBe(true);
      painted += Number(run);
    }
    expect(painted).toBe(dark);
  });

  test("format info is the MEDIUM level (bits 14-13 = 00)", () => {
    // Format bits are XOR-masked with 101010000010010: ECC MEDIUM (00) → first two read 1,0.
    const m = qrMatrix(URL);
    expect([m[8][0], m[8][1]]).toEqual([true, false]);
  });
});
