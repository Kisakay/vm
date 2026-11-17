/**
 * Tabs (WAI-ARIA tablist, automatic activation, roving focus). Panels are
 * rendered lazily the first time they are shown, each in its own child
 * Scope disposed when another tab is selected (`keep: true` keeps them).
 * The selected tab can be mirrored in the URL query by the caller.
 *
 *   tabs({
 *     label: t("nav_machines"),
 *     value: tab,                         // Signal<"overview" | "snapshots">
 *     tabs: [
 *       { id: "overview", label: t("host_title"), render: (scope) => overview(scope) },
 *       { id: "snapshots", label: t("acts_title"), render: () => snapshots() },
 *     ],
 *   })
 */
import { h, uniqueId } from "../core/dom.js";
import { Scope, currentScope } from "../core/scope.js";
import { effect, read, untrack, type MaybeGetter, type Signal } from "../core/signal.js";

export interface TabDef<V extends string> {
  id: V;
  label: MaybeGetter<string>;
  render: (scope: Scope) => Node;
  /** Count badge next to the label. */
  badge?: () => number | null;
}

export function tabs<V extends string>(o: { label: string; value: Signal<V>; tabs: readonly TabDef<V>[]; keep?: boolean }): HTMLElement {
  const base = uniqueId("tabs");
  const parent = currentScope();
  const buttons = o.tabs.map((tb) =>
    h(
      "button",
      {
        type: "button",
        role: "tab",
        id: base + "-t-" + tb.id,
        class: "tabs__tab",
        "aria-controls": base + "-p-" + tb.id,
        "aria-selected": () => (o.value() === tb.id ? "true" : "false"),
        tabindex: () => (o.value() === tb.id ? "0" : "-1"),
        onClick: () => o.value.set(tb.id),
      },
      typeof tb.label === "function" ? (tb.label as () => string) : read(tb.label),
      tb.badge ? h("span", { class: "tabs__badge", hidden: () => !tb.badge!() }, () => String(tb.badge!() ?? "")) : null
    )
  );
  const list = h("div", { class: "tabs__list", role: "tablist", "aria-label": o.label }, buttons);
  list.addEventListener("keydown", (e) => {
    const i = o.tabs.findIndex((tb) => tb.id === o.value.peek());
    let j = -1;
    if (e.key === "ArrowRight") j = (i + 1) % o.tabs.length;
    else if (e.key === "ArrowLeft") j = (i - 1 + o.tabs.length) % o.tabs.length;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = o.tabs.length - 1;
    if (j < 0) return;
    e.preventDefault();
    o.value.set(o.tabs[j].id);
    buttons[j].focus();
  });
  const panels = new Map<V, { el: HTMLElement; scope: Scope }>();
  const body = h("div", { class: "tabs__body" });
  effect(() => {
    const id = o.value();
    untrack(() => {
      for (const [k, p] of panels) {
        if (k === id) continue;
        if (o.keep) p.el.hidden = true;
        else {
          p.scope.dispose();
          p.el.remove();
          panels.delete(k);
        }
      }
      let p = panels.get(id);
      if (!p) {
        const def = o.tabs.find((tb) => tb.id === id) ?? o.tabs[0];
        const scope = parent ? parent.child() : new Scope();
        const el = h("div", { class: "tabs__panel", role: "tabpanel", id: base + "-p-" + def.id, "aria-labelledby": base + "-t-" + def.id, tabindex: "0" });
        el.appendChild(scope.run(() => def.render(scope)));
        p = { el, scope };
        panels.set(id, p);
        body.appendChild(el);
      }
      p.el.hidden = false;
    });
  });
  return h("div", { class: "tabs" }, list, body);
}
