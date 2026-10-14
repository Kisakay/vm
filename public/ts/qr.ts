/** SVG rendering of a QR code (vendored Nayuki lib, MIT - see vendor/). Pure, tested. */
import { qrcodegen } from "./vendor/qrcodegen.js";

/** Encodes `text` (e.g. otpauth:// URL) as crisp-square SVG, white background (quiet zone included). */
export function qrSvg(text: string, scale = 5, border = 2): string {
  const qr = qrcodegen.QrCode.encodeText(text, qrcodegen.QrCode.Ecc.MEDIUM);
  const n = qr.size;
  const dim = (n + border * 2) * scale;
  let rects = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (qr.getModule(x, y)) {
        rects += '<rect x="' + (x + border) * scale + '" y="' + (y + border) * scale + '" width="' + scale + '" height="' + scale + '"/>';
      }
    }
  }
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
    dim +
    " " +
    dim +
    '" width="' +
    dim +
    '" height="' +
    dim +
    '" style="max-width:100%;height:auto" shape-rendering="crispEdges"><rect width="' +
    dim +
    '" height="' +
    dim +
    '" fill="#fff"/>' +
    rects +
    "</svg>"
  );
}
