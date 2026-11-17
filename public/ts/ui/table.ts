/**
 * Data table: semantic <table>, sortable headers (aria-sort, buttons),
 * horizontal scroll on narrow screens, empty row.
 *
 *   table({
 *     label: t("nav_audit"),
 *     rows: () => entries(),
 *     key: (e) => e.t + e.action,
 *     columns: [
 *       { id: "t", label: t("col_state"), cell: (e) => fmt.dateTime(e.t), sort: (e) => e.t ?? "" },
 *       { id: "action", label: t("col_actions"), cell: (e) => e.action ?? "" },
 *       { id: "ip", label: "IP", cell: (e) => h("code", null, e.ip ?? ""), mono: true },
 *     ],
 *     empty: () => emptyState({ icon: "scroll-text", title: t("acts_none") }),
 *   })
 */
import { h, type Child } from "../core/dom.js";
import { signal, effect } from "../core/signal.js";

export interface Column<T> {
  id: string;
  label: string;
  cell: (row: T) => Child;
  /** Sort key; omit for unsortable columns. */
  sort?: (row: T) => string | number;
  align?: "start" | "end";
  mono?: boolean;
  /** Hide below 720 px. */
  wide?: boolean;
}

export function table<T>(o: { label: string; columns: Column<T>[]; rows: () => readonly T[]; key?: (row: T) => string; empty?: () => Node; initialSort?: { id: string; dir: 1 | -1 } }): HTMLElement {
  const sort = signal<{ id: string; dir: 1 | -1 } | null>(o.initialSort ?? null);
  const head = h(
    "tr",
    null,
    o.columns.map((c) =>
      h(
        "th",
        {
          scope: "col",
          class: [c.align === "end" && "is-end", c.wide && "is-wide"],
          "aria-sort": c.sort ? () => (sort()?.id === c.id ? (sort()!.dir === 1 ? "ascending" : "descending") : "none") : undefined,
        },
        c.sort
          ? h(
              "button",
              {
                type: "button",
                class: "tbl__sort",
                onClick: () => {
                  const s = sort.peek();
                  sort.set(s?.id === c.id ? { id: c.id, dir: s.dir === 1 ? -1 : 1 } : { id: c.id, dir: 1 });
                },
              },
              c.label
            )
          : c.label
      )
    )
  );
  const body = h("tbody");
  effect(() => {
    let rows = [...o.rows()];
    const s = sort();
    const col = s && o.columns.find((c) => c.id === s.id);
    if (s && col?.sort) {
      const k = col.sort;
      rows.sort((a, b) => {
        const x = k(a);
        const y = k(b);
        return (x < y ? -1 : x > y ? 1 : 0) * s.dir;
      });
    }
    if (!rows.length && o.empty) {
      body.replaceChildren(h("tr", null, h("td", { colspan: String(o.columns.length), class: "tbl__empty" }, o.empty())));
      return;
    }
    body.replaceChildren(...rows.map((r) => h("tr", null, o.columns.map((c) => h("td", { class: [c.align === "end" && "is-end", c.mono && "is-mono", c.wide && "is-wide"] }, c.cell(r))))));
    rows = [];
  });
  return h("div", { class: "tbl-wrap", role: "region", "aria-label": o.label, tabindex: "0" }, h("table", { class: "tbl" }, h("thead", null, head), body));
}
