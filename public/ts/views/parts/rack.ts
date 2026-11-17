/**
 * The rack: one 1U unit per machine (VM, container, pending setup).
 *
 *   rack({ label: t("rack_label"), machines: () => visible(), selectable: true, boot: true, empty: () => emptyState(…) })
 *
 * Keyboard (WAI-ARIA grid, row focus): ↑/↓/Home/End/PageUp/PageDown move
 * between units, Enter opens the unit, Space selects it (VMs), → / ← walk
 * the unit's controls, Tab leaves the rack. One tab stop for the whole rack.
 *
 * Shared by #/machines (full rack) and the dashboard (compact, read-only).
 * `views/parts/` holds pieces shared by several views.
 */
import { h, focusQuiet, prefersReducedMotion, uniqueId } from "../../core/dom.js";
import { Scope, currentScope } from "../../core/scope.js";
import { signal, effect, untrack, type Signal } from "../../core/signal.js";
import { t, fmt, type Key } from "../../core/i18n.js";
import { navigate, hrefOf } from "../../core/router.js";
import { vmActions, ctActions, vmRunning, lastCpu, type Machine, type Led } from "../../core/inventory.js";
import { endpoints, isStale } from "../../core/api.js";
import { led, bargraph } from "../../ui/meter.js";
import { menuButton, type MenuEntry } from "../../ui/menu.js";
import { avatar } from "../../ui/blocks.js";
import { cpuOf, selection, toggleSelected, canOperate, isAdmin, env, inventory, setVmCpu, me } from "../../store.js";
import { vmAction, ctAction, deleteVms, openConsole, cancelPending, VM_ACTION_LABEL, CT_ACTION_LABEL } from "../../actions.js";

export const STATE_LABEL: Record<Led, Key> = { run: "state_running", idle: "state_stopped", fault: "state_fault", frozen: "state_frozen", busy: "state_busy" };

/** Human state of a machine (pending setups have their own wording). */
export function stateText(m: Machine): string {
  if (m.kind === "pending") return t("state_pending");
  if (m.kind === "vm" && /in shutdown|shutting/i.test(m.state)) return t("state_stopping");
  return t(STATE_LABEL[m.led]);
}

export function machineHref(m: Machine): string {
  if (m.kind === "vm") return hrefOf("/vm/:name", { name: m.name });
  if (m.kind === "ct") return hrefOf("/ct/:name", { name: m.name });
  return hrefOf("/setup/:id", { id: m.pending!.id });
}

const KIND_LABEL: Record<Machine["kind"], string> = { vm: "KVM", ct: "LXC", pending: "KVM" };

function cpuReadout(m: Machine): string {
  const p = cpuOf(m);
  if (p !== null && m.led !== "idle") return fmt.pct(p);
  if (m.kind === "ct" && !m.vcpus) return t("unit_no_limit");
  return t("unit_vcpu", { n: m.vcpus });
}

function ramReadout(m: Machine): string {
  if (m.memUsedMiB !== null && m.memTotalMiB > 0) return fmt.bytesPair(m.memUsedMiB * 1048576, m.memTotalMiB * 1048576);
  if (m.memUsedMiB !== null) return fmt.mib(m.memUsedMiB);
  if (m.memTotalMiB > 0) return fmt.mib(m.memTotalMiB);
  return t("unit_no_limit");
}

/** Primary power switch of a unit, or null when there is nothing to flip. */
function powerSwitch(ms: Signal<Machine>): HTMLElement {
  const wrap = h("span", { class: "unit__power" });
  effect(() => {
    const m = ms();
    if (!canOperate()) {
      wrap.replaceChildren();
      return;
    }
    let label = "";
    let ic: "play" | "square" | "plus" = "play";
    let run: (() => void) | null = null;
    if (m.kind === "pending") {
      label = t("act_setup");
      ic = "plus";
      run = () => navigate(machineHref(m));
    } else if (m.kind === "vm") {
      const acts = vmActions(m.state);
      if (acts.includes("start")) [label, ic, run] = [t("act_start"), "play", () => void vmAction(m.name, "start")];
      else if (acts.includes("resume")) [label, ic, run] = [t("act_resume"), "play", () => void vmAction(m.name, "resume")];
      else if (acts.includes("shutdown")) [label, ic, run] = [t("act_stop"), "square", () => void vmAction(m.name, "shutdown")];
    } else {
      const acts = ctActions(m.state);
      if (acts.includes("start")) [label, ic, run] = [t("act_start"), "play", () => void ctAction(m.name, "start")];
      else if (acts.includes("unfreeze")) [label, ic, run] = [t("act_unfreeze"), "play", () => void ctAction(m.name, "unfreeze")];
      else if (acts.includes("stop")) [label, ic, run] = [t("act_stop"), "square", () => void ctAction(m.name, "stop")];
    }
    if (!run) {
      wrap.replaceChildren();
      return;
    }
    const go = run;
    const on = ic === "square";
    wrap.replaceChildren(
      h(
        "button",
        { type: "button", class: ["sw", on && "sw--on"], tabindex: "-1", "aria-label": label + " " + m.name, title: label + " " + m.name, onClick: (e: MouseEvent) => (e.stopPropagation(), go()) },
        h("span", { class: "sw__track", "aria-hidden": "true" }, h("span", { class: "sw__knob" })),
        h("span", { class: "sw__label" }, label)
      )
    );
  });
  return wrap;
}

function menuItems(m: Machine): MenuEntry[] {
  const items: MenuEntry[] = [{ label: t("act_open"), icon: "arrow-right", onSelect: () => navigate(machineHref(m)) }];
  if (m.kind === "pending") {
    if (canOperate()) items.push("separator", { label: t("act_cancel_setup"), icon: "trash-2", danger: true, onSelect: () => void cancelPending(m.pending!) });
    return items;
  }
  if (!canOperate()) return items;
  if (m.kind === "vm") {
    const acts = vmActions(m.state);
    if (vmRunning(m) && env().console) items.push({ label: t("act_console"), icon: "monitor", onSelect: () => void openConsole(m.name) });
    for (const a of acts) {
      if (a === "start" || a === "shutdown") continue;
      if (a === "destroy" && !isAdmin()) continue;
      items.push({ label: t(VM_ACTION_LABEL[a]), icon: a === "reboot" ? "rotate-ccw" : a === "suspend" ? "pause" : a === "resume" ? "play" : "ban", danger: a === "destroy", onSelect: () => void vmAction(m.name, a) });
    }
    if (isAdmin()) items.push("separator", { label: t("act_delete_named", { name: m.name }), icon: "trash-2", danger: true, onSelect: () => void deleteVms([m.name]) });
  } else {
    if (m.led === "run") items.push({ label: t("act_shell"), icon: "terminal", onSelect: () => navigate(machineHref(m) + "?tab=shell") });
    for (const a of ctActions(m.state)) {
      if (a === "start" || a === "stop" || a === "unfreeze") continue;
      items.push({ label: t(CT_ACTION_LABEL[a]), icon: a === "restart" ? "rotate-ccw" : a === "freeze" ? "snowflake" : "ban", danger: a === "kill", onSelect: () => void ctAction(m.name, a) });
    }
  }
  return items;
}

function expiry(m: Machine): HTMLElement | null {
  if (!m.expiresAt) return null;
  const d = new Date(m.expiresAt);
  if (Number.isNaN(d.getTime())) return null;
  const past = d.getTime() < Date.now();
  return h("span", { class: ["tag", past ? "tag--fault" : "tag--warn"] }, past ? t("unit_expired") : t("unit_expires", { date: fmt.date(m.expiresAt) }));
}

interface UnitOpts {
  compact: boolean;
  selectable: () => boolean;
  showOwner: () => boolean;
}

function unit(ms: Signal<Machine>, o: UnitOpts): HTMLElement {
  const m0 = ms.peek();
  const isVm = m0.kind === "vm";
  const selected = () => isVm && selection().has(ms().name);
  const nameLink = h("a", { class: "unit__name", href: () => machineHref(ms()), tabindex: "-1" }, () => ms().name);
  const ledEl = led(() => ms().led);
  const earInner = [ledEl, h("span", { class: "unit__kind", "aria-hidden": "true" }, KIND_LABEL[m0.kind])];
  const ear = isVm
    ? h(
        "button",
        {
          type: "button",
          class: "unit__ear",
          tabindex: "-1",
          disabled: () => !o.selectable(),
          "aria-pressed": () => (selected() ? "true" : "false"),
          "aria-label": () => t("unit_select", { name: ms().name }),
          onClick: (e: MouseEvent) => {
            e.stopPropagation();
            if (o.selectable()) toggleSelected(ms().name);
          },
        },
        earInner
      )
    : h("span", { class: "unit__ear" }, earInner);

  const cells: HTMLElement[] = [
    h("div", { role: "gridcell", class: "unit__cell unit__cell--ear" }, ear),
    h(
      "div",
      { role: "gridcell", class: "unit__cell unit__id" },
      nameLink,
      h(
        "span",
        { class: "unit__sub" },
        h("span", { class: () => "unit__state unit__state--" + ms().led }, () => stateText(ms())),
        h("span", { class: "unit__os" }, () => (ms().kind === "pending" ? ms().description || "" : ms().os.label)),
        (() => {
          const slot = h("span", { class: "unit__tags" });
          effect(() => slot.replaceChildren(...[expiry(ms())].filter((x): x is HTMLElement => !!x)));
          return slot;
        })()
      )
    ),
    h(
      "div",
      { role: "gridcell", class: "unit__cell unit__cpu" },
      bargraph({ label: t("unit_cpu"), value: () => (ms().led === "idle" || ms().kind === "pending" ? null : cpuOf(ms())), readout: () => cpuReadout(ms()), size: o.compact ? "sm" : "md" })
    ),
    h(
      "div",
      { role: "gridcell", class: "unit__cell unit__ram" },
      bargraph({ label: t("unit_ram"), value: () => ms().memPct, readout: () => ramReadout(ms()), size: o.compact ? "sm" : "md" })
    ),
  ];
  if (!o.compact) {
    cells.push(h("div", { role: "gridcell", class: "unit__cell unit__ip" }, () => ms().ip ?? ""));
    const owner = h("div", { role: "gridcell", class: "unit__cell unit__owner" });
    effect(() => {
      const m = ms();
      if (!o.showOwner() || m.owner === undefined) {
        owner.replaceChildren();
        return;
      }
      owner.replaceChildren(m.owner ? h("span", { class: "unit__owner-in", title: m.owner }, avatar({ email: m.owner }, 22), h("span", { class: "unit__owner-name" }, m.owner.split("@")[0])) : h("span", { class: "unit__none", title: t("unit_unassigned") }, "—", h("span", { class: "sr-only" }, t("unit_unassigned"))));
    });
    cells.push(owner);
    cells.push(
      h(
        "div",
        { role: "gridcell", class: "unit__cell unit__act" },
        powerSwitch(ms),
        (() => {
          const b = menuButton({ label: () => t("unit_more", { name: ms().name }), icon: "ellipsis", items: () => menuItems(ms()), size: "sm" });
          b.tabIndex = -1;
          return b;
        })()
      )
    );
  }
  const row = h(
    "div",
    {
      role: "row",
      class: () => ["unit", "unit--" + ms().kind, selected() && "is-selected"],
      tabindex: "-1",
      "aria-selected": isVm && !o.compact ? () => (selected() ? "true" : "false") : undefined,
      onClick: (e: MouseEvent) => {
        const tg = e.target as HTMLElement;
        if (tg.closest("button, a, input, .menu")) return;
        navigate(machineHref(ms()));
      },
    },
    cells
  );
  return row;
}

export interface RackOpts {
  label: string;
  machines: () => readonly Machine[];
  /** VMs can be selected (bulk actions). */
  selectable?: () => boolean;
  /** Dense read-only variant (dashboard). */
  compact?: boolean;
  /** Power-on sequence the first time units appear (once per page load). */
  boot?: boolean;
  empty: () => Node;
}

let booted = false;

export function rack(o: RackOpts): HTMLElement {
  const parent = currentScope() ?? new Scope();
  const selectable = o.selectable ?? (() => false);
  const rows = new Map<string, { el: HTMLElement; ms: Signal<Machine>; scope: Scope }>();
  const body = h("div", { class: "rack__body", role: "rowgroup" });
  const emptySlot = h("div", { class: "rack__empty" });
  const head = h(
    "div",
    { class: "rack__head", role: "rowgroup" },
    h(
      "div",
      { role: "row", class: "rack__head-row" },
      h("span", { role: "columnheader", class: "rack__col rack__col--ear" }, h("span", { class: "sr-only" }, t("col_state"))),
      h("span", { role: "columnheader", class: "rack__col" }, t("col_machine")),
      h("span", { role: "columnheader", class: "rack__col" }, t("unit_cpu")),
      h("span", { role: "columnheader", class: "rack__col" }, t("unit_ram")),
      o.compact ? null : h("span", { role: "columnheader", class: "rack__col rack__col--ip" }, t("col_address")),
      o.compact ? null : h("span", { role: "columnheader", class: "rack__col rack__col--owner" }, () => (isAdmin() ? t("col_owner") : "")),
      o.compact ? null : h("span", { role: "columnheader", class: "rack__col rack__col--act" }, h("span", { class: "sr-only" }, t("col_actions")))
    )
  );
  // Keyboard model, announced once when the rack gets focus.
  const hintId = uniqueId("rack-hint");
  const hint = h("p", { id: hintId, class: "sr-only" }, t("rack_keys_hint"));
  const grid = h(
    "div",
    {
      class: ["rack", o.compact && "rack--compact"],
      role: "grid",
      "aria-label": o.label,
      "aria-describedby": hintId,
      "aria-multiselectable": !o.compact ? () => (selectable() ? "true" : null) : undefined,
    },
    head,
    body
  );
  effect(() => {
    grid.classList.toggle("rack--owner", isAdmin());
  });
  const wrap = h("div", { class: "rack-wrap" }, hint, grid, emptySlot);
  let active: string | null = null;
  let emptyEl: Node | null = null;

  const unitOpts: UnitOpts = { compact: !!o.compact, selectable, showOwner: () => isAdmin() };

  effect(() => {
    const list = o.machines();
    untrack(() => {
      const keep = new Set(list.map((m) => m.key));
      for (const [k, r] of rows) {
        if (!keep.has(k)) {
          r.scope.dispose();
          r.el.remove();
          rows.delete(k);
        }
      }
      const order: HTMLElement[] = [];
      for (const m of list) {
        let r = rows.get(m.key);
        if (r) r.ms.set(m);
        else {
          const scope = parent.child();
          const ms = signal(m);
          const el = scope.run(() => unit(ms, unitOpts));
          el.dataset.key = m.key;
          r = { el, ms, scope };
          rows.set(m.key, r);
        }
        order.push(r.el);
      }
      order.forEach((el, i) => {
        if (body.children[i] !== el) body.insertBefore(el, body.children[i] ?? null);
      });
      grid.hidden = list.length === 0;
      if (list.length) emptySlot.replaceChildren();
      else {
        emptyEl ??= o.empty();
        if (emptyEl.parentNode !== emptySlot) emptySlot.replaceChildren(emptyEl);
      }
      // Roving tab stop: keep the active unit if it survived.
      if (!active || !rows.has(active)) active = list[0]?.key ?? null;
      for (const [k, r] of rows) r.el.tabIndex = k === active ? 0 : -1;
      if (o.boot && !booted && list.length) {
        booted = true;
        if (!prefersReducedMotion()) {
          order.forEach((el, i) => el.style.setProperty("--i", String(i)));
          grid.classList.add("is-booting");
          setTimeout(() => grid.classList.remove("is-booting"), order.length * 40 + 700);
        }
      }
    });
  });

  const rowEls = () => Array.from(body.children) as HTMLElement[];
  const focusRow = (el: HTMLElement | undefined) => {
    if (!el) return;
    active = el.dataset.key ?? null;
    for (const r of rowEls()) r.tabIndex = r === el ? 0 : -1;
    focusQuiet(el);
    el.scrollIntoView({ block: "nearest" });
  };

  grid.addEventListener("focusin", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".unit");
    if (row?.dataset.key && row.dataset.key !== active) {
      active = row.dataset.key;
      for (const r of rowEls()) r.tabIndex = r === row ? 0 : -1;
    }
  });

  grid.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const tg = e.target as HTMLElement;
    const row = tg.closest<HTMLElement>(".unit");
    if (!row) return;
    const all = rowEls();
    const i = all.indexOf(row);
    const onRow = tg === row;
    const controls = Array.from(row.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]"));
    switch (e.key) {
      case "ArrowDown":
        focusRow(all[Math.min(all.length - 1, i + 1)]);
        break;
      case "ArrowUp":
        focusRow(all[Math.max(0, i - 1)]);
        break;
      case "Home":
        if (!onRow) return;
        focusRow(all[0]);
        break;
      case "End":
        if (!onRow) return;
        focusRow(all[all.length - 1]);
        break;
      case "PageDown":
        focusRow(all[Math.min(all.length - 1, i + 10)]);
        break;
      case "PageUp":
        focusRow(all[Math.max(0, i - 10)]);
        break;
      case "ArrowRight": {
        const j = onRow ? 0 : controls.indexOf(tg) + 1;
        if (j < controls.length) focusQuiet(controls[j]);
        break;
      }
      case "ArrowLeft": {
        if (onRow) return;
        const j = controls.indexOf(tg) - 1;
        if (j >= 0) focusQuiet(controls[j]);
        else focusQuiet(row);
        break;
      }
      case "Enter":
        if (!onRow) return;
        navigate(machineHref(rows.get(row.dataset.key || "")!.ms.peek()));
        break;
      case " ": {
        if (!onRow) return;
        const m = rows.get(row.dataset.key || "")?.ms.peek();
        if (m?.kind === "vm" && selectable()) toggleSelected(m.name);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  });

  return wrap;
}

/**
 * VM CPU % for the rack: the last point of each running VM's metrics
 * history (`/history?range=live`, a database read - no virsh call), polled
 * every 15 s while the view is open. Stops quietly when history is off.
 */
export function sampleVmCpu(scope: Scope): void {
  let disabled = false;
  const tick = async () => {
    if (disabled || document.hidden) return;
    const running = inventory.peek().vms.filter(vmRunning).map((v) => v.name);
    const out = new Map<string, number | null>();
    const queue = [...running];
    const worker = async () => {
      while (queue.length && scope.alive) {
        const n = queue.shift()!;
        try {
          const j = await endpoints.vmHistory(n, "live", scope.signal);
          out.set(n, lastCpu(j.points, Date.now()));
        } catch (e) {
          if (isStale(e)) return;
          if ((e as { status?: number }).status === 404) disabled = true;
          out.set(n, null);
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (scope.alive && out.size) setVmCpu(out);
  };
  // First tick as soon as the inventory is known.
  let first = true;
  effect(() => {
    if (inventory().vms.length && first) {
      first = false;
      void tick();
    }
  });
  scope.every(15_000, () => void tick());
}

/** Account email for the owner filter ("mine"). */
export function myEmail(): string | null {
  return me()?.email ?? null;
}
