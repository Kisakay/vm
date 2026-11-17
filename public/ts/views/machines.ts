/**
 * #/machines - the rack: every VM, container and pending setup of the
 * selected node, live. Filters (text, kind, owner for admins, sort),
 * keyboard navigation (see views/parts/rack.ts), bulk start/stop/delete
 * for VMs, power-on sequence on first load.
 */
import { h } from "../core/dom.js";
import { computed, effect } from "../core/signal.js";
import { t, tn } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import { filterMachines, sortMachines, ledCounts, type Led } from "../core/inventory.js";
import { button, linkButton, searchBox, segmented, selectField, emptyState, skeleton, callout, led } from "../ui/index.js";
import { setActions } from "../shell/page.js";
import { machines, inventoryReady, inventoryError, refreshInventory, cpuOf, rackQuery, rackKind, rackOwner, rackSort, selection, setSelection, clearSelection, isAdmin, canOperate, incusAvailable, inventory, role } from "../store.js";
import { bulkVmAction, deleteVms } from "../actions.js";
import { rack, sampleVmCpu, myEmail, STATE_LABEL } from "./parts/rack.js";

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const { scope } = ctx;
  if (isAdmin()) setActions(linkButton({ label: t("act_new_machine"), href: "#/create", icon: "plus", variant: "primary" }));

  const showKind = computed(() => incusAvailable() || inventory().cts.length > 0);
  const filtered = computed(() => {
    const kind = showKind() ? rackKind() : "all";
    const list = filterMachines(machines(), { q: rackQuery(), kind, owner: isAdmin() ? rackOwner() : "all" }, { isAdmin: isAdmin(), me: myEmail() });
    return sortMachines(list, rackSort(), cpuOf);
  });
  const filtering = computed(() => !!rackQuery().trim() || (showKind() && rackKind() !== "all") || (isAdmin() && rackOwner() !== "all"));

  // ---------------------------------------------------------------- toolbar
  const kindSeg = segmented({
    label: t("filter_kind"),
    value: rackKind,
    size: "sm",
    options: [
      { value: "all", label: t("filter_all") },
      { value: "vm", label: t("filter_vms") },
      { value: "ct", label: t("filter_cts") },
    ],
  });
  const ownerSeg = segmented({
    label: t("filter_owner"),
    value: rackOwner,
    size: "sm",
    options: [
      { value: "all", label: t("filter_owner_all") },
      { value: "mine", label: t("filter_owner_mine") },
      { value: "others", label: t("filter_owner_others") },
    ],
  });
  const sort = selectField({
    label: t("sort_label"),
    value: rackSort.peek(),
    options: [
      { value: "name", label: t("sort_name") },
      { value: "state", label: t("sort_state") },
      { value: "cpu", label: t("sort_cpu") },
      { value: "ram", label: t("sort_ram") },
    ],
    onChange: (v) => rackSort.set(v as "name"),
    class: "field--inline",
  });
  const kindWrap = h("div", { class: "toolbar__group", hidden: () => !showKind() }, kindSeg);
  const ownerWrap = h("div", { class: "toolbar__group toolbar__group--owner", hidden: () => !isAdmin() }, ownerSeg);
  const toolbar = h(
    "div",
    { class: "toolbar", role: "search", "aria-label": t("filter_label") },
    searchBox({ label: t("filter_search"), placeholder: t("filter_search_ph"), value: rackQuery }),
    kindWrap,
    ownerWrap,
    h("div", { class: "toolbar__spacer" }),
    sort.el
  );

  // ----------------------------------------------------------------- counts
  const counts = computed(() => ledCounts(filtered()));
  const order: Led[] = ["run", "busy", "frozen", "fault", "idle"];
  const tally = h("p", { class: "tally", "aria-live": "polite" });
  effect(() => {
    const c = counts();
    const total = filtered().length;
    tally.replaceChildren(
      h("span", { class: "tally__total" }, tn(total, "rack_count_one", "rack_count_many")),
      ...order.filter((k) => c[k] > 0).map((k) => h("span", { class: "tally__item" }, led(k), h("b", null, String(c[k])), " ", t(STATE_LABEL[k])))
    );
  });

  // ------------------------------------------------------------------- rack
  const empty = () =>
    h(
      "div",
      null,
      (() => {
        const slot = h("div");
        effect(() => {
          if (filtering()) {
            slot.replaceChildren(
              emptyState({
                icon: "search",
                title: rackQuery().trim() ? t("rack_nomatch_q", { q: rackQuery().trim() }) : t("rack_nomatch"),
                body: t("rack_nomatch_d"),
                action: button({ label: t("filter_clear"), icon: "x", onClick: () => (rackQuery.set(""), rackKind.set("all"), rackOwner.set("all")) }),
              })
            );
          } else if (isAdmin()) {
            slot.replaceChildren(emptyState({ icon: "server", title: t("rack_empty"), body: t("rack_empty_d"), action: linkButton({ label: t("act_new_machine"), href: "#/create", icon: "plus", variant: "primary" }) }));
          } else {
            slot.replaceChildren(emptyState({ icon: "server", title: t("rack_empty_user"), body: role() === "user" ? t("rack_empty_user_d") : t("rack_empty_reader_d") }));
          }
        });
        return slot;
      })()
    );

  const theRack = rack({ label: t("rack_label"), machines: filtered, selectable: () => canOperate(), boot: true, empty });
  const loading = skeleton("rack", 4);
  const failed = h("div");
  const body = h("div", { class: "machines__rack" }, loading, failed, theRack);
  effect(() => {
    const ready = inventoryReady();
    const err = inventoryError();
    loading.hidden = ready || !!err;
    theRack.hidden = !ready;
    failed.replaceChildren(
      !ready && err
        ? callout({ tone: "fault", title: t("rack_load_failed"), body: err, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void refreshInventory().catch(() => {}) }) })
        : ""
    );
  });

  // --------------------------------------------------------------- bulk bar
  const selectedNames = computed(() => [...selection()]);
  const visibleVms = computed(() => filtered().filter((m) => m.kind === "vm").map((m) => m.name));
  // One bulk run at a time. Buttons stay enabled while the confirmation is
  // open so focus can return to the one that opened it.
  let running = false;
  const run = (fn: () => Promise<unknown>) => async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } finally {
      running = false;
    }
  };
  const bulk = h(
    "div",
    { class: "bulk", role: "region", "aria-label": t("bulk_label"), hidden: () => selection().size === 0 },
    h("p", { class: "bulk__count", "aria-live": "polite" }, () => tn(selection().size, "bulk_selected_one", "bulk_selected_many")),
    h(
      "div",
      { class: "bulk__actions" },
      button({ label: t("act_start"), icon: "play", size: "sm", onClick: run(() => bulkVmAction(selectedNames.peek(), "start")) }),
      button({ label: t("act_stop"), icon: "square", size: "sm", onClick: run(() => bulkVmAction(selectedNames.peek(), "shutdown")) }),
      isAdmin() ? button({ label: t("act_delete"), icon: "trash-2", variant: "danger", size: "sm", onClick: run(() => deleteVms(selectedNames.peek())) }) : null,
      h("span", { class: "bulk__sep", "aria-hidden": "true" }),
      button({ label: () => t("bulk_select_all", { n: visibleVms().length }), size: "sm", variant: "ghost", onClick: () => setSelection(visibleVms.peek()), disabled: () => visibleVms().every((n) => selection().has(n)) }),
      button({ label: t("bulk_clear"), icon: "x", size: "sm", variant: "ghost", onClick: () => clearSelection() })
    )
  );

  // Escape clears the selection (unless a dialog / menu / palette handled it).
  scope.on(document, "keydown", (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open], .menu")) return;
    if (selection.peek().size) clearSelection();
  });
  scope.add(() => clearSelection());

  sampleVmCpu(scope);

  root.append(
    h(
      "div",
      { class: "machines" },
      toolbar,
      tally,
      body,
      bulk
    )
  );
}
