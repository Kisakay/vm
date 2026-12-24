/**
 * #/nodes - the hypervisors KisaVM drives (admin only).
 *
 * One rack unit per node: LED (active / inactive), name, address, pool,
 * capabilities (Incus). Actions: check (probe: SSH + virsh + host key
 * fingerprint, then trust), details (live front panel of that node: CPU,
 * memory, pool, interfaces), edit, activate / deactivate, delete.
 *
 * Adding a node is two steps: the definition (name, libvirt URI, SSH
 * target, pool) creates it inactive, then the probe shows the host key
 * fingerprint to compare with the one read on the node before trusting it
 * (pinned in known_hosts, node activated).
 */
import { h, icon, reconcile } from "../core/dom.js";
import { Scope } from "../core/scope.js";
import { computed, effect, signal, untrack, type Signal } from "../core/signal.js";
import { t, tn, fmt } from "../core/i18n.js";
import { navigate, type ViewCtx } from "../core/router.js";
import { api, endpoints, errorText, isStale } from "../core/api.js";
import { resource } from "../core/resource.js";
import { hostCores, hostMem } from "../core/inventory.js";
import { pctOf } from "../core/format.js";
import type { HostStats, Hypervisor } from "../core/types.js";
import { section, emptyState, skeleton, callout, copyField, codeBlock, button, iconButton, menuButton, textField, form, openDialog, confirmDialog, toast, led, bargraph, facts, areaChart, type Field } from "../ui/index.js";
import { setActions } from "../shell/page.js";
import { setNodes, switchNode, node as currentNode } from "../store.js";
import { logActivity } from "../actions.js";
import { validNodeName, validPoolName, validSshTarget, uriProblem, sshFromUri, formatFingerprint, sameFingerprint } from "./parts/infra.js";

interface Probe {
  fingerprint: string | null;
  virshOk: boolean;
  sshOk: boolean;
  trusted: boolean;
  error: string;
}

const isActive = (n: Hypervisor) => n.active !== 0;

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const { scope } = ctx;
  const nodesRes = resource(scope, (signal) => endpoints.hypervisors(signal));
  const list = computed(() => nodesRes.data()?.hypervisors ?? []);
  // Keep the rail's node switcher in step with what this screen changes.
  effect(() => {
    const d = nodesRes.data();
    if (d) untrack(() => setNodes(d.hypervisors.filter(isActive)));
  });
  const reload = () => nodesRes.reload({ quiet: true });
  const open = signal<string | null>(null);

  setActions(button({ label: t("node_add"), icon: "plus", variant: "primary", onClick: () => addDialog(scope, reload) }));

  const ul = h("ul", { class: "hvs", "aria-label": t("node_title") });
  const rowScopes = new Map<string, { scope: Scope; row: Signal<Hypervisor> }>();
  scope.add(() => rowScopes.forEach((r) => r.scope.dispose()));
  const body = h("div");
  effect(() => {
    if (nodesRes.loading() && !nodesRes.data()) return void body.replaceChildren(skeleton("rack", 2));
    if (nodesRes.error() && !nodesRes.data())
      return void body.replaceChildren(callout({ tone: "fault", title: t("node_load_failed"), body: nodesRes.error()!, action: button({ label: t("retry"), size: "sm", onClick: () => void nodesRes.reload() }) }));
    const items = list();
    if (!items.length) return void body.replaceChildren(emptyState({ icon: "hard-drive", title: t("node_empty"), body: t("node_empty_d"), action: button({ label: t("node_add"), icon: "plus", onClick: () => addDialog(scope, reload) }) }));
    untrack(() => {
      reconcile(
        ul,
        items,
        (n) => n.id,
        (n) => {
          const rs = scope.child();
          const row = signal(n);
          rowScopes.set(n.id, { scope: rs, row });
          return rs.run(() => nodeRow(row, open, reload, rs));
        },
        (_el, n) => rowScopes.get(n.id)?.row.set(n)
      );
      for (const [id, r] of rowScopes) {
        if (!items.some((n) => n.id === id)) {
          r.scope.dispose();
          rowScopes.delete(id);
        }
      }
    });
    if (body.firstChild !== ul) body.replaceChildren(ul);
  });

  const reloadAll = async () => {
    try {
      const j = await api<{ hypervisors: Array<{ name: string }> }>("/api/hypervisors/reload", { method: "POST" });
      toast.ok(tn(j.hypervisors?.length ?? 0, "node_reloaded_one", "node_reloaded_many"));
      await reload();
    } catch (e) {
      toast.error(t("node_reload_failed"), errorText(e));
    }
  };

  root.append(
    h(
      "div",
      { class: "infra" },
      section(
        {
          title: t("node_title"),
          description: () => {
            const l = list();
            return nodesRes.data() ? tn(l.length, "node_count_one", "node_count_many", { active: l.filter(isActive).length }) : t("node_d");
          },
          actions: [iconButton({ icon: "refresh-cw", label: t("node_reload"), size: "sm", onClick: () => void reloadAll() })],
        },
        body
      )
    )
  );
}

// ------------------------------------------------------------------ row

function nodeRow(row: Signal<Hypervisor>, open: Signal<string | null>, reload: () => Promise<void>, scope: Scope): HTMLElement {
  const n = () => row();
  const expanded = computed(() => open() === n().id);
  const detailId = "node-detail-" + row.peek().id;
  const detail = h("div", { class: "hvu__detail", id: detailId, hidden: () => !expanded() });
  let panelScope: Scope | null = null;
  effect(() => {
    const on = expanded();
    untrack(() => {
      panelScope?.dispose();
      panelScope = null;
      detail.replaceChildren();
      if (!on) return;
      panelScope = scope.child();
      const ps = panelScope;
      detail.append(ps.run(() => (isActive(n()) ? nodePanel(ps, n().name) : callout({ tone: "info", title: t("node_inactive_detail"), body: t("node_inactive_detail_d") }))));
    });
  });

  const toggle = async (on: boolean) => {
    const x = n();
    if (!on && !(await confirmDialog({ title: t("node_cf_off_t", { name: x.name }), body: t("node_cf_off_d"), confirmLabel: t("node_deactivate_named", { name: x.name }), danger: true }))) return;
    try {
      await api("/api/hypervisors/" + encodeURIComponent(x.id), { method: "PUT", body: { active: on } });
      toast.ok(t(on ? "node_activated" : "node_deactivated", { name: x.name }));
      logActivity(t(on ? "node_activated" : "node_deactivated", { name: x.name }));
      if (!on && open.peek() === x.id) open.set(null);
      await reload();
    } catch (e) {
      toast.error(t("node_failed", { name: x.name }), errorText(e));
    }
  };

  const del = async () => {
    const x = n();
    if (!(await confirmDialog({ title: t("node_cf_del_t", { name: x.name }), body: t("node_cf_del_d"), confirmLabel: t("node_delete_named", { name: x.name }), danger: true, typed: x.name }))) return;
    try {
      await api("/api/hypervisors/" + encodeURIComponent(x.id), { method: "DELETE" });
      toast.ok(t("node_deleted", { name: x.name }));
      logActivity(t("node_deleted", { name: x.name }));
      await reload();
    } catch (e) {
      toast.error(t("node_delete_failed", { name: x.name }), errorText(e));
      logActivity(t("node_delete_failed", { name: x.name }), false);
    }
  };

  const tags = h("span", { class: "hvu__tags" });
  effect(() => {
    const x = n();
    tags.replaceChildren(
      h("span", { class: "tag" }, x.remote ? t("node_remote") : t("node_local")),
      x.incus ? h("span", { class: "tag" }, t("node_incus")) : "",
      x.name === currentNode() && isActive(x) ? h("span", { class: "tag tag--warn" }, t("node_selected")) : ""
    );
  });

  return h(
    "li",
    { class: () => ["hvu", !isActive(n()) && "is-off", expanded() && "is-open"] },
    h(
      "div",
      { class: "hvu__unit" },
      h("span", { class: "hvu__ear" }, led(() => (isActive(n()) ? "run" : "idle"), () => (isActive(n()) ? t("node_active") : t("node_inactive")))),
      h(
        "div",
        { class: "hvu__id" },
        h("span", { class: "hvu__name" }, () => n().name),
        h("span", { class: "hvu__sub" }, h("code", { class: "hvu__host" }, () => n().host ?? (n().remote ? "?" : t("node_this_host"))), tags)
      ),
      h("dl", { class: "hvu__facts" }, h("div", null, h("dt", null, t("node_pool")), h("dd", null, h("code", null, () => n().pool))), h("div", null, h("dt", null, t("col_state")), h("dd", { class: () => (isActive(n()) ? "hvu__on" : "hvu__off") }, () => (isActive(n()) ? t("node_active") : t("node_inactive"))))),
      h(
        "div",
        { class: "hvu__act" },
        button({
          label: t("node_details"),
          icon: "gauge",
          size: "sm",
          variant: "ghost",
          attrs: { "aria-expanded": () => (expanded() ? "true" : "false"), "aria-controls": detailId, "aria-label": () => t("node_details_named", { name: n().name }) },
          onClick: () => open.set(expanded.peek() ? null : n().id),
        }),
        button({ label: t("node_check"), icon: "shield-check", size: "sm", attrs: { "aria-label": () => t("node_check_named", { name: n().name }) }, onClick: () => probeDialog(scope, n(), reload) }),
        menuButton({
          label: () => t("node_more", { name: n().name }),
          icon: "ellipsis",
          size: "sm",
          align: "end",
          items: () => {
            const x = n();
            return [
              ...(isActive(x) && x.name !== currentNode() ? [{ label: t("node_switch"), icon: "server" as const, onSelect: () => (switchNode(x.name), navigate("#/machines")) }] : []),
              { label: t("node_edit"), icon: "pencil", onSelect: () => editDialog(scope, x, reload) },
              isActive(x) ? { label: t("node_deactivate"), icon: "ban", onSelect: () => void toggle(false) } : { label: t("node_activate"), icon: "power", onSelect: () => void toggle(true) },
              "separator",
              { label: t("node_delete_named", { name: x.name }), icon: "trash-2", danger: true, onSelect: () => void del() },
            ];
          },
        })
      )
    ),
    detail
  );
}

// --------------------------------------------------------- node details

interface IfSeries {
  rx: number[];
  tx: number[];
  times: number[];
}

const SERIES_MAX = 72;

function nodePanel(scope: Scope, name: string): HTMLElement {
  const stats = signal<HostStats | null>(null);
  const err = signal<string | null>(null);
  const series = signal<ReadonlyMap<string, IfSeries>>(new Map());
  const pull = async () => {
    try {
      const s = await endpoints.hostStats({ hv: name, signal: scope.signal });
      if (!scope.alive) return;
      const now = Date.now();
      const next = new Map(series.peek());
      for (const f of s.net?.ifaces ?? []) {
        const cur = next.get(f.name) ?? { rx: [], tx: [], times: [] };
        next.set(f.name, { rx: [...cur.rx, (f.rxRate * 8) / 1000].slice(-SERIES_MAX), tx: [...cur.tx, (f.txRate * 8) / 1000].slice(-SERIES_MAX), times: [...cur.times, now].slice(-SERIES_MAX) });
      }
      series.set(next);
      stats.set(s);
      err.set(null);
    } catch (e) {
      if (!isStale(e)) err.set(errorText(e));
    }
  };
  // Prefill the interface graphs from the background history, then go live.
  void (async () => {
    try {
      const j = await api<{ ifaces?: Array<{ name: string; rx: number[]; tx: number[]; times: number[] }> }>("/api/host/net-history?range=live", { hv: name, signal: scope.signal });
      if (!scope.alive) return;
      const m = new Map<string, IfSeries>();
      for (const f of j.ifaces ?? []) m.set(f.name, { rx: f.rx.slice(-SERIES_MAX), tx: f.tx.slice(-SERIES_MAX), times: (f.times ?? []).slice(-SERIES_MAX) });
      if (!series.peek().size) series.set(m);
    } catch {
      /* history disabled: live samples fill the graphs */
    }
    await pull();
  })();
  scope.every(5000, () => !document.hidden && void pull());

  const mem = computed(() => hostMem(stats()?.mem));
  const cores = computed(() => hostCores(stats()?.info));
  const body = h("div", { class: "fp node-fp" });
  const meter = (label: string, value: () => number | null, readout: () => string, caption: () => string) =>
    h(
      "div",
      { class: "fp__meter" },
      h("div", { class: "fp__mhead" }, h("span", { class: "fp__mlabel" }, label), h("span", { class: "fp__mread" }, readout)),
      bargraph({ label, value, valueText: readout, count: 40, size: "lg", hideLabel: true }),
      h("p", { class: "fp__mcap" }, caption)
    );
  const ifaces = computed(() => {
    const s = stats();
    const known = series();
    const order = [...(s?.net?.ifaces ?? [])].sort((a, b) => b.rxRate + b.txRate - (a.rxRate + a.txRate)).map((f) => f.name);
    const names = (order.length ? order : [...known.keys()]).filter((x) => x !== "lo");
    return names.slice(0, 4).filter((x) => known.has(x));
  });
  const charts = h("div", { class: "node-fp__charts" });
  effect(() => {
    const names = ifaces();
    untrack(() =>
      charts.replaceChildren(
        ...names.map((nm) =>
          h(
            "div",
            { class: "node-fp__chart" },
            h("h4", { class: "node-fp__if" }, h("code", null, nm)),
            areaChart({
              label: t("node_iface_chart", { name: nm }),
              series: () => {
                const s = series().get(nm);
                return [
                  { name: t("host_net_in"), tone: "amber", values: s?.rx ?? [] },
                  { name: t("host_net_out"), tone: "frozen", values: s?.tx ?? [] },
                ];
              },
              times: () => series().get(nm)?.times ?? [],
              format: (v) => fmt.rate(v),
              height: 110,
            })
          )
        )
      )
    );
  });

  effect(() => {
    const s = stats();
    if (!s) {
      body.replaceChildren(err() ? callout({ tone: "fault", title: t("host_unreachable"), body: err()! }) : skeleton("panel", 1));
      return;
    }
    untrack(() =>
      body.replaceChildren(
        h(
          "div",
          { class: "node-fp__facts" },
          facts([
            [t("host_uptime"), () => (stats()?.uptime ? fmt.duration(stats()!.uptime.sec) : "—")],
            [t("host_kernel"), h("code", null, () => stats()?.uptime?.kernel || "—")],
            [t("node_cores"), () => (cores() ? String(cores()) : "—")],
          ])
        ),
        h("div", { class: "fp__alert" }, () => (err() ? t("node_stale", { error: err()! }) : "")),
        h(
          "div",
          { class: "fp__meters" },
          meter(
            t("host_cpu"),
            () => stats()?.cpuPct ?? null,
            () => (stats() ? fmt.pct(stats()!.cpuPct, 1) : "—"),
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
            () => {
              const p = stats()?.pool;
              return p ? pctOf(p.allocation, p.capacity) : null;
            },
            () => {
              const p = stats()?.pool;
              return p ? fmt.bytesPair(p.allocation, p.capacity) : "—";
            },
            () => {
              const p = stats()?.pool;
              return p ? t("host_free", { size: fmt.bytes(p.available) }) : t("host_pool_none");
            }
          )
        ),
        charts
      )
    );
  });
  return body;
}

// -------------------------------------------------------------- dialogs

interface NodeForm {
  fields: Field[];
  name: Field;
  uri: Field;
  ssh: Field;
  pool: Field;
  validate: () => Array<[Field<unknown>, string]>;
  values: () => { name: string; uri: string; ssh: string; pool: string };
}

function nodeForm(init?: Hypervisor): NodeForm {
  const name = textField({ label: t("node_name"), required: true, mono: true, maxlength: 32, value: init?.name, hint: t("node_name_hint"), attrs: { autocomplete: "off" } });
  const uri = textField({ label: t("node_uri"), mono: true, value: init?.uri ?? "", placeholder: "qemu+ssh://root@192.168.50.11/system", hint: t("node_uri_hint"), attrs: { autocomplete: "off" } });
  const ssh = textField({ label: t("node_ssh"), mono: true, value: init?.ssh ?? "", placeholder: "root@192.168.50.11", hint: t("node_ssh_hint"), attrs: { autocomplete: "off" } });
  const pool = textField({ label: t("node_pool"), mono: true, value: init?.pool ?? "", placeholder: "default", maxlength: 64, attrs: { autocomplete: "off" } });
  // Fill the SSH target from the URI while the admin has not typed one.
  let sshTouched = !!init?.ssh;
  ssh.input.addEventListener("input", () => (sshTouched = true));
  uri.input.addEventListener("input", () => {
    if (!sshTouched) ssh.set(sshFromUri(uri.value()));
  });
  const values = () => ({ name: name.value().trim(), uri: uri.value().trim(), ssh: ssh.value().trim(), pool: pool.value().trim() || "default" });
  const validate = () => {
    const v = values();
    const out: Array<[Field<unknown>, string]> = [];
    if (!validNodeName(v.name)) out.push([name, t("node_bad_name")]);
    const up = uriProblem(v.uri);
    if (up) out.push([uri, up === "param" ? t("node_bad_uri_param") : t("node_bad_uri")]);
    if (v.ssh && !validSshTarget(v.ssh)) out.push([ssh, t("node_bad_ssh")]);
    else if (!v.ssh && v.uri.includes("+ssh")) out.push([ssh, t("node_need_ssh")]);
    if (!validPoolName(pool.value().trim())) out.push([pool, t("node_bad_pool")]);
    return out;
  };
  return { fields: [name, uri, ssh, pool], name, uri, ssh, pool, validate, values };
}

/**
 * Runs a dialog in a child of `parent`: its effects are disposed when it
 * closes, and it closes when the view goes away.
 */
function inDialogScope(parent: Scope, build: () => { closed: Promise<string> }): void {
  if (!parent.alive) return;
  const ds = parent.child();
  const d = ds.run(build);
  void d.closed.then(() => ds.dispose());
}

function addDialog(parent: Scope, reload: () => Promise<void>): void {
  inDialogScope(parent, () => addDialogBody(parent, reload));
}

function addDialogBody(parent: Scope, reload: () => Promise<void>): { closed: Promise<string> } {
  const nf = nodeForm();
  let created: Hypervisor | null = null;
  const f = form({
    label: t("node_add_title"),
    fields: nf.fields,
    extra: [h("ol", { class: "steps", "aria-label": t("node_steps") }, h("li", { class: "steps__item is-current", "aria-current": "step" }, h("span", { class: "steps__n" }, "1"), t("node_step_define")), h("li", { class: "steps__item" }, h("span", { class: "steps__n" }, "2"), t("node_step_trust")))],
    validate: nf.validate,
    submit: async () => {
      const v = nf.values();
      const j = await api<{ hypervisor: { id: string; name: string; uri: string; ssh: string; pool: string } }>("/api/hypervisors", { method: "POST", body: v });
      const r = j.hypervisor;
      created = { id: r.id, name: r.name, uri: r.uri, ssh: r.ssh, pool: r.pool, remote: !!r.uri, host: null, active: 0 };
      logActivity(t("node_added", { name: v.name }));
      d.close("ok");
    },
    actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close("") }), button({ label: t("node_add_next"), type: "submit", variant: "primary", busy })],
    class: "node-form",
  });
  const d = openDialog({ title: t("node_add_title"), description: t("node_add_d"), body: f.el, size: "md", dismissable: () => !f.busy() });
  void d.closed.then(async (r) => {
    if (r !== "ok" || !created) return;
    toast.ok(t("node_added", { name: created.name }), t("node_added_d"));
    await reload();
    probeDialog(parent, created, reload);
  });
  return d;
}

function editDialog(parent: Scope, n: Hypervisor, reload: () => Promise<void>): void {
  inDialogScope(parent, () => editDialogBody(n, reload));
}

function editDialogBody(n: Hypervisor, reload: () => Promise<void>): { closed: Promise<string> } {
  const nf = nodeForm(n);
  const f = form({
    label: t("node_edit_title", { name: n.name }),
    fields: nf.fields,
    validate: nf.validate,
    submit: async () => {
      await api("/api/hypervisors/" + encodeURIComponent(n.id), { method: "PUT", body: nf.values() });
      toast.ok(t("node_saved", { name: nf.values().name }));
      logActivity(t("node_saved", { name: nf.values().name }));
      d.close("ok");
      await reload();
    },
    actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close("") }), button({ label: t("node_save"), type: "submit", variant: "primary", busy })],
    class: "node-form",
  });
  const d = openDialog({ title: t("node_edit_title", { name: n.name }), description: t("node_edit_d"), body: f.el, size: "md", dismissable: () => !f.busy() });
  return d;
}

/** Probe → read the checks and the host key → trust (pins the key, activates). */
function probeDialog(parent: Scope, n: Hypervisor, reload: () => Promise<void>): void {
  inDialogScope(parent, () => probeDialogBody(n, reload));
}

/** Public key of the node and where to install it (`authorized_keys` of the SSH user). */
function nodeKeyBlock(n: Hypervisor, key: string): HTMLElement {
  const user = (n.ssh || sshFromUri(n.uri ?? "") || "").split("@")[0] || "root";
  return h(
    "div",
    { class: "probe__key" },
    h("p", { class: "probe__how" }, t("node_key_install", { user })),
    copyField({ label: t("node_key_public"), value: key }),
    codeBlock(`mkdir -p ~/.ssh && printf '%s\\n' '${key}' >> ~/.ssh/authorized_keys`, { label: t("node_key_cmd"), wrap: true }),
    h("p", { class: "probe__how" }, t("node_key_nixos"), " ", h("code", null, `users.users.${user}.openssh.authorizedKeys.keys`))
  );
}

function probeDialogBody(n: Hypervisor, reload: () => Promise<void>): { closed: Promise<string> } {
  const probe = signal<Probe | null>(null);
  const err = signal<string | null>(null);
  const running = signal(false);
  const trusting = signal(false);
  const pasted = signal("");
  const publicKey = signal<string | null>(null);
  const run = async () => {
    running.set(true);
    err.set(null);
    try {
      const j = await api<{ test: Probe; publicKey?: string | null }>("/api/hypervisors/" + encodeURIComponent(n.id) + "/test", { method: "POST" });
      publicKey.set(j.publicKey ?? null);
      probe.set(j.test);
    } catch (e) {
      err.set(errorText(e));
    } finally {
      running.set(false);
    }
  };

  const check = (ok: boolean, label: string, detail: string) =>
    h("li", { class: ["probe__check", ok ? "is-ok" : "is-ko"] }, icon(ok ? "circle-check" : "circle-x", { size: 18 }), h("span", { class: "probe__label" }, label), h("span", { class: "probe__detail" }, detail));

  const body = h("div", { class: "probe", "aria-live": "polite", "aria-busy": () => (running() ? "true" : "false") });
  const pasteInput = h("input", { id: "probe-paste-" + n.id, class: "input input--mono", autocomplete: "off", spellcheck: "false", placeholder: "SHA256:…", onInput: () => pasted.set(pasteInput.value) });
  effect(() => {
    const p = probe();
    if (running() && !p) return void body.replaceChildren(h("p", { class: "probe__wait" }, led("busy"), t("node_probing", { name: n.name })));
    if (err()) return void body.replaceChildren(callout({ tone: "fault", title: t("node_probe_failed"), body: err()! }));
    if (!p) return void body.replaceChildren();
    const fp = p.fingerprint ? formatFingerprint(p.fingerprint) : null;
    untrack(() =>
      body.replaceChildren(
        h(
          "ul",
          { class: "probe__checks" },
          n.remote ? check(p.sshOk, t("node_check_ssh"), p.sshOk ? t("node_check_ssh_ok", { ssh: n.ssh || "—" }) : t("node_check_ssh_ko")) : null,
          check(p.virshOk, t("node_check_virsh"), p.virshOk ? t("node_check_virsh_ok") : t("node_check_virsh_ko")),
          n.remote ? check(!!fp, t("node_check_key"), fp ? (p.trusted ? t("node_key_trusted") : t("node_key_new")) : t("node_key_none")) : null
        ),
        p.error ? callout({ tone: "warn", title: t("node_probe_error"), body: p.error }) : "",
        // The key KisaVM generated for this node: shown until the node is
        // trusted, or whenever SSH fails (key removed from the node).
        n.remote && publicKey.peek() && (!p.sshOk || !p.trusted) ? nodeKeyBlock(n, publicKey.peek()!) : "",
        fp
          ? h(
              "div",
              { class: "probe__fp" },
              h("p", { class: "probe__fp-label" }, t("node_fp_label"), " ", h("span", { class: "tag" }, fp.algo || "?")),
              h("p", { class: "fingerprint", "aria-label": t("node_fp_aria", { fp: fp.raw }) }, fp.groups.map((g) => h("span", { class: "fingerprint__g" }, g))),
              p.trusted
                ? null
                : h(
                    "div",
                    { class: "probe__compare" },
                    h("p", { class: "probe__how" }, t("node_fp_how"), " ", h("code", null, "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub")),
                    h("div", { class: "field" }, h("label", { class: "field__label", for: pasteInput.id }, t("node_fp_paste")), pasteInput),
                    h("p", { class: () => ["probe__match", pasted().trim() && (sameFingerprint(pasted(), fp.raw) ? "is-ok" : "is-ko")], role: "status" }, () => {
                      const v = pasted().trim();
                      if (!v) return "";
                      return sameFingerprint(v, fp.raw) ? t("node_fp_match") : t("node_fp_mismatch");
                    })
                  )
            )
          : ""
      )
    );
  });

  const canTrust = computed(() => {
    const p = probe();
    if (!p || running()) return false;
    if (!n.remote) return p.virshOk;
    if (!p.fingerprint) return false;
    const v = pasted().trim();
    return !v || sameFingerprint(v, p.fingerprint);
  });
  const trust = async () => {
    const p = probe.peek();
    if (!p) return;
    trusting.set(true);
    try {
      await api("/api/hypervisors/" + encodeURIComponent(n.id) + "/trust", { method: "POST", body: { fingerprint: p.fingerprint ?? "" } });
      toast.ok(t("node_trusted", { name: n.name }), t("node_trusted_d"));
      logActivity(t("node_trusted", { name: n.name }));
      d.close("ok");
      await reload();
    } catch (e) {
      toast.error(t("node_trust_failed", { name: n.name }), errorText(e));
    } finally {
      trusting.set(false);
    }
  };

  const d = openDialog({
    title: t("node_probe_title", { name: n.name }),
    description: n.remote ? t("node_probe_d") : t("node_probe_local_d"),
    body,
    size: "md",
    dismissable: () => !trusting(),
    actions: (close) => [
      button({ label: t("close"), onClick: () => close("") }),
      button({ label: t("node_probe_again"), icon: "refresh-cw", busy: running, onClick: () => void run() }),
      button({
        label: () => (probe()?.trusted && isActive(n) ? t("node_trust_again") : t("node_trust")),
        icon: "key-round",
        variant: "primary",
        busy: trusting,
        disabled: () => !canTrust(),
        onClick: () => void trust(),
      }),
    ],
  });
  void run();
  return d;
}
