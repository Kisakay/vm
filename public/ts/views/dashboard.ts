/**
 * #/dashboard - what runs, what is hot, what is broken.
 *
 * 1. Node front panel (admin, reader): host CPU / memory / pool on large
 *    bargraphs, network throughput with sparklines, pool alert, uptime.
 * 2. Rack summary: state counts + the busiest units (compact rack).
 * 3. Recent activity: the server audit log (admin) or this browser's log.
 * 4. All nodes (admin, several nodes): VM allocations against capacity.
 */
import { h, icon } from "../core/dom.js";
import { computed, effect, signal, untrack } from "../core/signal.js";
import { t, tn, fmt } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import { endpoints, isStale, errorText } from "../core/api.js";
import { resource } from "../core/resource.js";
import { ledCounts, sortMachines, hostCores, hostMem, inventoryOf, type Led } from "../core/inventory.js";
import { pctOf } from "../core/format.js";
import type { HostStats } from "../core/types.js";
import { bargraph, sparkline, led, section, emptyState, skeleton, callout, linkButton, iconButton, facts } from "../ui/index.js";
import { host, hostSeries, applyHost, machines, cpuOf, inventoryReady, role, isAdmin, node, nodes, env } from "../store.js";
import { localActivity } from "../actions.js";
import { rack, sampleVmCpu, STATE_LABEL } from "./parts/rack.js";

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const { scope } = ctx;
  const showHost = role() !== "user";
  const blocks: Node[] = [];

  // --------------------------------------------------------------- host
  if (showHost) {
    const hostErr = signal<string | null>(null);
    const pull = async () => {
      try {
        applyHost(await endpoints.hostStats({ signal: scope.signal }));
        hostErr.set(null);
      } catch (e) {
        if (!isStale(e)) hostErr.set(errorText(e));
      }
    };
    if (!host.peek()) void pull();
    // Admins get host frames on the live channel; readers poll.
    if (!isAdmin()) scope.every(5000, () => !document.hidden && void pull());
    blocks.push(frontPanel(hostErr));
  }

  // --------------------------------------------------------------- rack
  const counts = computed(() => ledCounts(machines()));
  const hottest = computed(() => sortMachines(machines().filter((m) => m.kind !== "pending" && m.led !== "idle"), "cpu", cpuOf).slice(0, 6));
  const pending = computed(() => machines().filter((m) => m.kind === "pending"));
  const order: Led[] = ["run", "busy", "frozen", "fault", "idle"];
  const countsEl = h("div", { class: "dash-counts" });
  effect(() => {
    const c = counts();
    countsEl.replaceChildren(
      ...order.map((k) =>
        h("a", { class: ["dash-count", c[k] === 0 && "is-zero"], href: "#/machines" }, h("span", { class: "dash-count__n" }, String(c[k])), h("span", { class: "dash-count__label" }, led(k), t(STATE_LABEL[k])))
      )
    );
  });
  const pendingNote = h("div");
  effect(() => {
    const n = pending().length;
    pendingNote.replaceChildren(n ? callout({ tone: "info", title: tn(n, "dash_pending_one", "dash_pending_many"), body: t("dash_pending_d"), action: linkButton({ label: t("dash_pending_go"), href: "#/machines", size: "sm" }) }) : "");
  });
  const mini = rack({
    label: t("dash_busiest"),
    machines: hottest,
    compact: true,
    empty: () => emptyState({ icon: "server", title: () => (machines().length ? t("dash_all_idle") : isAdmin() ? t("rack_empty") : t("rack_empty_user")), body: () => (machines().length ? t("dash_all_idle_d") : isAdmin() ? t("rack_empty_d") : t("rack_empty_user_d")) }),
  });
  const rackBody = h("div", null, skeleton("rack", 3));
  effect(() => {
    if (inventoryReady()) rackBody.replaceChildren(countsEl, pendingNote, h("h3", { class: "sec__sub", hidden: () => hottest().length === 0 }, t("dash_busiest")), mini);
  });
  sampleVmCpu(scope);
  blocks.push(section({ title: t("dash_rack"), actions: [linkButton({ label: t("dash_open_rack"), href: "#/machines", size: "sm", variant: "ghost", icon: "arrow-right" })], class: "dash-rack" }, rackBody));

  // ----------------------------------------------------------- activity
  blocks.push(activity(ctx));

  // ------------------------------------------------------------ nodes
  const grid = h("div", { class: "dash-grid" }, ...blocks);
  root.append(grid);
  if (isAdmin()) {
    let added = false;
    effect(() => {
      if (added || nodes().length < 2) return;
      added = true;
      untrack(() => grid.appendChild(scope.run(() => allNodes(ctx))));
    });
  }
}

function frontPanel(hostErr: () => string | null): HTMLElement {
  const h0 = () => host();
  const mem = computed(() => hostMem(h0()?.mem));
  const cores = computed(() => hostCores(h0()?.info));
  const poolPct = computed(() => {
    const p = h0()?.pool;
    return p ? pctOf(p.allocation, p.capacity) : null;
  });
  const rx = computed(() => hostSeries().map((s) => s.rx));
  const tx = computed(() => hostSeries().map((s) => s.tx));
  const ifaces = computed(() => [...(h0()?.net?.ifaces ?? [])].sort((a, b) => b.rxRate + b.txRate - (a.rxRate + a.txRate)).slice(0, 12));

  const alert = h("div");
  effect(() => {
    const a = h0()?.poolAlert;
    const err = hostErr();
    alert.replaceChildren(
      err && !h0() ? callout({ tone: "fault", title: t("host_unreachable"), body: err }) : "",
      a ? callout({ tone: "fault", title: t("host_pool_alert", { pct: fmt.pct(a) }), body: t("host_pool_alert_d") }) : ""
    );
  });

  const meters = h(
    "div",
    { class: "fp__meters" },
    meter(
      t("host_cpu"),
      () => (h0() ? h0()!.cpuPct : null),
      () => (h0() ? fmt.pct(h0()!.cpuPct, 1) : "—"),
      () => (cores() ? tn(cores()!, "host_cores_one", "host_cores_many") : "")
    ),
    meter(
      t("host_mem"),
      () => pctOf(mem().used, mem().total),
      () => (mem().total ? fmt.bytesPair(mem().used * 1024, mem().total * 1024) : "—"),
      () => (mem().cache > 0 ? t("host_cache", { size: fmt.bytes(mem().cache * 1024) }) : "")
    ),
    meter(
      t("host_pool"),
      () => poolPct(),
      () => {
        const p = h0()?.pool;
        return p ? fmt.bytesPair(p.allocation, p.capacity) : "—";
      },
      () => {
        const p = h0()?.pool;
        return p ? t("host_free", { size: fmt.bytes(p.available) }) : t("host_pool_none");
      }
    )
  );

  const net = h(
    "div",
    { class: "fp__net" },
    h(
      "div",
      { class: "fp__netrow" },
      h("span", { class: "fp__netlabel" }, t("host_net_in")),
      sparkline(rx, { width: 160, height: 32, floor: 50, tone: "amber" }),
      h("span", { class: "fp__netval" }, () => (h0() ? fmt.rate((h0()!.net?.rxRate ?? 0) * 8 / 1000) : "—"))
    ),
    h(
      "div",
      { class: "fp__netrow" },
      h("span", { class: "fp__netlabel" }, t("host_net_out")),
      sparkline(tx, { width: 160, height: 32, floor: 50, tone: "frozen" }),
      h("span", { class: "fp__netval" }, () => (h0() ? fmt.rate((h0()!.net?.txRate ?? 0) * 8 / 1000) : "—"))
    )
  );

  const ifList = h("ul", { class: "fp__ifaces" });
  effect(() =>
    ifList.replaceChildren(
      ...ifaces().map((f) => h("li", null, h("code", null, f.name), h("span", null, t("host_iface_rate", { rx: fmt.rate((f.rxRate * 8) / 1000), tx: fmt.rate((f.txRate * 8) / 1000) }))))
    )
  );
  const details = h("details", { class: "fp__details" }, h("summary", null, () => t("host_ifaces", { n: ifaces().length })), ifList);

  const nodeName = computed(() => node() || env().host || "—");
  const nodeHost = computed(() => (isAdmin() ? nodes().find((n) => n.name === node())?.host ?? null : null));

  const head = h(
    "header",
    { class: "fp__head" },
    h("div", { class: "fp__ear", "aria-hidden": "true" }, led(() => (hostErr() && !h0() ? "fault" : h0() ? "run" : "busy"))),
    h("div", { class: "fp__id" }, h("h2", { class: "fp__name" }, () => nodeName()), h("p", { class: "fp__sub" }, () => (env().mode === "remote" ? t("host_remote") : t("host_local")), () => (nodeHost() ? " " : ""), (() => {
      const c = h("code", { class: "fp__host" });
      effect(() => {
        c.textContent = nodeHost() ?? "";
      });
      return c;
    })())),
    facts([
      [t("host_uptime"), () => (h0()?.uptime ? fmt.duration(h0()!.uptime.sec) : "—")],
      [t("host_kernel"), (() => {
        const c = h("code");
        effect(() => {
          c.textContent = h0()?.uptime?.kernel || "—";
        });
        return c;
      })()],
      [t("host_console"), () => (env().console ? t("host_console_on") : t("host_console_off"))],
    ])
  );

  return h("section", { class: "fp", "aria-labelledby": "fp-title" }, h("h2", { class: "sr-only", id: "fp-title" }, t("host_title")), head, alert, meters, net, details);
}

function meter(label: string, value: () => number | null, readout: () => string, caption: () => string): HTMLElement {
  return h(
    "div",
    { class: "fp__meter" },
    h("div", { class: "fp__mhead" }, h("span", { class: "fp__mlabel" }, label), h("span", { class: "fp__mread" }, readout)),
    bargraph({ label, value, valueText: readout, count: 40, size: "lg", hideLabel: true }),
    h("p", { class: "fp__mcap" }, caption)
  );
}

function activity(ctx: ViewCtx): HTMLElement {
  const list = h("ol", { class: "acts" });
  if (isAdmin()) {
    const audit = resource(ctx.scope, (signal) => endpoints.audit(8, signal));
    ctx.scope.every(30_000, () => !document.hidden && void audit.reload({ quiet: true }));
    effect(() => {
      if (audit.loading() && !audit.data()) {
        list.replaceChildren(skeleton("lines", 4));
        return;
      }
      if (audit.error() && !audit.data()) {
        list.replaceChildren(callout({ tone: "warn", title: t("acts_failed"), body: audit.error()! }));
        return;
      }
      const entries = audit.data()?.entries ?? [];
      list.replaceChildren(
        ...(entries.length
          ? entries.map((e) =>
              h(
                "li",
                { class: ["act", /fail|denied|invalid/i.test(e.detail || "") && "act--ko"] },
                h("span", { class: "act__what" }, h("b", null, e.action || "—"), " ", e.target ? h("code", null, e.target) : null),
                e.detail ? h("span", { class: "act__detail" }, e.detail) : null,
                h("time", { class: "act__time", datetime: e.t }, e.t ? fmt.ago(new Date(e.t).getTime()) : "")
              )
            )
          : [emptyState({ icon: "activity", title: t("acts_none"), body: t("acts_none_d") })])
      );
    });
  } else {
    const acts = localActivity().slice(0, 8);
    list.replaceChildren(
      ...(acts.length
        ? acts.map((a) => h("li", { class: ["act", !a.ok && "act--ko"] }, h("span", { class: "act__what" }, icon(a.ok ? "check" : "x", { size: 14 }), a.text), h("time", { class: "act__time" }, fmt.ago(a.t))))
        : [emptyState({ icon: "activity", title: t("acts_none"), body: t("acts_local_d") })])
    );
  }
  return section({ title: t("acts_title"), class: "dash-acts", actions: isAdmin() ? [linkButton({ label: t("acts_all"), href: "#/audit", size: "sm", variant: "ghost", icon: "arrow-right" })] : undefined }, list);
}

interface NodeRow {
  name: string;
  error: string;
  vcpu: number;
  cores: number | null;
  memAlloc: number;
  memTotal: number;
  poolUsed: number;
  poolCap: number;
  cts: number;
}

/** Admin, several nodes: committed VM resources against each node's capacity. */
function allNodes(ctx: ViewCtx): HTMLElement {
  const rows = resource<NodeRow[]>(ctx.scope, (signal) =>
    Promise.all(
      nodes().map(async (n): Promise<NodeRow> => {
        try {
          const [inv, hs] = await Promise.all([endpoints.inventory({ hv: n.name, signal }), endpoints.hostStats({ hv: n.name, signal }) as Promise<HostStats>]);
          const i = inventoryOf(inv);
          return {
            name: n.name,
            error: "",
            vcpu: i.vms.reduce((s, v) => s + (v.cpu || 0), 0),
            cores: hostCores(hs.info),
            memAlloc: i.vms.reduce((s, v) => s + (v.maxMemKiB || 0), 0),
            memTotal: hs.mem?.total || 0,
            poolUsed: hs.pool?.allocation || 0,
            poolCap: hs.pool?.capacity || 0,
            cts: i.cts.length,
          };
        } catch (e) {
          if (isStale(e)) throw e;
          return { name: n.name, error: errorText(e), vcpu: 0, cores: null, memAlloc: 0, memTotal: 0, poolUsed: 0, poolCap: 0, cts: 0 };
        }
      })
    )
  );
  const body = h("div", { class: "nodes-sum" });
  effect(() => {
    const data = rows.data();
    if (!data) {
      body.replaceChildren(rows.error() ? callout({ tone: "warn", title: t("nodes_failed"), body: rows.error()! }) : skeleton("lines", 3));
      return;
    }
    body.replaceChildren(
      ...data.map((r) =>
        h(
          "div",
          { class: "nodes-sum__row" },
          h("span", { class: "nodes-sum__name" }, led(r.error ? "fault" : "run"), h("b", null, r.name)),
          r.error
            ? h("span", { class: "nodes-sum__err" }, t("nodes_unreachable", { error: r.error }))
            : h(
                "span",
                { class: "nodes-sum__bars" },
                bargraph({ label: t("nodes_vcpu"), value: () => (r.cores ? pctOf(r.vcpu, r.cores) : null), readout: () => r.vcpu + " / " + (r.cores ?? "?"), size: "sm" }),
                bargraph({ label: t("nodes_ram"), value: () => pctOf(r.memAlloc, r.memTotal), readout: () => fmt.bytesPair(r.memAlloc * 1024, r.memTotal * 1024), size: "sm" }),
                bargraph({ label: t("nodes_pool"), value: () => pctOf(r.poolUsed, r.poolCap), readout: () => (r.poolCap ? fmt.bytesPair(r.poolUsed, r.poolCap) : "—"), size: "sm" })
              )
        )
      )
    );
  });
  return section(
    {
      title: t("nodes_title"),
      description: t("nodes_d"),
      class: "dash-nodes",
      actions: [iconButton({ icon: "refresh-cw", label: t("refresh"), size: "sm", onClick: () => void rows.reload() })],
    },
    body
  );
}
