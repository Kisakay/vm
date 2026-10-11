import { esc } from "./utils.js";
import { fmtDur } from "./i18n/index.js";
import { HIST_N } from "./store.js";

export interface Series {
  values: number[];
  /** Parallel timestamps in ms (optional: otherwise regular spacing). */
  times?: number[];
  color: string;
  label: string;
}

export interface ThresholdLine {
  v: number;
  color: string;
  label: string;
}

export interface ChartOpts {
  max?: number;
  fmt?: (v: number) => string;
  secsPerPt?: number;
  lines?: ThresholdLine[];
  window?: number;
  /** Display window in seconds (default: covered by the data). */
  windowSec?: number;
  /** Label of the right edge of the time axis (default "now"). */
  nowLabel?: string;
}

function smoothPath(pts: Array<[number, number]>): string {
  if (pts.length < 2) return "";
  if (pts.length === 2) {
    return "M" + pts[0][0].toFixed(1) + " " + pts[0][1].toFixed(1) + "L" + pts[1][0].toFixed(1) + " " + pts[1][1].toFixed(1);
  }
  let d = "M" + pts[0][0].toFixed(1) + " " + pts[0][1].toFixed(1);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += "C" + c1x.toFixed(1) + " " + c1y.toFixed(1) + " " + c2x.toFixed(1) + " " + c2y.toFixed(1) + " " + p2[0].toFixed(1) + " " + p2[1].toFixed(1);
  }
  return d;
}

/** Rounds an axis max up to the next "nice" step (1/2/2.5/5 × 10^n). */
export function niceMax(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (v <= m * p) return m * p;
  }
  return 10 * p;
}

export function chartSVG(id: string, series: Series[], o: ChartOpts = {}): string {
  // Sanitizes: keeps only finite (value, time) pairs, preserving
  // the values/times alignment (otherwise X(i) reads a time from another index → NaN).
  const clean = series.map((s) => {
    if (!s.times || s.times.length !== s.values.length) {
      return { ...s, values: s.values.filter((v) => Number.isFinite(v)), times: undefined as number[] | undefined };
    }
    const values: number[] = [];
    const times: number[] = [];
    for (let i = 0; i < s.values.length; i++) {
      if (Number.isFinite(s.values[i]) && Number.isFinite(s.times[i])) {
        values.push(s.values[i]);
        times.push(s.times[i]);
      }
    }
    return { ...s, values, times };
  });
  const W = 380;
  const H = 152;
  const L = 44;
  const R = 10;
  const T = 10;
  const B = 20;
  const HN = (o.window || HIST_N) - 1;
  // Axis max: data + thresholds (an out-of-scale threshold always stays visible),
  // rounded to a nice step for readable ticks.
  let rawMax = o.max || 0;
  for (const s of clean) for (const v of s.values) if (v > rawMax) rawMax = v;
  for (const ln of o.lines || []) {
    if (Number.isFinite(ln.v) && ln.v > rawMax) rawMax = ln.v;
  }
  const max = niceMax(rawMax);
  const iw = W - L - R;
  const ih = H - T - B;
  // Common reference time: the most recent of all series.
  let tLast = 0;
  let hasTimes = false;
  for (const s of clean) {
    if (s.times && s.times.length === s.values.length && s.values.length > 0) {
      hasTimes = true;
      tLast = Math.max(tLast, s.times[s.times.length - 1]);
    }
  }
  if (!hasTimes) tLast = Date.now();
  const n0 = Math.max(0, ...clean.map((s) => s.values.length));
  const spanMs = hasTimes
    ? Math.max(1000, ...clean.map((s) => (s.times && s.times.length ? tLast - s.times[0] : 0)))
    : Math.max(0, n0 - 1) * (o.secsPerPt || 2) * 1000;
  const winMs = Math.max((o.windowSec || 0) * 1000, spanMs, 1000);
  const X = (i: number, s: { values: number[]; times?: number[] }): number => {
    if (hasTimes && s.times && i < s.times.length) {
      const age = Math.max(0, tLast - s.times[i]);
      return Math.max(L, L + iw * (1 - age / winMs));
    }
    return L + (HN <= 0 ? iw : iw - ((n0 - 1 - i) / HN) * iw);
  };
  const Y = (v: number): number => T + ih - (Math.max(0, Math.min(v, max)) / max) * ih;
  const fmt = o.fmt || ((v: number) => String(Math.round(v * 10) / 10));
  const title = clean
    .filter((s) => s.values.length > 0)
    .map((s) => s.label + ": " + fmt(s.values[s.values.length - 1]))
    .join(", ");
  let out = '<svg class="chart-svg" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMidYMid meet" role="img">';
  if (title) out += "<title>" + esc(title) + "</title>";
  out += "<defs>";
  clean.forEach((s, k) => {
    out +=
      '<linearGradient id="gg-' + id + "-" + k + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="' + s.color + '" stop-opacity="0.45"/>' +
      '<stop offset="1" stop-color="' + s.color + '" stop-opacity="0.03"/></linearGradient>';
  });
  out += "</defs>";
  [1, 0.66, 0.33, 0].forEach((f) => {
    const y = (T + ih * f).toFixed(1);
    out += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y + '" y2="' + y + '" style="stroke:var(--grid)" stroke-width="1"/>';
    out += '<text x="' + (L - 6) + '" y="' + (+y + 3.5).toFixed(1) + '" text-anchor="end" font-size="10" style="fill:var(--faint)">' + esc(fmt(max * (1 - f))) + "</text>";
  });
  (o.lines || []).forEach((ln) => {
    if (!Number.isFinite(ln.v) || ln.v <= 0 || ln.v > max) return;
    const y = Y(ln.v).toFixed(1);
    out += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y + '" y2="' + y + '" stroke="' + ln.color + '" stroke-width="1" stroke-dasharray="4 3" opacity="0.8"/>';
    out += '<text x="' + (W - R - 3) + '" y="' + (+y - 4).toFixed(1) + '" text-anchor="end" font-size="9" fill="' + ln.color + '">' + esc(ln.label) + "</text>";
  });
  const n = n0;
  if (n >= 2) {
    const t1 = hasTimes ? fmtDur(winMs / 1000) : o.secsPerPt ? fmtDur((n - 1) * o.secsPerPt) : "";
    out += '<text x="' + L + '" y="' + (H - 5) + '" font-size="10" style="fill:var(--faint)">-' + t1 + "</text>";
    out += '<text x="' + (W - R) + '" y="' + (H - 5) + '" text-anchor="end" font-size="10" style="fill:var(--faint)">' + esc(o.nowLabel ?? "now") + "</text>";
  }
  clean.forEach((s, k) => {
    if (s.values.length === 1) {
      // A single point: draw it (no line).
      const px = X(0, s);
      const py = Y(s.values[0]);
      out += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="3.5" fill="' + s.color + '" stroke="var(--bg)" stroke-width="1.5"><title>' + esc(s.label + ": " + fmt(s.values[0])) + "</title></circle>";
      return;
    }
    if (s.values.length < 2) return;
    const pts = s.values.map((v, i): [number, number] => [X(i, s), Y(v)]);
    const d = smoothPath(pts);
    const last = pts[pts.length - 1];
    out += '<path d="' + d + "L" + last[0].toFixed(1) + " " + (T + ih) + " L" + pts[0][0].toFixed(1) + " " + (T + ih) + ' Z" fill="url(#gg-' + id + "-" + k + ')" stroke="none"/>';
    out += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>';
    out += '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3.5" fill="' + s.color + '" stroke="var(--bg)" stroke-width="1.5"><title>' + esc(s.label + ": " + fmt(s.values[s.values.length - 1])) + "</title></circle>";
  });
  if (n < 1) {
    out += '<circle cx="' + ((W + L - R) / 2) + '" cy="' + (T + ih / 2 - 8) + '" r="9" fill="none" style="stroke:var(--faint)" stroke-width="1.5" stroke-dasharray="3 3"/>';
  }
  return out + "</svg>";
}

export function pushHist(a: number[], v: number): void {
  a.push(v);
  if (a.length > HIST_N) a.shift();
}
