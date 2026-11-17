/**
 * Area chart (SVG, no dependency) for time series: VM history, host
 * network, container usage.
 *
 *   areaChart({
 *     label: t("unit_cpu"),
 *     series: () => [{ name: "CPU", tone: "amber", values: pts().map((p) => p.cpu) }],
 *     times: () => pts().map((p) => p.t),
 *     max: 100,
 *     format: (v) => fmt.pct(v),
 *   })
 *
 * Responsive (stretches to its container), three horizontal guides, a
 * hover/focus cursor with the values at that point, and an accessible
 * summary (label + latest values). Empty series → "No data yet" state.
 */
import { h, svg } from "../core/dom.js";
import { effect, signal } from "../core/signal.js";
import { fmt, t } from "../core/i18n.js";

export interface Series {
  name: string;
  values: readonly number[];
  tone?: "amber" | "chalk" | "frozen" | "run" | "fault";
}

export interface AreaChartOpts {
  label: string;
  series: () => readonly Series[];
  times: () => readonly number[];
  /** Fixed max (100 for %); default = data max. */
  max?: number;
  format: (v: number) => string;
  height?: number;
}

const W = 600;

export function areaChart(o: AreaChartOpts): HTMLElement {
  const H = o.height ?? 140;
  const guides = svg("g", { class: "chart__guides" });
  const paths = svg("g", { class: "chart__paths" });
  const cursor = svg("line", { class: "chart__cursor", x1: 0, x2: 0, y1: 0, y2: H, visibility: "hidden" });
  const plot = svg("svg", { class: "chart__plot", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", "aria-hidden": "true" }, guides, paths, cursor);
  const yLabels = h("div", { class: "chart__y", "aria-hidden": "true" });
  const tip = h("div", { class: "chart__tip", hidden: true, "aria-hidden": "true" });
  const empty = h("p", { class: "chart__empty", hidden: true }, () => t("chart_empty"));
  const legend = h("div", { class: "chart__legend" });
  const hover = signal<number | null>(null);
  const root = h("figure", { class: "chart", role: "group", "aria-label": o.label }, h("div", { class: "chart__frame", style: undefined }, yLabels, plot, tip, empty), legend);
  root.style.setProperty("--chart-h", H + "px");

  let max = 1;
  effect(() => {
    const ss = o.series();
    const n = Math.max(0, ...ss.map((s) => s.values.length));
    empty.hidden = n >= 2;
    plot.style.visibility = n >= 2 ? "" : "hidden";
    max = o.max ?? Math.max(1e-9, ...ss.flatMap((s) => s.values)) * 1.1;
    guides.replaceChildren(...[0.5, 1].map((f) => svg("line", { x1: 0, x2: W, y1: H - f * H + 0.5, y2: H - f * H + 0.5 })));
    yLabels.replaceChildren(...[1, 0.5].map((f) => h("span", { vars: { "--f": f } }, o.format(max * f))));
    paths.replaceChildren(
      ...ss.flatMap((s) => {
        if (s.values.length < 2) return [];
        const step = W / (s.values.length - 1);
        const d = s.values.map((v, i) => (i ? "L" : "M") + (i * step).toFixed(1) + " " + (H - (Math.max(0, v) / max) * (H - 2) - 1).toFixed(1)).join(" ");
        const tone = s.tone ?? "amber";
        return [svg("path", { class: "chart__area chart--" + tone, d: d + ` L${W} ${H} L0 ${H} Z` }), svg("path", { class: "chart__line chart--" + tone, d })];
      })
    );
    legend.replaceChildren(
      ...ss.map((s) => h("span", { class: "chart__key chart--" + (s.tone ?? "amber") }, h("i", { "aria-hidden": "true" }), s.name + " ", h("b", null, s.values.length ? o.format(s.values[s.values.length - 1]) : "—")))
    );
  });

  effect(() => {
    const i = hover();
    const ss = o.series();
    const n = Math.max(0, ...ss.map((s) => s.values.length));
    if (i === null || n < 2) {
      cursor.setAttribute("visibility", "hidden");
      tip.hidden = true;
      return;
    }
    const x = (i / (n - 1)) * W;
    cursor.setAttribute("x1", String(x));
    cursor.setAttribute("x2", String(x));
    cursor.setAttribute("visibility", "visible");
    const ts = o.times()[i];
    tip.replaceChildren(
      h("time", null, ts ? fmt.dateTime(ts) : ""),
      ...ss.map((s) => h("span", { class: "chart--" + (s.tone ?? "amber") }, h("i", { "aria-hidden": "true" }), s.name + " ", h("b", null, s.values[i] !== undefined ? o.format(s.values[i]) : "—")))
    );
    tip.hidden = false;
    tip.style.setProperty("--x", (i / (n - 1)) * 100 + "%");
  });

  plot.addEventListener("pointermove", (e) => {
    const r = plot.getBoundingClientRect();
    const n = Math.max(0, ...o.series().map((s) => s.values.length));
    if (n < 2 || r.width === 0) return;
    hover.set(Math.round(((e.clientX - r.left) / r.width) * (n - 1)));
  });
  plot.addEventListener("pointerleave", () => hover.set(null));
  return root;
}
