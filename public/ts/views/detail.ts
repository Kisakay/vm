/**
 * #/vm/:name - one virtual machine: a faceplate (LED, state, OS, owner,
 * live CPU/RAM/network/disk, power actions, running jobs) and tabs:
 * overview (live + history charts, facts, storage, SSH access), console
 * (noVNC/SPICE, view-only link, serial terminal), snapshots, backups,
 * schedule, disks, settings (resources, identity, owner/quota, migration,
 * XML, reinstall, delete).
 *
 * Roles (the server enforces them, this only hides): readers look; the
 * owner account (role "user") powers on/off, opens consoles, backs up,
 * restores and reinstalls its machine; admins do everything (force stop,
 * snapshots, schedule, disks, settings, migration, delete).
 */
import { h } from "../core/dom.js";
import { computed, effect, signal, untrack, type ReadSignal } from "../core/signal.js";
import { t, fmt, type Key } from "../core/i18n.js";
import { navigate, hrefOf, type ViewCtx } from "../core/router.js";
import { vmMachine, vmActions, vmStateKind, type VmAction } from "../core/inventory.js";
import type { VM } from "../core/types.js";
import { button, linkButton, menuButton, tabs, led, bargraph, emptyState, skeleton, callout, avatar, toast, iconButton, type MenuEntry, type TabDef } from "../ui/index.js";
import { setTitle } from "../shell/page.js";
import { inventory, inventoryReady, refreshInventory, isAdmin, canOperate, env, node, role } from "../store.js";
import { openConsole, logActivity } from "../actions.js";
import { stateText } from "./parts/rack.js";
import { createMetrics, jobTracker, statsLink } from "./parts/vm-live.js";
import { elapsed } from "./parts/vm-model.js";
import { vmPath, reportFailure, refreshSoon, power, reinstallVm, deleteVm, JOB_RUNNING, JOB_OK, JOB_FAILED, type VmCtx } from "./parts/vm-ctx.js";
import { overviewTab } from "./parts/vm-overview.js";
import { consoleTab } from "./parts/vm-console.js";
import { snapshotsTab, backupsTab, scheduleTab } from "./parts/vm-protect.js";
import { disksTab, settingsTab } from "./parts/vm-manage.js";

type Tab = "overview" | "console" | "snapshots" | "backups" | "schedule" | "disks" | "settings";

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const name = ctx.params.name;
  const hv = node.peek();
  setTitle(name);
  const vm = computed<VM | null>(() => inventory().vms.find((v) => v.name === name) ?? null);
  const slot = h("div", { class: "vm" }, skeleton("panel", 1), skeleton("lines", 4));
  root.append(slot);
  void refreshInventory(ctx.scope.signal).catch(() => {});

  // A VM page belongs to its node: switching node goes back to the rack.
  effect(() => {
    if (node() !== hv) navigate("#/machines");
  });

  let built = false;
  effect(() => {
    if (built || !inventoryReady()) return;
    if (!vm()) {
      slot.replaceChildren(
        emptyState({ icon: "search", title: t("vm_missing", { name }), body: t("vm_missing_d"), action: linkButton({ label: t("placeholder_back"), href: "#/machines", icon: "server" }) })
      );
      return;
    }
    built = true;
    untrack(() => slot.replaceWith(ctx.scope.run(() => build(ctx, name, hv, vm))));
  });
}

function build(ctx: ViewCtx, name: string, hv: string, vm: ReadSignal<VM | null>): HTMLElement {
  const scope = ctx.scope;
  const busy = signal(false);
  const changed = signal(0);
  const metrics = createMetrics(scope, name);
  const jobs = jobTracker(scope, hv, name, (j, job) => {
    changed.set(changed.peek() + 1);
    refreshSoon();
    if (job) {
      if (job.ok) {
        const res = (job.result ?? {}) as { warnings?: unknown; file?: unknown };
        const detail = Array.isArray(res.warnings) && res.warnings.length ? res.warnings.join(" · ") : typeof res.file === "string" ? res.file : undefined;
        toast.ok(t(JOB_OK[j.kind], { name }), detail);
        logActivity(t(JOB_OK[j.kind], { name }));
      } else {
        toast.error(t(JOB_FAILED[j.kind], { name }), job.error || undefined);
        logActivity(t(JOB_FAILED[j.kind], { name }) + " - " + job.error, false);
      }
    }
    if (!jobs.list.peek().length) busy.set(false);
  });

  const c: VmCtx = {
    name,
    hv,
    scope,
    vm,
    admin: isAdmin.peek(),
    operate: canOperate.peek(),
    metrics,
    jobs,
    busy,
    changed,
    path: (sub = "") => vmPath(name, sub),
    fail: (title, e) => reportFailure(name, busy, title, e),
    refresh: refreshSoon,
  };

  // Live stats only while the guest runs (a stopped domain has no counters).
  const running = computed(() => vmStateKind(vm()?.state) === "run");
  effect(() => {
    if (!running()) {
      untrack(() => metrics.reset());
      return;
    }
    const s = scope.child();
    untrack(() => statsLink(s, name, (x) => metrics.ingest(x), { socket: c.operate }));
    return () => s.dispose();
  });

  // ------------------------------------------------------------------ tabs
  const defs: Array<TabDef<Tab> & { show: boolean }> = [
    { id: "overview", label: t("vm_tab_overview"), render: () => overviewTab(c), show: true },
    { id: "console", label: t("vm_tab_console"), render: (s) => consoleTab(c, s), show: c.operate },
    { id: "snapshots", label: t("vm_tab_snapshots"), render: (s) => snapshotsTab(c, s), show: c.admin },
    { id: "backups", label: t("vm_tab_backups"), render: (s) => backupsTab(c, s), show: true },
    { id: "schedule", label: t("vm_tab_schedule"), render: (s) => scheduleTab(c, s), show: c.admin },
    { id: "disks", label: t("vm_tab_disks"), render: (s) => disksTab(c, s), show: c.admin },
    { id: "settings", label: t("vm_tab_settings"), render: (s) => settingsTab(c, s), show: true },
  ];
  const shown = defs.filter((d) => d.show);
  const want = ctx.query.get("tab");
  const tab = signal<Tab>(shown.some((d) => d.id === want) ? (want as Tab) : "overview");
  // Mirror the tab in the URL (reload / share keeps it) without a navigation.
  effect(() => {
    const v = tab();
    const href = hrefOf("/vm/:name", { name }) + (v === "overview" ? "" : "?tab=" + v);
    if (location.hash !== href) history.replaceState(history.state, "", href);
  });

  const tabsEl = tabs({ label: t("vm_tabs", { name }), value: tab, tabs: shown });
  // Phones: the tab list scrolls sideways; bring the selected tab into view.
  effect(() => {
    tab();
    requestAnimationFrame(() => {
      const list = tabsEl.querySelector<HTMLElement>(".tabs__list");
      const sel = list?.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!list || !sel) return;
      const d = sel.getBoundingClientRect().left - list.getBoundingClientRect().left;
      if (d < 0 || d + sel.offsetWidth > list.clientWidth) list.scrollLeft += d - 16;
    });
  });
  return h("div", { class: "vm" }, faceplate(c), tabsEl);
}

// ------------------------------------------------------------- faceplate

const ICON: Record<VmAction, "play" | "square" | "rotate-ccw" | "pause" | "ban"> = { start: "play", resume: "play", shutdown: "square", reboot: "rotate-ccw", suspend: "pause", destroy: "ban" };
const LABEL: Record<VmAction, Key> = { start: "act_start", resume: "act_resume", shutdown: "act_shutdown", reboot: "act_reboot", suspend: "act_suspend", destroy: "act_destroy" };

/**
 * One primary button (start / resume, or the console once running), the
 * everyday actions, the rest in a menu (pause, force stop, reinstall, delete).
 */
function actionBar(c: VmCtx): HTMLElement {
  const bar = h("div", { class: "vm-head__actions" });
  effect(() => {
    const v = c.vm();
    if (!v || !c.operate) return void bar.replaceChildren();
    const acts = vmActions(v.state).filter((a) => a !== "destroy" || c.admin);
    const out: Node[] = [];
    const more: MenuEntry[] = [];
    if (acts.includes("start")) out.push(button({ label: t("act_start"), icon: "play", variant: "primary", onClick: () => void power(c, "start") }));
    if (acts.includes("resume")) out.push(button({ label: t("act_resume"), icon: "play", variant: "primary", onClick: () => void power(c, "resume") }));
    if (vmStateKind(v.state) === "run" && env().console && v.graphics) out.push(button({ label: t("act_console"), icon: "monitor", variant: "primary", onClick: () => void openConsole(c.name) }));
    for (const a of acts) {
      if (a === "start" || a === "resume") continue;
      if (a === "shutdown" || a === "reboot") out.push(button({ label: t(LABEL[a]), icon: ICON[a], onClick: () => void power(c, a) }));
      else more.push({ label: t(LABEL[a]), icon: ICON[a], danger: a === "destroy", onSelect: () => void power(c, a) });
    }
    if (more.length) more.push("separator");
    more.push({ label: t("vm_act_reinstall"), icon: "refresh-cw", danger: true, onSelect: () => void reinstallVm(c) });
    if (c.admin) more.push({ label: t("act_delete_named", { name: c.name }), icon: "trash-2", danger: true, onSelect: () => void deleteVm(c) });
    out.push(menuButton({ label: t("unit_more", { name: c.name }), icon: "ellipsis", variant: "quiet", items: () => more }));
    bar.replaceChildren(...out);
  });
  return bar;
}

/** Running jobs (with elapsed time) and the "a job is running" refusal. */
function jobsLine(c: VmCtx): HTMLElement {
  const box = h("div", { class: "vm-head__jobs", role: "status" });
  effect(() => {
    const list = c.jobs.list();
    const showBusy = c.busy() && !list.length;
    box.hidden = !list.length && !showBusy;
    box.replaceChildren(
      ...list.map((j) =>
        h(
          "p",
          { class: "vm-job" },
          led("busy"),
          h("span", { class: "vm-job__what" }, t(JOB_RUNNING[j.kind])),
          j.target ? h("span", { class: "vm-job__target" }, j.target) : null,
          h("span", { class: "vm-job__time", "aria-hidden": "true" }, () => elapsed(c.jobs.now() - j.started))
        )
      ),
      showBusy
        ? h(
            "div",
            { class: "vm-job vm-job--busy" },
            led("busy"),
            h("span", { class: "vm-job__what" }, t("vm_busy_line")),
            iconButton({ icon: "x", label: t("vm_busy_dismiss"), size: "sm", onClick: () => c.busy.set(false) })
          )
        : ""
    );
  });
  return box;
}

function meters(c: VmCtx): HTMLElement {
  const run = () => vmStateKind(c.vm()?.state) === "run";
  const cpu = () => (run() ? (c.metrics.latest()?.cpu ?? null) : null);
  const memPct = () => {
    const l = c.metrics.latest();
    if (run() && l && l.memMaxMiB > 0) return (l.memMiB / l.memMaxMiB) * 100;
    const v = c.vm();
    return v ? vmMachine(v).memPct : null;
  };
  const memText = () => {
    const l = c.metrics.latest();
    const v = c.vm();
    if (run() && l && l.memMaxMiB > 0) return fmt.bytesPair(l.memMiB * 1048576, l.memMaxMiB * 1048576);
    return v ? fmt.bytes(v.maxMemKiB * 1024) : "—";
  };
  const live = (fn: (l: NonNullable<ReturnType<typeof c.metrics.latest>>) => string) => () => {
    const l = c.metrics.latest();
    return run() && l ? fn(l) : "—";
  };
  const io = (label: string, aLabel: string, a: () => string, bLabel: string, b: () => string) =>
    h(
      "div",
      { class: "vm-io" },
      h("span", { class: "vm-io__label" }, label),
      h("span", { class: "vm-io__row" }, h("span", { class: "vm-io__k" }, aLabel), h("b", null, a)),
      h("span", { class: "vm-io__row" }, h("span", { class: "vm-io__k" }, bLabel), h("b", null, b))
    );
  return h(
    "div",
    { class: "vm-head__meters" },
    h("div", { class: "vm-meter" }, bargraph({ label: t("unit_cpu"), value: cpu, readout: () => (cpu() === null ? t("unit_vcpu", { n: c.vm()?.cpu ?? 0 }) : fmt.pct(cpu()!)) })),
    h("div", { class: "vm-meter" }, bargraph({ label: t("unit_ram"), value: memPct, readout: memText })),
    io(t("vm_net"), t("vm_in"), live((l) => fmt.rate(l.rx)), t("vm_out"), live((l) => fmt.rate(l.tx))),
    io(t("vm_disk_io"), t("vm_read"), live((l) => fmt.bytes(l.rd * 1024) + "/s"), t("vm_write"), live((l) => fmt.bytes(l.wr * 1024) + "/s"))
  );
}

function expiryTag(v: VM): HTMLElement | null {
  if (!v.expiresAt) return null;
  const d = new Date(v.expiresAt);
  if (Number.isNaN(d.getTime())) return null;
  const past = d.getTime() < Date.now();
  return h("span", { class: ["tag", past ? "tag--fault" : "tag--warn"] }, past ? t("unit_expired") : t("unit_expires", { date: fmt.date(v.expiresAt) }));
}

function faceplate(c: VmCtx): HTMLElement {
  const m = computed(() => {
    const v = c.vm();
    return v ? vmMachine(v) : null;
  });
  const sub = h("p", { class: "vm-head__sub" });
  effect(() => {
    const v = c.vm();
    const mm = m();
    if (!v || !mm) return void sub.replaceChildren(h("span", { class: "vm-head__state vm-head__state--fault" }, t("vm_gone")));
    const bits: Node[] = [h("span", { class: "vm-head__state vm-head__state--" + mm.led }, stateText(mm))];
    if (v.os?.label) bits.push(h("span", { class: "vm-head__os" }, v.os.label));
    if (v.graphics?.type) bits.push(h("span", { class: "tag" }, v.graphics.type.toUpperCase()));
    if (v.autostart) bits.push(h("span", { class: "tag" }, t("vm_autostart_tag")));
    if (v.publicIp) bits.push(h("span", { class: "tag pip-tag", title: t("pip_vm_tag_title", { internal: v.publicIp.internal ?? "—" }) }, h("span", { class: "sr-only" }, t("pip_vm_address") + " "), v.publicIp.address));
    const ex = expiryTag(v);
    if (ex) bits.push(ex);
    if (role() !== "user" && v.owner !== undefined)
      bits.push(
        v.owner
          ? h("span", { class: "vm-head__owner", title: t("vm_owner_is", { email: v.owner }) }, avatar({ email: v.owner }, 20), h("span", null, v.owner))
          : h("span", { class: "vm-head__owner vm-head__owner--none" }, t("unit_unassigned"))
      );
    sub.replaceChildren(...bits);
  });
  const desc = h("p", { class: "vm-head__desc", hidden: () => !c.vm()?.description }, () => c.vm()?.description ?? "");
  const gone = h("div", { class: "vm-head__gone", hidden: () => !!c.vm() }, callout({ tone: "warn", title: t("vm_gone"), body: t("vm_gone_d"), action: linkButton({ label: t("placeholder_back"), href: "#/machines", size: "sm" }) }));
  return h(
    "section",
    { class: "vm-head", "aria-label": t("vm_faceplate", { name: c.name }) },
    h(
      "div",
      { class: "vm-head__ear" },
      led(
        () => m()?.led ?? "fault",
        () => (m() ? stateText(m()!) : t("vm_gone"))
      ),
      h("span", { class: "vm-head__kind", "aria-hidden": "true" }, "KVM")
    ),
    h("div", { class: "vm-head__body" }, h("div", { class: "vm-head__top" }, h("div", { class: "vm-head__id" }, sub, desc), actionBar(c)), meters(c), jobsLine(c), gone)
  );
}
