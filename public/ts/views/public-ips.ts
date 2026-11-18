/**
 * #/public-ips - public IPv4 addresses relayed by an edge VPS (admin).
 *
 * Two blocks. Public IPs: one row per address (label, edge, the VM it is
 * assigned to with its internal address), actions assign / release / edit /
 * delete. Edges: one rack unit per relay VPS - LED (idle until its host key
 * is trusted, fault after a failed state push), SSH target, node, libvirt
 * network and subnet - actions test (fingerprint, then the helper's
 * `check` findings and the install instructions with the copyable sudoers
 * line), sync, edit, enable / disable, delete.
 *
 * Server side: `server/src/pubip.rs`; helper: `edge/kisavm-edge`; guide:
 * docs/public-ips.md.
 */
import { h, icon } from "../core/dom.js";
import { Scope } from "../core/scope.js";
import { computed, effect, signal, untrack } from "../core/signal.js";
import { t, tn, fmt, type Key } from "../core/i18n.js";
import { navigate, hrefOf, type ViewCtx } from "../core/router.js";
import { api, endpoints, errorText, isStale } from "../core/api.js";
import { resource } from "../core/resource.js";
import type { Edge, EdgeTest, PublicIp, PublicIpAssignment, VirtNet, VM } from "../core/types.js";
import { section, emptyState, skeleton, callout, button, menuButton, textField, textareaField, selectField, switchField, form, openDialog, confirmDialog, toast, led, table, codeBlock, copyField, type Field } from "../ui/index.js";
import { setActions } from "../shell/page.js";
import { node as currentNode, switchNode, bearer } from "../store.js";
import { logActivity } from "../actions.js";
import { formatFingerprint, sameFingerprint, validNodeName, validSshTarget, validObjectName } from "./parts/infra.js";
import { releasePublicIp } from "./parts/pubip-release.js";
import { publicIpProblem, subnetProblem, validIface, sshUser, sudoersLine, installCommands, edgeHealth, sortChecks, sortIps, assignableVms, EDGE_HELPER } from "./parts/pubip-model.js";

/** Labels of the `kisavm-edge check` findings. */
const CHECK_LABEL: Record<string, Key> = {
  tool_nft: "pip_chk_nft",
  tool_ip: "pip_chk_ip",
  tool_jq: "pip_chk_jq",
  ip_forward: "pip_chk_forwarding",
  out_iface: "pip_chk_out_iface",
  wg_iface: "pip_chk_wg_iface",
  wg_allowed_ips: "pip_chk_allowed_ips",
  main_forward_in: "pip_chk_fwd_in",
  main_forward_out: "pip_chk_fwd_out",
  main_nat_in: "pip_chk_nat",
  table: "pip_chk_table",
  boot_unit: "pip_chk_boot",
};

interface EdgeList {
  edges: Edge[];
  helperSha256?: string;
}

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const { scope } = ctx;
  const edgesRes = resource(scope, (signal) => api<EdgeList>("/api/edges", { signal }));
  const ipsRes = resource(scope, (signal) => api<{ publicIps: PublicIp[] }>("/api/public-ips", { signal }));
  const edges = computed(() => edgesRes.data()?.edges ?? []);
  const ips = computed(() => sortIps(ipsRes.data()?.publicIps ?? []));
  const sha = computed(() => edgesRes.data()?.helperSha256 ?? null);
  const reload = async () => {
    await Promise.all([edgesRes.reload({ quiet: true }), ipsRes.reload({ quiet: true })]);
  };
  scope.every(30_000, () => !document.hidden && void reload());
  const env: Env = { scope, edges, ips, sha, reload };

  setActions(
    button({
      label: () => (edges().length ? t("pip_add_ip") : t("pip_add_edge")),
      icon: "plus",
      variant: "primary",
      onClick: () => (edges().length ? ipDialog(env) : edgeDialog(env)),
    })
  );

  // -------------------------------------------------------- public IPs
  const ipBody = h("div");
  effect(() => {
    if ((ipsRes.loading() || edgesRes.loading()) && !ipsRes.data()) return void ipBody.replaceChildren(skeleton("lines", 3));
    if (ipsRes.error() && !ipsRes.data())
      return void ipBody.replaceChildren(callout({ tone: "fault", title: t("pip_load_failed"), body: ipsRes.error()!, action: button({ label: t("retry"), size: "sm", onClick: () => void ipsRes.reload() }) }));
    untrack(() =>
      ipBody.replaceChildren(
        table<PublicIp>({
          label: t("pip_ips"),
          rows: () => ips(),
          key: (r) => r.address,
          columns: [
            {
              id: "addr",
              label: t("pip_col_address"),
              sort: (r) => r.address,
              cell: (r) => h("div", { class: "pip-addr" }, h("code", { class: "pip-addr__ip" }, r.address), r.label ? h("span", { class: "pip-addr__label" }, r.label) : null),
            },
            { id: "edge", label: t("pip_col_edge"), wide: true, sort: (r) => r.edgeName ?? "", cell: (r) => r.edgeName ?? "—" },
            { id: "vm", label: t("pip_col_vm"), sort: (r) => r.vmName ?? "", cell: (r) => (r.vm ? vmLink(r) : h("span", { class: "pip-free" }, led("idle"), t("pip_free"))) },
            { id: "int", label: t("pip_col_internal"), wide: true, cell: (r) => (r.internal ? h("code", null, r.internal) : "—") },
            { id: "act", label: t("col_actions"), align: "end", cell: (r) => ipActions(env, r) },
          ],
          empty: () =>
            emptyState({
              icon: "globe",
              title: t("pip_empty"),
              body: edges().length ? t("pip_empty_d") : t("pip_empty_noedge_d"),
              action: edges().length ? button({ label: t("pip_add_ip"), icon: "plus", onClick: () => ipDialog(env) }) : button({ label: t("pip_add_edge"), icon: "plus", onClick: () => edgeDialog(env) }),
            }),
        })
      )
    );
  });

  // ------------------------------------------------------------- edges
  const edgeBody = h("div");
  const ul = h("ul", { class: "hvs pip-edges", "aria-label": t("pip_edges") });
  effect(() => {
    if (edgesRes.loading() && !edgesRes.data()) return void edgeBody.replaceChildren(skeleton("rack", 1));
    if (edgesRes.error() && !edgesRes.data())
      return void edgeBody.replaceChildren(callout({ tone: "fault", title: t("pip_edges_failed"), body: edgesRes.error()!, action: button({ label: t("retry"), size: "sm", onClick: () => void edgesRes.reload() }) }));
    const list = edges();
    if (!list.length) return void edgeBody.replaceChildren(emptyState({ icon: "network", title: t("pip_edges_empty"), body: t("pip_edges_empty_d"), action: button({ label: t("pip_add_edge"), icon: "plus", onClick: () => edgeDialog(env) }) }));
    untrack(() => ul.replaceChildren(...list.map((e) => edgeRow(env, e))));
    if (edgeBody.firstChild !== ul) edgeBody.replaceChildren(ul);
  });

  root.append(
    h(
      "div",
      { class: "infra pip" },
      section(
        {
          title: t("pip_ips"),
          description: () => (ipsRes.data() ? tn(ips().length, "pip_count_one", "pip_count_many", { assigned: ips().filter((i) => i.vm).length }) : t("pip_ips_d")),
        },
        ipBody
      ),
      section(
        {
          title: t("pip_edges"),
          description: t("pip_edges_d"),
          actions: [button({ label: t("pip_add_edge"), icon: "plus", size: "sm", onClick: () => edgeDialog(env) })],
        },
        edgeBody
      )
    )
  );
}

interface Env {
  scope: Scope;
  edges: () => Edge[];
  ips: () => PublicIp[];
  sha: () => string | null;
  reload: () => Promise<void>;
}

/** Link to the VM page, on its node (switches node first when needed). */
function vmLink(r: PublicIp): HTMLElement {
  const name = r.vmName ?? r.vm ?? "";
  const href = hrefOf("/vm/:name", { name });
  return h(
    "span",
    { class: "pip-vm" },
    led("run"),
    h(
      "a",
      {
        href,
        class: "pip-vm__link",
        onClick: (e: MouseEvent) => {
          if (r.hv && r.hv !== currentNode.peek()) {
            e.preventDefault();
            switchNode(r.hv);
            navigate(href);
          }
        },
      },
      name
    ),
    r.dedicated ? h("span", { class: "tag" }, t("pip_dedicated_tag")) : null
  );
}

function inDialogScope(parent: Scope, build: () => { closed: Promise<string> }): void {
  if (!parent.alive) return;
  const ds = parent.child();
  const d = ds.run(build);
  void d.closed.then(() => ds.dispose());
}

// ------------------------------------------------------------ IP actions

function ipActions(env: Env, r: PublicIp): HTMLElement {
  const main = r.vm
    ? button({ label: t("pip_release"), size: "sm", attrs: { "aria-label": t("pip_release_named", { ip: r.address }) }, onClick: () => void releaseIp(env, r) })
    : button({ label: t("pip_assign"), icon: "plus", size: "sm", attrs: { "aria-label": t("pip_assign_named", { ip: r.address }) }, onClick: () => assignDialog(env, r) });
  return h(
    "div",
    { class: "pip-act" },
    main,
    menuButton({
      label: t("pip_more", { ip: r.address }),
      icon: "ellipsis",
      size: "sm",
      align: "end",
      items: () => [
        { label: t("pip_edit"), icon: "pencil", onSelect: () => ipDialog(env, r) },
        "separator",
        { label: t("pip_delete_named", { ip: r.address }), icon: "trash-2", danger: true, disabled: !!r.vm, onSelect: () => void deleteIp(env, r) },
      ],
    })
  );
}

async function deleteIp(env: Env, r: PublicIp): Promise<void> {
  if (!(await confirmDialog({ title: t("pip_cf_del_t", { ip: r.address }), body: t("pip_cf_del_d"), confirmLabel: t("pip_delete_named", { ip: r.address }), danger: true, typed: r.address }))) return;
  try {
    await api("/api/public-ips/" + r.address, { method: "DELETE" });
    toast.ok(t("pip_deleted", { ip: r.address }));
    logActivity(t("pip_deleted", { ip: r.address }));
    await env.reload();
  } catch (e) {
    toast.error(t("pip_delete_failed", { ip: r.address }), errorText(e));
  }
}

async function releaseIp(env: Env, r: PublicIp): Promise<void> {
  await releasePublicIp(r.address, r.vmName ?? r.vm ?? "", env.reload);
}

function ipDialog(env: Env, init?: PublicIp): void {
  inDialogScope(env.scope, () => {
    const address = textField({ label: t("pip_f_address"), required: true, mono: true, value: init?.address ?? "", placeholder: "51.75.12.34", hint: t("pip_f_address_hint"), disabled: !!init, attrs: { autocomplete: "off", inputmode: "decimal" } });
    const edgeOpts = () => env.edges().map((e) => ({ value: e.id, label: e.name + " - " + e.host }));
    const edge = selectField({ label: t("pip_f_edge"), required: true, options: edgeOpts, value: init?.edgeId ?? env.edges()[0]?.id ?? "", disabled: !!init?.vm, hint: init?.vm ? t("pip_f_edge_locked") : undefined });
    const label = textField({ label: t("pip_f_label"), value: init?.label ?? "", maxlength: 64, placeholder: t("pip_f_label_ph") });
    const notes = textareaField({ label: t("pip_f_notes"), value: init?.notes ?? "", maxlength: 500, rows: 3 });
    const f = form({
      label: init ? t("pip_edit_title", { ip: init.address }) : t("pip_add_ip"),
      fields: [address, edge, label, notes],
      validate: () => {
        if (init) return [];
        const p = publicIpProblem(address.value());
        return p ? [[address, p === "format" ? t("pip_bad_ip") : t("pip_private_ip")]] : [];
      },
      submit: async () => {
        const body = { edgeId: edge.value(), label: label.value(), notes: notes.value() };
        if (init) await api("/api/public-ips/" + init.address, { method: "PUT", body });
        else await api("/api/public-ips", { method: "POST", body: { ...body, address: address.value().trim() } });
        const ip = init?.address ?? address.value().trim();
        toast.ok(init ? t("pip_saved", { ip }) : t("pip_added", { ip }), init ? undefined : t("pip_added_d"));
        logActivity(init ? t("pip_saved", { ip }) : t("pip_added", { ip }));
        d.close("ok");
        await env.reload();
      },
      actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close("") }), button({ label: init ? t("pip_save") : t("pip_add_ip"), type: "submit", variant: "primary", busy })],
      class: "pip-form",
    });
    const d = openDialog({ title: init ? t("pip_edit_title", { ip: init.address }) : t("pip_add_ip"), description: init ? undefined : t("pip_add_ip_d"), body: f.el, size: "md", dismissable: () => !f.busy() });
    return d;
  });
}

function assignDialog(env: Env, r: PublicIp): void {
  const e = env.edges().find((x) => x.id === r.edgeId);
  if (!e) return;
  inDialogScope(env.scope, () => {
    const vms = signal<VM[] | null>(null);
    const loadErr = signal<string | null>(null);
    api<{ vms: VM[] }>("/api/vms", { hv: e.node, signal: env.scope.signal })
      .then((j) => vms.set(assignableVms(j.vms ?? [])))
      .catch((x) => !isStale(x) && loadErr.set(errorText(x)));
    const vm = selectField({
      label: t("pip_f_vm"),
      required: true,
      hint: t("pip_f_vm_hint", { node: e.node }),
      options: () => [{ value: "", label: vms() === null ? t("loading") : vms()!.length ? t("pip_f_vm_pick") : t("pip_f_vm_none") }, ...(vms() ?? []).map((v) => ({ value: v.name, label: v.name + (v.owner ? " - " + v.owner : "") }))],
    });
    const dedicated = signal(false);
    const internal = textField({ label: t("pip_f_internal"), mono: true, placeholder: t("pip_f_internal_ph"), hint: t("pip_f_internal_hint", { subnet: e.subnet }), attrs: { autocomplete: "off" } });
    const err = h("div");
    effect(() => err.replaceChildren(loadErr() ? callout({ tone: "fault", title: t("pip_vms_failed"), body: loadErr()! }) : ""));
    const off = !e.active ? callout({ tone: "warn", title: t("pip_edge_untrusted", { name: e.name }), body: t("pip_edge_untrusted_d") }) : null;
    const f = form({
      label: t("pip_assign_title", { ip: r.address }),
      fields: [vm, internal],
      extra: [switchField({ label: t("pip_f_dedicated"), hint: t("pip_f_dedicated_hint"), checked: dedicated, onChange: (v) => dedicated.set(v) })],
      validate: () => {
        const v = internal.value().trim();
        return v && publicIpProblem(v) !== "private" ? [[internal, t("pip_bad_internal", { subnet: e.subnet })]] : [];
      },
      submit: async () => {
        const name = vm.value();
        const j = await api<{ assignment: PublicIpAssignment }>("/api/public-ips/" + r.address + "/assign", { method: "POST", body: { vm: name, dedicated: dedicated.peek(), internal: internal.value().trim() || undefined } });
        const a = j.assignment;
        toast.ok(t("pip_assigned", { ip: r.address, name, internal: a.internal }), a.warnings.length ? a.warnings.join(" · ") : undefined);
        logActivity(t("pip_assigned", { ip: r.address, name, internal: a.internal }));
        d.close("ok");
        await env.reload();
      },
      actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close("") }), button({ label: t("pip_assign"), type: "submit", variant: "primary", busy, disabled: () => !e.active })],
      class: "pip-form",
    });
    const d = openDialog({ title: t("pip_assign_title", { ip: r.address }), description: t("pip_assign_d", { edge: e.name, network: e.network, node: e.node }), body: [off, err, f.el], size: "md", dismissable: () => !f.busy() });
    return d;
  });
}

// ------------------------------------------------------------------ edges

function edgeRow(env: Env, e: Edge): HTMLElement {
  const health = edgeHealth(e);
  const ledLabel = health === "idle" ? t("pip_edge_idle") : health === "fault" ? t("pip_edge_fault") : t("pip_edge_ok");
  const toggle = async (on: boolean) => {
    if (!on && !(await confirmDialog({ title: t("pip_cf_off_t", { name: e.name }), body: t("pip_cf_off_d"), confirmLabel: t("pip_edge_disable"), danger: true }))) return;
    try {
      await api("/api/edges/" + e.id, { method: "PUT", body: { active: on } });
      toast.ok(t(on ? "pip_edge_enabled" : "pip_edge_disabled", { name: e.name }));
      await env.reload();
    } catch (x) {
      toast.error(t("pip_edge_failed", { name: e.name }), errorText(x));
    }
  };
  const del = async () => {
    if (!(await confirmDialog({ title: t("pip_cf_edel_t", { name: e.name }), body: t("pip_cf_edel_d"), confirmLabel: t("pip_edge_delete_named", { name: e.name }), danger: true, typed: e.name }))) return;
    try {
      await api("/api/edges/" + e.id, { method: "DELETE" });
      toast.ok(t("pip_edge_deleted", { name: e.name }));
      logActivity(t("pip_edge_deleted", { name: e.name }));
      await env.reload();
    } catch (x) {
      toast.error(t("pip_edge_delete_failed", { name: e.name }), errorText(x));
    }
  };
  return h(
    "li",
    { class: ["hvu", "pip-edge", !e.active && "is-off"] },
    h(
      "div",
      { class: "hvu__unit" },
      h("span", { class: "hvu__ear" }, led(health, ledLabel)),
      h(
        "div",
        { class: "hvu__id" },
        h("span", { class: "hvu__name" }, e.name),
        h(
          "span",
          { class: "hvu__sub" },
          h("code", { class: "hvu__host" }, e.ssh),
          h("span", { class: "hvu__tags" }, h("span", { class: "tag" }, t("pip_edge_node", { node: e.node })), h("span", { class: "tag" }, e.network), h("span", { class: "tag" }, e.subnet))
        ),
        health === "fault" && e.syncError ? h("p", { class: "pip-edge__err", role: "status" }, icon("triangle-alert", { size: 14 }), h("span", null, t("pip_sync_failed_at", { when: fmt.dateTime(new Date(e.syncAt).toISOString()) }), " ", e.syncError)) : null
      ),
      h(
        "dl",
        { class: "hvu__facts" },
        h("div", null, h("dt", null, t("pip_edge_ips")), h("dd", null, t("pip_edge_ips_v", { assigned: e.assigned, total: e.ips }))),
        h("div", null, h("dt", null, t("pip_edge_ifaces")), h("dd", null, h("code", null, e.outIface + " · " + e.wgIface))),
        h("div", null, h("dt", null, t("col_state")), h("dd", { class: health === "run" ? "hvu__on" : "hvu__off" }, ledLabel))
      ),
      h(
        "div",
        { class: "hvu__act" },
        button({ label: t("pip_edge_test"), icon: "shield-check", size: "sm", attrs: { "aria-label": t("pip_edge_test_named", { name: e.name }) }, onClick: () => testDialog(env, e) }),
        menuButton({
          label: t("pip_edge_more", { name: e.name }),
          icon: "ellipsis",
          size: "sm",
          align: "end",
          items: () => [
            { label: t("pip_edge_sync"), icon: "refresh-cw", disabled: !e.active, onSelect: () => void syncEdge(env, e) },
            { label: t("pip_edge_edit"), icon: "pencil", onSelect: () => edgeDialog(env, e) },
            e.active ? { label: t("pip_edge_disable"), icon: "ban", onSelect: () => void toggle(false) } : { label: t("pip_edge_enable"), icon: "power", onSelect: () => void toggle(true) },
            "separator",
            { label: t("pip_edge_delete_named", { name: e.name }), icon: "trash-2", danger: true, disabled: e.ips > 0, onSelect: () => void del() },
          ],
        })
      )
    )
  );
}

async function syncEdge(env: Env, e: Edge): Promise<void> {
  try {
    const j = await api<{ result: { mappings?: number } }>("/api/edges/" + e.id + "/sync", { method: "POST" });
    toast.ok(t("pip_synced", { name: e.name }), tn(j.result?.mappings ?? 0, "pip_mappings_one", "pip_mappings_many"));
    logActivity(t("pip_synced", { name: e.name }));
  } catch (x) {
    toast.error(t("pip_sync_failed", { name: e.name }), errorText(x));
  }
  await env.reload();
}

function edgeDialog(env: Env, init?: Edge): void {
  inDialogScope(env.scope, () => {
    const nodes = signal<string[]>([]);
    endpoints
      .hypervisors(env.scope.signal)
      .then((j) => nodes.set(j.hypervisors.filter((x) => x.active !== 0).map((x) => x.name)))
      .catch(() => {});
    const name = textField({ label: t("pip_f_name"), required: true, mono: true, maxlength: 32, value: init?.name, placeholder: "relay-a", attrs: { autocomplete: "off" } });
    const ssh = textField({ label: t("pip_f_ssh"), required: true, mono: true, value: init?.ssh ?? "", placeholder: "kisavm@relay.example.net", hint: t("pip_f_ssh_hint"), attrs: { autocomplete: "off" } });
    const nodeSel = selectField({
      label: t("pip_f_node"),
      required: true,
      hint: t("pip_f_node_hint"),
      value: init?.node ?? "",
      options: () => {
        const list = nodes();
        const all = init && !list.includes(init.node) ? [init.node, ...list] : list;
        return [{ value: "", label: list.length ? t("pip_f_node_pick") : t("loading") }, ...all.map((n) => ({ value: n, label: n }))];
      },
      onChange: (v) => pickedNode.set(v),
    });
    const pickedNode = signal(init?.node ?? "");
    const nets = signal<VirtNet[] | null>(null);
    effect(() => {
      const n = pickedNode();
      nets.set(null);
      if (!n) return;
      api<{ networks: VirtNet[] }>("/api/networks", { hv: n, signal: env.scope.signal })
        .then((j) => nets.set(j.networks ?? []))
        .catch(() => nets.set([]));
    });
    const network = selectField({
      label: t("pip_f_network"),
      required: true,
      hint: t("pip_f_network_hint"),
      value: init?.network ?? "",
      options: () => {
        const list = (nets() ?? []).map((x) => x.name);
        const all = init && !list.includes(init.network) ? [init.network, ...list] : list;
        return [{ value: "", label: nets() === null ? (pickedNode() ? t("loading") : t("pip_f_network_first")) : t("pip_f_network_pick") }, ...all.map((n) => ({ value: n, label: n + ((nets() ?? []).find((x) => x.name === n)?.state === "active" ? "" : " - " + t("pip_net_inactive")) }))];
      },
    });
    effect(() => {
      nets();
      if (init?.network) network.set(init.network);
    });
    const subnet = textField({ label: t("pip_f_subnet"), required: true, mono: true, value: init?.subnet ?? "", placeholder: "10.99.1.0/24", hint: t("pip_f_subnet_hint"), attrs: { autocomplete: "off" } });
    const outIf = textField({ label: t("pip_f_out"), mono: true, value: init?.outIface ?? "", placeholder: "ens3", maxlength: 15, attrs: { autocomplete: "off" } });
    const wgIf = textField({ label: t("pip_f_wg"), mono: true, value: init?.wgIface ?? "", placeholder: "wg0", maxlength: 15, attrs: { autocomplete: "off" } });
    const fields: Field<unknown>[] = [name, ssh, nodeSel, network, subnet, outIf, wgIf];
    let created: Edge | null = null;
    const f = form({
      label: init ? t("pip_edge_edit_title", { name: init.name }) : t("pip_add_edge"),
      fields,
      extra: init ? [] : [h("ol", { class: "steps", "aria-label": t("pip_steps") }, h("li", { class: "steps__item is-current", "aria-current": "step" }, h("span", { class: "steps__n" }, "1"), t("pip_step_define")), h("li", { class: "steps__item" }, h("span", { class: "steps__n" }, "2"), t("pip_step_install")), h("li", { class: "steps__item" }, h("span", { class: "steps__n" }, "3"), t("pip_step_trust")))],
      validate: () => {
        const out: Array<[Field<unknown>, string]> = [];
        if (!validNodeName(name.value().trim())) out.push([name, t("pip_bad_name")]);
        if (!validSshTarget(ssh.value().trim())) out.push([ssh, t("pip_bad_ssh")]);
        if (!validObjectName(network.value())) out.push([network, t("pip_bad_network")]);
        const sp = subnetProblem(subnet.value());
        if (sp) out.push([subnet, sp === "host_bits" ? t("pip_subnet_host_bits") : sp === "public" ? t("pip_subnet_public") : t("pip_bad_subnet")]);
        const o = outIf.value().trim() || "ens3";
        const w = wgIf.value().trim() || "wg0";
        if (!validIface(o)) out.push([outIf, t("pip_bad_iface")]);
        if (!validIface(w)) out.push([wgIf, t("pip_bad_iface")]);
        else if (o === w) out.push([wgIf, t("pip_same_iface")]);
        return out;
      },
      submit: async () => {
        const body = { name: name.value().trim(), ssh: ssh.value().trim(), node: nodeSel.value(), network: network.value(), subnet: subnet.value().trim(), outIface: outIf.value().trim() || "ens3", wgIface: wgIf.value().trim() || "wg0" };
        if (init) {
          await api("/api/edges/" + init.id, { method: "PUT", body });
          toast.ok(t("pip_edge_saved", { name: body.name }), init.ssh !== body.ssh ? t("pip_edge_saved_retrust") : undefined);
          logActivity(t("pip_edge_saved", { name: body.name }));
        } else {
          const j = await api<{ edge: Edge }>("/api/edges", { method: "POST", body });
          created = j.edge;
          logActivity(t("pip_edge_added", { name: body.name }));
        }
        d.close("ok");
      },
      actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close("") }), button({ label: init ? t("pip_save") : t("pip_edge_add_next"), type: "submit", variant: "primary", busy })],
      class: "pip-form",
    });
    const d = openDialog({ title: init ? t("pip_edge_edit_title", { name: init.name }) : t("pip_add_edge"), description: init ? t("pip_edge_edit_d") : t("pip_add_edge_d"), body: f.el, size: "md", dismissable: () => !f.busy() });
    void d.closed.then(async (r) => {
      if (r !== "ok") return;
      await env.reload();
      if (created) {
        toast.ok(t("pip_edge_added", { name: created.name }), t("pip_edge_added_d"));
        testDialog(env, created);
      }
    });
    return d;
  });
}

/** Install instructions of the helper (inline, copyable). */
function installBlock(env: Env, e: Edge): HTMLElement {
  const user = sshUser(e.ssh);
  const download = async () => {
    try {
      const r = await fetch("/api/edges/helper", { headers: { Authorization: "Bearer " + bearer() } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const url = URL.createObjectURL(await r.blob());
      const a = h("a", { href: url, download: "kisavm-edge" });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (x) {
      toast.error(t("pip_helper_failed"), errorText(x));
    }
  };
  return h(
    "details",
    { class: "pip-install", open: e.active ? undefined : true },
    h("summary", { class: "pip-install__sum" }, t("pip_install_title")),
    h(
      "div",
      { class: "pip-install__body" },
      h("p", { class: "pip-install__p" }, t("pip_install_d", { helper: EDGE_HELPER })),
      h("div", { class: "vm-row" }, button({ label: t("pip_helper_download"), icon: "download", size: "sm", onClick: () => void download() })),
      e.publicKey ? copyField({ label: t("pip_install_key"), value: e.publicKey }) : null,
      copyField({ label: t("pip_install_sudoers"), value: sudoersLine(user) }),
      codeBlock(installCommands(user, e.publicKey, env.sha()), { label: t("pip_install_cmds"), wrap: true }),
      h("p", { class: "pip-install__p" }, t("pip_install_prereq"))
    )
  );
}

function testDialog(env: Env, e: Edge): void {
  inDialogScope(env.scope, () => {
    const res = signal<EdgeTest | null>(null);
    const err = signal<string | null>(null);
    const running = signal(false);
    const trusting = signal(false);
    const pasted = signal("");
    const run = async () => {
      running.set(true);
      err.set(null);
      try {
        const j = await api<{ test: EdgeTest }>("/api/edges/" + e.id + "/test", { method: "POST" });
        res.set(j.test);
      } catch (x) {
        err.set(errorText(x));
      } finally {
        running.set(false);
      }
    };
    const pasteInput = h("input", { id: "pip-paste-" + e.id, class: "input input--mono", autocomplete: "off", spellcheck: "false", placeholder: "SHA256:…", onInput: () => pasted.set(pasteInput.value) });
    const body = h("div", { class: "probe", "aria-live": "polite", "aria-busy": () => (running() ? "true" : "false") });
    effect(() => {
      const r = res();
      if (running() && !r) return void body.replaceChildren(h("p", { class: "probe__wait" }, led("busy"), t("pip_testing", { name: e.name })));
      if (err()) return void body.replaceChildren(callout({ tone: "fault", title: t("pip_test_failed"), body: err()! }), installBlock(env, e));
      if (!r) return void body.replaceChildren();
      const fp = r.fingerprint ? formatFingerprint(r.fingerprint) : null;
      const checks = r.check ? sortChecks(r.check.checks) : [];
      untrack(() =>
        body.replaceChildren(
          fp
            ? h(
                "div",
                { class: "probe__fp" },
                h("p", { class: "probe__fp-label" }, t("pip_fp_label"), " ", h("span", { class: "tag" }, fp.algo || "?"), r.trusted ? h("span", { class: "tag" }, t("pip_fp_trusted")) : null),
                h("p", { class: "fingerprint", "aria-label": t("node_fp_aria", { fp: fp.raw }) }, fp.groups.map((g) => h("span", { class: "fingerprint__g" }, g))),
                r.trusted
                  ? null
                  : h(
                      "div",
                      { class: "probe__compare" },
                      h("p", { class: "probe__how" }, t("pip_fp_how"), " ", h("code", null, "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub")),
                      h("div", { class: "field" }, h("label", { class: "field__label", for: pasteInput.id }, t("node_fp_paste")), pasteInput),
                      h("p", { class: () => ["probe__match", pasted().trim() && (sameFingerprint(pasted(), fp.raw) ? "is-ok" : "is-ko")], role: "status" }, () => (pasted().trim() ? (sameFingerprint(pasted(), fp.raw) ? t("node_fp_match") : t("node_fp_mismatch")) : ""))
                    )
              )
            : callout({ tone: "fault", title: t("pip_unreachable"), body: r.error || t("pip_unreachable_d") }),
          r.trusted && r.error ? callout({ tone: "fault", title: t("pip_check_failed"), body: r.error }) : "",
          r.check
            ? h(
                "div",
                { class: "pip-checks" },
                h("p", { class: ["pip-checks__sum", r.check.ok ? "is-ok" : "is-ko"] }, icon(r.check.ok ? "circle-check" : "circle-x", { size: 18 }), r.check.ok ? t("pip_check_ok") : t("pip_check_ko")),
                h(
                  "ul",
                  { class: "probe__checks" },
                  checks.map((c) =>
                    h(
                      "li",
                      { class: ["probe__check", c.ok ? "is-ok" : c.level === "error" ? "is-ko" : "is-warn"] },
                      icon(c.ok ? "circle-check" : c.level === "error" ? "circle-x" : "triangle-alert", { size: 18 }),
                      h("span", { class: "probe__label" }, CHECK_LABEL[c.id] ? t(CHECK_LABEL[c.id]!) : c.id.replace(/_/g, " ")),
                      h("span", { class: "probe__detail" }, c.detail)
                    )
                  )
                )
              )
            : "",
          installBlock(env, e)
        )
      );
    });
    const canTrust = computed(() => {
      const r = res();
      if (!r || running() || r.trusted || !r.fingerprint) return false;
      const v = pasted().trim();
      return !v || sameFingerprint(v, r.fingerprint);
    });
    const trust = async () => {
      const r = res.peek();
      if (!r?.fingerprint) return;
      trusting.set(true);
      try {
        await api("/api/edges/" + e.id + "/trust", { method: "POST", body: { fingerprint: r.fingerprint } });
        toast.ok(t("pip_trusted", { name: e.name }));
        logActivity(t("pip_trusted", { name: e.name }));
        e = { ...e, active: 1 };
        await env.reload();
        await run();
      } catch (x) {
        toast.error(t("pip_trust_failed", { name: e.name }), errorText(x));
      } finally {
        trusting.set(false);
      }
    };
    const d = openDialog({
      title: t("pip_test_title", { name: e.name }),
      description: t("pip_test_d"),
      body,
      size: "lg",
      dismissable: () => !trusting(),
      actions: (close) => [
        button({ label: t("close"), onClick: () => close("") }),
        button({ label: t("pip_test_again"), icon: "refresh-cw", busy: running, onClick: () => void run() }),
        button({ label: () => (res()?.trusted ? t("pip_fp_trusted_btn") : t("pip_trust")), icon: "key-round", variant: "primary", busy: trusting, disabled: () => !canTrust(), onClick: () => void trust() }),
      ],
    });
    void run();
    return d;
  });
}
