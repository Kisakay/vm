/**
 * #/audit (admin) - the server's audit journal, newest first: how many
 * entries to load (the server reads at most 500), filters on action,
 * target, free text and a local date range, local times, pages of 50.
 * Filters live in the query string (`?action=user-create&q=bob`) so a
 * filtered view can be bookmarked or linked from elsewhere.
 */
import { h } from "../core/dom.js";
import { computed, effect, signal } from "../core/signal.js";
import { t, fmt } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import { endpoints } from "../core/api.js";
import { resource } from "../core/resource.js";
import type { AuditEntry } from "../core/types.js";
import { button, callout, emptyState, led, searchBox, section, selectField, skeleton, table, textField } from "../ui/index.js";
import { setActions } from "../shell/page.js";
import { auditActions, filterAudit, isFailure, pageCount, pageOf, type AuditFilter } from "./parts/audit-logic.js";

const LIMITS = [100, 250, 500] as const;
const PAGE = 50;

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const q0 = ctx.query;
  const limitRaw = Number(q0.get("limit"));
  const limit = signal<number>((LIMITS as readonly number[]).includes(limitRaw) ? limitRaw : 100);
  const action = signal(q0.get("action") ?? "");
  const target = signal(q0.get("target") ?? "");
  const text = signal(q0.get("q") ?? "");
  const from = signal(q0.get("from") ?? "");
  const to = signal(q0.get("to") ?? "");
  const page = signal(0);

  const log = resource(ctx.scope, (s) => endpoints.audit(limit.peek(), s));
  const reload = (quiet = true) => void log.reload({ quiet });

  setActions(button({ label: t("refresh"), icon: "refresh-cw", busy: () => log.loading(), onClick: () => reload() }));

  // Mirror the filters in the URL without a history entry or a re-mount.
  effect(() => {
    const p = new URLSearchParams();
    if (limit() !== 100) p.set("limit", String(limit()));
    for (const [k, v] of [["action", action()], ["target", target()], ["q", text()], ["from", from()], ["to", to()]] as const) if (v.trim()) p.set(k, v.trim());
    const qs = p.toString();
    history.replaceState(history.state, "", "#/audit" + (qs ? "?" + qs : ""));
  });

  const filter = computed<AuditFilter>(() => ({ action: action(), target: target(), q: text(), from: from(), to: to() }));
  const entries = computed(() => log.data()?.entries ?? []);
  const shown = computed(() => filterAudit(entries(), filter()));
  const filtering = computed(() => !!(action() || target().trim() || text().trim() || from() || to()));
  // Any filter change goes back to the first page.
  effect(() => {
    filter();
    page.set(0);
  });

  // ---------------------------------------------------------------- filters
  const actionSel = selectField({
    label: t("audit_f_action"),
    value: action.peek(),
    options: () => {
      const list = auditActions(entries());
      if (action() && !list.includes(action())) list.unshift(action());
      return [{ value: "", label: t("audit_f_any") }, ...list.map((a) => ({ value: a, label: a }))];
    },
    onChange: (v) => action.set(v),
  });
  const targetField = textField({ label: t("audit_f_target"), mono: true, value: target.peek(), placeholder: t("audit_f_target_ph"), autocomplete: "off", onInput: (v) => target.set(v) });
  const fromField = textField({ label: t("audit_f_from"), value: from.peek(), attrs: { type: "date", max: () => to() || undefined }, onInput: (v) => from.set(v) });
  const toField = textField({ label: t("audit_f_to"), value: to.peek(), attrs: { type: "date", min: () => from() || undefined }, onInput: (v) => to.set(v) });
  fromField.input.addEventListener("change", () => from.set(fromField.value()));
  toField.input.addEventListener("change", () => to.set(toField.value()));
  const limitSel = selectField({
    label: t("audit_f_limit"),
    value: String(limit.peek()),
    options: LIMITS.map((n) => ({ value: String(n), label: t("audit_last_n", { n }) })),
    onChange: (v) => {
      limit.set(Number(v));
      reload(false);
    },
  });
  const clear = () => {
    action.set("");
    actionSel.set("");
    target.set("");
    targetField.set("");
    text.set("");
    from.set("");
    fromField.set("");
    to.set("");
    toField.set("");
  };

  const filters = h(
    "div",
    { class: "audit-filters", role: "search", "aria-label": t("audit_filters") },
    h("div", { class: "audit-filters__q" }, h("span", { class: "field__label", "aria-hidden": "true" }, t("audit_f_text_short")), searchBox({ label: t("audit_f_text"), placeholder: t("audit_f_text_ph"), value: text })),
    actionSel.el,
    targetField.el,
    fromField.el,
    toField.el,
    limitSel.el,
    h("div", { class: "audit-filters__clear", hidden: () => !filtering() }, button({ label: t("filter_clear"), icon: "x", size: "sm", variant: "ghost", onClick: clear }))
  );

  // ------------------------------------------------------------------ table
  const pageRows = computed(() => pageOf(shown(), page(), PAGE));
  const theTable = table<AuditEntry>({
    label: t("nav_audit"),
    rows: () => pageRows(),
    columns: [
      {
        id: "t",
        label: t("audit_col_time"),
        cell: (e) =>
          e.raw !== undefined && e.action === undefined
            ? ""
            : h("time", { class: "audit-time", datetime: e.t, title: e.t ?? "" }, e.t ? fmt.dateTime(e.t) : "—"),
      },
      {
        id: "action",
        label: t("audit_col_action"),
        cell: (e) =>
          e.raw !== undefined && e.action === undefined
            ? h("span", { class: "tag tag--warn" }, t("audit_raw"))
            : h(
                "button",
                { type: "button", class: "audit-action", title: t("audit_only", { action: e.action || "" }), onClick: () => (action.set(e.action || ""), actionSel.set(e.action || "")) },
                isFailure(e) ? led("fault", t("audit_failed")) : null,
                h("code", null, e.action || "?")
              ),
      },
      { id: "target", label: t("audit_col_target"), mono: true, cell: (e) => (e.raw !== undefined && e.action === undefined ? "" : e.target || "") },
      {
        id: "detail",
        label: t("audit_col_detail"),
        cell: (e) =>
          e.raw !== undefined && e.action === undefined
            ? h("code", { class: "audit-raw" }, e.raw)
            : h("span", { class: "audit-detail" }, e.detail || "", e.ip ? h("span", { class: "audit-ip" }, t("audit_from_ip", { ip: e.ip })) : null),
      },
    ],
    empty: () =>
      filtering()
        ? emptyState({ icon: "search", title: t("audit_nomatch"), body: t("audit_nomatch_d"), action: button({ label: t("filter_clear"), icon: "x", onClick: clear }) })
        : emptyState({ icon: "scroll-text", title: t("audit_empty"), body: t("audit_empty_d") }),
  });

  const pager = h(
    "nav",
    { class: "pager", "aria-label": t("audit_pages"), hidden: () => pageCount(shown().length, PAGE) < 2 },
    button({ label: t("audit_prev"), icon: "arrow-left", size: "sm", disabled: () => page() === 0, onClick: () => page.update((p) => p - 1) }),
    h("span", { class: "pager__where", "aria-live": "polite" }, () => t("audit_page", { n: page() + 1, total: pageCount(shown().length, PAGE) })),
    button({ label: t("audit_next"), icon: "arrow-right", size: "sm", disabled: () => page() >= pageCount(shown().length, PAGE) - 1, onClick: () => page.update((p) => p + 1) })
  );

  const count = h("p", { class: "tally", "aria-live": "polite" }, () =>
    filtering() ? t("audit_count_filtered", { n: shown().length, total: entries().length }) : t("audit_count", { n: entries().length })
  );

  const body = h("div", { class: "audit-body" });
  effect(() => {
    if (log.loading() && !log.data()) return void body.replaceChildren(skeleton("lines", 6));
    if (log.error() && !log.data()) return void body.replaceChildren(callout({ tone: "fault", title: t("audit_load_failed"), body: log.error()!, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => reload(false) }) }));
    body.replaceChildren(count, theTable, pager);
  });

  root.append(h("div", { class: "audit" }, section({ description: t("audit_intro") }, filters, body)));
}
