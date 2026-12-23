/**
 * VM overview tab: live / stored metrics (CPU, memory, network, disk I/O)
 * with a range switch, the facts of the domain, its storage devices and
 * the SSH access through the serial proxy.
 */
import { h } from "../../core/dom.js";
import { effect } from "../../core/signal.js";
import { t, tn, fmt } from "../../core/i18n.js";
import { vmStateKind } from "../../core/inventory.js";
import { api, endpoints, isStale } from "../../core/api.js";
import { areaChart, segmented, section, facts, table, callout, copyField, linkButton, button, textField, form, toast, FieldError, type Series } from "../../ui/index.js";
import { logActivity } from "../../actions.js";
import { env, session } from "../../store.js";
import { lastValue, sshCommand, sshJumpCommand, validSshUser, type MetricKey, type Pt } from "./vm-model.js";
import type { VmCtx } from "./vm-ctx.js";

export function overviewTab(c: VmCtx): Node {
  return h("div", { class: "vm-tab" }, metricsSection(c), factsSection(c), storageSection(c), sshSection(c));
}

// ----------------------------------------------------------------- metrics

function metricsSection(c: VmCtx): HTMLElement {
  const m = c.metrics;
  const pick = (k: MetricKey): Pt[] => {
    m.version();
    return m.series()[k];
  };
  const vals = (k: MetricKey) => pick(k).map((p) => p.v);
  const times = (k: MetricKey) => () => pick(k).map((p) => p.t);
  const running = () => vmStateKind(c.vm()?.state) === "run";
  const live = () => m.range() === "live";

  // Headline values: the latest live sample, else the last stored point.
  const latestOr = (fromLive: (l: NonNullable<ReturnType<typeof m.latest>>) => number | null, k: MetricKey): number | null => {
    const l = m.latest();
    if (l && running()) return fromLive(l);
    return lastValue(pick(k));
  };
  const memMax = () => {
    const l = m.latest();
    if (l && l.memMaxMiB > 0) return l.memMaxMiB;
    return Math.round((c.vm()?.maxMemKiB ?? 0) / 1024);
  };

  const card = (title: string, value: () => string, sub: (() => string) | null, chart: HTMLElement) =>
    h(
      "div",
      { class: "vm-chart" },
      h("div", { class: "vm-chart__head" }, h("h3", { class: "vm-chart__title" }, title), h("span", { class: "vm-chart__val" }, value), sub ? h("span", { class: "vm-chart__sub" }, sub) : null),
      chart
    );

  const cpuChart = areaChart({ label: t("vm_chart_cpu"), series: (): Series[] => [{ name: t("unit_cpu"), tone: "amber", values: vals("cpu") }], times: times("cpu"), max: 100, format: (v) => fmt.pct(v) });
  const memChart = areaChart({ label: t("vm_chart_mem"), series: (): Series[] => [{ name: t("unit_ram"), tone: "frozen", values: vals("mem") }], times: times("mem"), max: Math.max(1, memMax()), format: (v) => fmt.mib(v) });
  const netChart = areaChart({
    label: t("vm_chart_net"),
    series: (): Series[] => [
      { name: t("vm_in"), tone: "amber", values: vals("rx") },
      { name: t("vm_out"), tone: "frozen", values: vals("tx") },
    ],
    times: times("rx"),
    format: (v) => fmt.rate(v),
  });
  const diskChart = areaChart({
    label: t("vm_chart_disk"),
    series: (): Series[] => [
      { name: t("vm_read"), tone: "amber", values: vals("rd") },
      { name: t("vm_write"), tone: "frozen", values: vals("wr") },
    ],
    times: times("rd"),
    format: (v) => fmt.bytes(v * 1024) + "/s",
  });

  const cpuNow = () => latestOr((l) => l.cpu, "cpu");
  const grid = h(
    "div",
    { class: "vm-charts" },
    card(t("vm_chart_cpu"), () => (cpuNow() === null ? "—" : fmt.pct(cpuNow()!, 1)), () => t("unit_vcpu", { n: m.latest()?.vcpus || c.vm()?.cpu || 0 }), cpuChart),
    card(
      t("vm_chart_mem"),
      () => {
        const v = latestOr((l) => l.memMiB, "mem");
        return v === null ? "—" : fmt.mib(v);
      },
      () => t("vm_of_total", { total: fmt.mib(memMax()) }),
      memChart
    ),
    card(
      t("vm_chart_net"),
      () => {
        const a = latestOr((l) => l.rx, "rx");
        const b = latestOr((l) => l.tx, "tx");
        return a === null && b === null ? "—" : fmt.rate((a ?? 0) + (b ?? 0));
      },
      null,
      netChart
    ),
    card(
      t("vm_chart_disk"),
      () => {
        const a = latestOr((l) => l.rd, "rd");
        const b = latestOr((l) => l.wr, "wr");
        return a === null && b === null ? "—" : fmt.bytes(((a ?? 0) + (b ?? 0)) * 1024) + "/s";
      },
      null,
      diskChart
    )
  );

  const hint = h("p", { class: "vm-hint", "aria-live": "polite" }, () => {
    const st = m.history();
    const info = m.histInfo();
    const parts: string[] = [];
    if (live()) parts.push(running() ? t("vm_hint_live") : t("vm_hint_stopped"));
    if (st === "loading") parts.push(t("loading"));
    else if (st === "off") parts.push(t("vm_hist_off"));
    else if (st === "error") parts.push(t("vm_hist_error"));
    else if (st === "empty") parts.push(t("vm_hist_empty"));
    else if (info.from) parts.push(tn(info.n, "vm_hist_points_one", "vm_hist_points_many", { since: fmt.dateTime(info.from) }));
    return parts.join(" ");
  });

  const range = segmented({
    label: t("vm_range"),
    value: m.range,
    size: "sm",
    options: [
      { value: "live", label: t("vm_range_live") },
      { value: "1h", label: t("vm_range_1h") },
      { value: "24h", label: t("vm_range_24h") },
      { value: "7d", label: t("vm_range_7d") },
    ],
  });
  return section({ title: t("vm_metrics"), actions: [range] }, hint, grid);
}

// ------------------------------------------------------------------- facts

function factsSection(c: VmCtx): HTMLElement {
  const box = h("div");
  effect(() => {
    const v = c.vm();
    if (!v) return void box.replaceChildren();
    const g = v.graphics;
    const rows: Array<[string, Node | string]> = [
      [t("vm_f_os"), v.os?.label || t("vm_unknown")],
      [t("vm_f_cpu"), t("unit_vcpu", { n: v.cpu })],
      [t("vm_f_mem"), fmt.bytes(v.maxMemKiB * 1024)],
      [t("vm_f_autostart"), v.autostart ? t("vm_yes") : t("vm_no")],
      [t("vm_f_graphics"), g ? h("span", null, g.type.toUpperCase() + " ", h("span", { class: "mono" }, (g.listen || "—") + (g.port > 0 ? ":" + g.port : ""))) : t("vm_none")],
      [t("vm_f_uuid"), h("span", { class: "mono" }, v.uuid)],
      [t("vm_f_node"), c.hv || "—"],
    ];
    if (c.admin || !c.operate) rows.push([t("vm_f_owner"), v.owner || t("unit_unassigned")]);
    if (typeof v.quota === "number") rows.push([t("vm_f_quota"), tn(v.quota, "vm_quota_one", "vm_quota_many")]);
    if (v.expiresAt) rows.push([t("vm_f_expires"), fmt.date(v.expiresAt)]);
    box.replaceChildren(facts(rows));
  });
  return section({ title: t("vm_facts") }, box);
}

function storageSection(c: VmCtx): HTMLElement {
  return section(
    { title: t("vm_storage") },
    table({
      label: t("vm_storage"),
      rows: () => c.vm()?.disks ?? [],
      key: (d) => d.target,
      columns: [
        { id: "target", label: t("vm_col_target"), cell: (d) => d.target, mono: true, sort: (d) => d.target },
        { id: "device", label: t("vm_col_device"), cell: (d) => (d.device === "cdrom" ? t("vm_dev_cdrom") : d.device === "disk" ? t("vm_dev_disk") : d.device) },
        { id: "source", label: t("vm_col_source"), cell: (d) => d.source || "—", mono: true, wide: true },
      ],
      empty: () => h("p", { class: "vm-hint" }, t("vm_no_disk")),
    })
  );
}

// --------------------------------------------------------------------- SSH

function sshSection(c: VmCtx): HTMLElement | null {
  const ep = env().serialSsh;
  if (!ep) return null;
  const warn = h("div");
  // The proxy authenticates with the account's SSH keys: warn when there is none.
  if (session.peek()) {
    endpoints
      .sshKeys()
      .then((j) => {
        if (!c.scope.alive || (j.keys || []).length) return;
        warn.replaceChildren(callout({ tone: "warn", title: t("vm_ssh_nokey"), body: t("vm_ssh_nokey_d"), action: linkButton({ label: t("vm_ssh_keys_go"), href: "#/settings", size: "sm" }) }));
      })
      .catch((e) => void (isStale(e) || 0));
  }
  // Guest account of the SSH command: filled from cloud-init at creation,
  // set once here for an ISO install (kept on the VM, for every viewer).
  const user = textField({ label: t("vm_ssh_user"), value: c.vm()?.sshUser ?? "", placeholder: "root", mono: true, maxlength: 32, autocomplete: "off", hint: t("vm_ssh_user_hint") });
  effect(() => {
    const u = c.vm()?.sshUser ?? "";
    if (document.activeElement !== user.input) user.set(u);
  });
  const userForm = c.operate
    ? form({
        label: t("vm_ssh_user"),
        fields: [user],
        submit: async () => {
          const u = user.value().trim();
          if (u && !validSshUser(u)) throw new FieldError(user, t("vm_ssh_user_bad"));
          try {
            await api(c.path("/ssh-user"), { method: "PUT", body: { sshUser: u } });
          } catch (e) {
            throw new FieldError(user, (e as Error).message);
          }
          toast.ok(t("vm_ssh_user_saved", { name: c.name }));
          logActivity(t("vm_ssh_user_saved", { name: c.name }));
          c.refresh();
        },
        actions: (busy) => [button({ label: t("vm_ssh_user_save"), type: "submit", busy, size: "sm" })],
      }).el
    : null;
  return section(
    { title: t("vm_ssh"), description: t("vm_ssh_d") },
    h(
      "div",
      { class: "vm-narrow" },
      copyField({ label: t("vm_ssh_jump_cmd"), value: () => sshJumpCommand(ep, c.vm()?.uuid ?? c.name, c.vm()?.sshUser || "root") }),
      userForm,
      copyField({ label: t("vm_ssh_cmd"), value: () => sshCommand(ep, c.vm()?.uuid ?? c.name) })
    ),
    warn
  );
}
