/**
 * QR codes for the TOTP enrolment (otpauth:// URL), pure and tested.
 *
 *   const q = qrPath("otpauth://totp/…");   // { size: 33, d: "M4 4h7v1h-7z…" }
 *   svg("svg", { viewBox: `0 0 ${q.size} ${q.size}` }, svg("path", { d: q.d }))
 *
 * The matrix comes from the vendored Nayuki generator (core/qrcodegen.ts).
 * `border` modules of quiet zone are included in `size` and the path is
 * offset by it, so the caller only paints a light background under it.
 */
import { QrCode, Ecc } from "./qrcodegen.js";

/** Dark modules, row by row (`m[y][x]`), without quiet zone. */
export function qrMatrix(text: string): boolean[][] {
  const qr = QrCode.encodeText(text, Ecc.MEDIUM);
  const rows: boolean[][] = [];
  for (let y = 0; y < qr.size; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < qr.size; x++) row.push(qr.getModule(x, y));
    rows.push(row);
  }
  return rows;
}

/**
 * SVG path of the dark modules (one `h` run per horizontal stretch: a
 * 33×33 code is ~300 commands instead of ~600 rects), in module units.
 */
export function qrPath(text: string, border = 4): { size: number; d: string } {
  const m = qrMatrix(text);
  const n = m.length;
  let d = "";
  for (let y = 0; y < n; y++) {
    let x = 0;
    while (x < n) {
      if (!m[y][x]) {
        x++;
        continue;
      }
      let run = 1;
      while (x + run < n && m[y][x + run]) run++;
      d += "M" + (x + border) + " " + (y + border) + "h" + run + "v1h-" + run + "z";
      x += run;
    }
  }
  return { size: n + border * 2, d };
}
