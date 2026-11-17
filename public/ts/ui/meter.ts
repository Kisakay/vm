/**
 * The two signature indicators of "Slate".
 *
 * LED - state of a unit. run (green, glows), idle (unlit), fault (red,
 * glows), frozen (blue), busy (amber, slow blink; steady with reduced
 * motion). Always paired with text for colour-blind users: pass `label`
 * (visually hidden) or put the state next to it.
 *
 *   led(() => m.led, () => t("state_running"))
 *
 * Bargraph - segmented meter (VU-meter / PDU display): `count` segments
 * (20 by default), lit amber, those past `hotAt` % lit red. role="meter"
 * with aria-valuenow; `null` = unknown (all unlit, readout "—").
 *
 *   bargraph({ label: "CPU", value: () => cpuOf(m), readout: () => fmt.pct(cpuOf(m) ?? 0) })
 */
import { h, svg } from "../core/dom.js";
import { effect, type MaybeGetter, read } from "../core/signal.js";
import { meterSegments } from "../core/format.js";
import type { Led } from "../core/inventory.js";

export function led(state: MaybeGetter<Led>, label?: MaybeGetter<string>): HTMLElement {
  const el = h("span", { class: () => "led led--" + read(state), role: label ? "img" : undefined, "aria-hidden": label ? undefined : "true" });
  if (label) effect(() => el.setAttribute("aria-label", read(label)));
  return el;
}

export interface BargraphOpts {
  /** Short visible label ("CPU", "RAM"); also the accessible name. */
  label: string;
  value: () => number | null;
  /** Visible readout next to the segments ("37%", "3.2 / 8 GiB"). */
  readout?: () => string;
  /** Spoken value (defaults to the readout). */
  valueText?: () => string;
  count?: number;
  hotAt?: number;
  size?: "sm" | "md" | "lg";
  /** Hide the label visually (kept for screen readers). */
  hideLabel?: boolean;
}

export function bargraph(o: BargraphOpts): HTMLElement {
  const count = o.count ?? 20;
  const segs: HTMLElement[] = [];
  for (let i = 0; i < count; i++) segs.push(h("i", { class: "bar__seg" }));
  const track = h("span", { class: "bar__track", "aria-hidden": "true" }, segs);
  const el = h(
    "span",
    { class: ["bar", "bar--" + (o.size ?? "md")], role: "meter", "aria-valuemin": "0", "aria-valuemax": "100", "aria-label": o.label },
    h("span", { class: ["bar__label", o.hideLabel && "sr-only"], "aria-hidden": "true" }, o.label),
    track,
    o.readout ? h("span", { class: "bar__readout", "aria-hidden": "true" }, o.readout) : null
  );
  let lastLit = -1;
  let lastHot = -1;
  effect(() => {
    const v = o.value();
    const m = meterSegments(v, count, o.hotAt ?? 85);
    if (m.lit !== lastLit || m.hotFrom !== lastHot) {
      for (let i = 0; i < count; i++) {
        const s = segs[i];
        const on = i < m.lit;
        s.classList.toggle("is-on", on);
        s.classList.toggle("is-hot", on && i >= m.hotFrom);
      }
      lastLit = m.lit;
      lastHot = m.hotFrom;
    }
    el.dataset.level = m.level;
    if (v === null) {
      el.removeAttribute("aria-valuenow");
      el.setAttribute("aria-valuetext", "—");
    } else {
      el.setAttribute("aria-valuenow", String(Math.round(v)));
      const txt = o.valueText?.() ?? o.readout?.();
      if (txt) el.setAttribute("aria-valuetext", txt);
      else el.removeAttribute("aria-valuetext");
    }
  });
  return el;
}

/**
 * Sparkline: tiny SVG polyline of the last values (no axes). Scale is
 * 0…max(values, floor). Decorative unless `label` is given.
 */
export function sparkline(values: () => readonly number[], opts: { width?: number; height?: number; floor?: number; label?: string; tone?: "amber" | "chalk" | "frozen" } = {}): SVGElement {
  const w = opts.width ?? 120;
  const hgt = opts.height ?? 28;
  const area = svg("path", { class: "spark__area" });
  const line = svg("path", { class: "spark__line" });
  const root = svg("svg", { class: "spark spark--" + (opts.tone ?? "amber"), viewBox: `0 0 ${w} ${hgt}`, width: w, height: hgt, preserveAspectRatio: "none", "aria-hidden": opts.label ? null : "true", role: opts.label ? "img" : null, "aria-label": opts.label ?? null }, area, line);
  effect(() => {
    const vs = values();
    if (vs.length < 2) {
      line.setAttribute("d", "");
      area.setAttribute("d", "");
      return;
    }
    // Headroom so a steady signal reads as a line, not a filled block.
    const max = Math.max(opts.floor ?? 1, ...vs) * 1.3;
    const step = w / (vs.length - 1);
    const pts = vs.map((v, i) => [i * step, hgt - 1 - (Math.max(0, v) / max) * (hgt - 2)] as const);
    const d = pts.map(([x, y], i) => (i ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1)).join(" ");
    line.setAttribute("d", d);
    area.setAttribute("d", d + ` L${w} ${hgt} L0 ${hgt} Z`);
  });
  return root;
}
