/**
 * Range slider with a live readout and an optional hint / warning line
 * (native <input type="range">: arrows, PageUp/PageDown, Home/End work).
 *
 *   rangeField({ label: t("create_cpu"), min: 1, max: () => maxCpu(), value: cpu, readout: (n) => t("unit_vcpu", { n }),
 *                hint: () => t("create_cap_cores", { n: 8 }), warn: () => (cpu() > 8 ? t("create_vm_over_cores", { n: 8 }) : null) })
 *
 * `value` is a signal the slider reads and writes. A warning never blocks:
 * it says what the number means for the node.
 */
import { h, icon, uniqueId } from "../core/dom.js";
import { effect, read, type MaybeGetter, type Signal } from "../core/signal.js";

export interface RangeOpts {
  label: MaybeGetter<string>;
  min: MaybeGetter<number>;
  max: MaybeGetter<number>;
  step?: number;
  value: Signal<number>;
  /** Visible value ("4 vCPU", "8 GiB"); also the spoken value. */
  readout: (n: number) => string;
  hint?: () => string | null;
  warn?: () => string | null;
}

export function rangeField(o: RangeOpts): HTMLElement {
  const id = uniqueId("rg");
  const hintId = id + "-hint";
  const warnId = id + "-warn";
  const input = h("input", {
    id,
    type: "range",
    class: "range__input",
    step: String(o.step ?? 1),
    onInput: () => o.value.set(Number(input.value)),
  });
  const out = h("output", { class: "range__out", for: id }, () => o.readout(o.value()));
  const hint = h("p", { class: "field__hint", id: hintId, hidden: () => !o.hint?.() }, () => o.hint?.() ?? "");
  const warn = h("p", { class: "range__warn", id: warnId, hidden: () => !o.warn?.() }, icon("triangle-alert", { size: 14 }), h("span", null, () => o.warn?.() ?? ""));
  effect(() => {
    const v = o.value();
    // max/min first: setting value outside the old bounds would clamp it
    input.max = String(read(o.max));
    input.min = String(read(o.min));
    if (input.value !== String(v)) input.value = String(v);
    input.setAttribute("aria-valuetext", o.readout(v));
    // filled part of the track
    const lo = read(o.min);
    const hi = read(o.max);
    input.style.setProperty("--fill", (hi > lo ? ((v - lo) / (hi - lo)) * 100 : 0).toFixed(1) + "%");
    const ids = [o.hint?.() ? hintId : "", o.warn?.() ? warnId : ""].filter(Boolean).join(" ");
    if (ids) input.setAttribute("aria-describedby", ids);
    else input.removeAttribute("aria-describedby");
  });
  return h(
    "div",
    { class: () => ["field", "range", o.warn?.() && "is-warn"] },
    h("div", { class: "range__head" }, h("label", { class: "field__label", for: id }, typeof o.label === "function" ? (o.label as () => string) : o.label), out),
    input,
    hint,
    warn
  );
}
