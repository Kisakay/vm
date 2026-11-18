/**
 * Management tabs of the VM screen: disks (grow, admin) and settings -
 * resources and autostart, identity (rename, description), owner and
 * backup quota, live migration, the libvirt XML, reinstall and delete.
 * Readers and owners see the read-only parts.
 */
import { h, uniqueId } from "../../core/dom.js";
import { signal, effect } from "../../core/signal.js";
import type { Scope } from "../../core/scope.js";
import { t, fmt } from "../../core/i18n.js";
import { api, isStale } from "../../core/api.js";
import { resource } from "../../core/resource.js";
import { vmStateKind } from "../../core/inventory.js";
import { navigate, hrefOf } from "../../core/router.js";
import { validName, validEmail } from "../../core/validate.js";
import type { Edge, PublicIp, PublicIpAssignment, UserAccount } from "../../core/types.js";
import { button, linkButton, selectField, textField, textareaField, switchField, form, section, skeleton, callout, emptyState, facts, codeBlock, bargraph, confirmDialog, toast, FieldError, type Field } from "../../ui/index.js";
import { logActivity } from "../../actions.js";
import { refreshInventory } from "../../store.js";
import { parseMemMiB, memInput, parseDiskBytes, diskInput, validMigrateDest } from "./vm-model.js";
import { reinstallVm, deleteVm, type VmCtx } from "./vm-ctx.js";
import { freeIpsForNode } from "./pubip-model.js";
import { releasePublicIp } from "./pubip-release.js";

const isOff = (c: VmCtx) => {
  const k = vmStateKind(c.vm()?.state);
  return k === "off" || k === "crash";
};

// ------------------------------------------------------------------- disks

interface FileDisk {
  target: string;
  source: string;
  virtualBytes: number;
  diskBytes: number;
}

export function disksTab(c: VmCtx, scope: Scope): Node {
  const disks = resource(scope, (signal) => api<{ disks: FileDisk[] }>(c.path("/disks"), { signal }));

  const growRow = (d: FileDisk): HTMLElement => {
    const size = textField({ label: t("vm_disk_new_size", { target: d.target }), mono: true, placeholder: fmt.num(Math.ceil(d.virtualBytes / 1024 ** 3) + 10) + "G", hint: t("vm_disk_new_size_hint", { size: fmt.bytes(d.virtualBytes, 0) }), required: true, disabled: () => !isOff(c) });
    const f = form({
      label: t("vm_disk_grow_named", { target: d.target }),
      class: "vm-inline-form",
      fields: [size],
      validate: () => {
        const b = parseDiskBytes(size.value());
        if (b === null) return [[size, t("vm_disk_bad_size")]];
        if (b <= d.virtualBytes) return [[size, t("vm_disk_too_small", { size: fmt.bytes(d.virtualBytes, 0) })]];
        return [];
      },
      submit: async () => {
        const norm = diskInput(size.value());
        const ok = await confirmDialog({ title: t("vm_cf_grow_t", { target: d.target, size: norm }), body: t("vm_cf_grow_d"), confirmLabel: t("vm_disk_grow") });
        if (!ok) return;
        try {
          const j = await api<{ message?: string }>(c.path("/disks/resize"), { method: "POST", body: { target: d.target, size: norm } });
          toast.ok(t("vm_disk_grown", { target: d.target, size: norm }), t("vm_disk_grown_d"));
          logActivity(t("vm_disk_grown", { target: d.target, size: norm }) + " - " + c.name + (j.message ? " (" + j.message + ")" : ""));
          size.set("");
          await disks.reload({ quiet: true });
        } catch (e) {
          c.fail(t("vm_disk_grow_failed", { target: d.target }), e);
        }
      },
      actions: (busy) => [button({ label: t("vm_disk_grow"), icon: "hard-drive", type: "submit", busy, disabled: () => !isOff(c) })],
    });
    const used = d.virtualBytes > 0 ? (d.diskBytes / d.virtualBytes) * 100 : null;
    return h(
      "div",
      { class: "vm-disk" },
      h(
        "div",
        { class: "vm-disk__id" },
        h("span", { class: "vm-disk__target mono" }, d.target),
        h("span", { class: "vm-disk__src mono" }, d.source),
        bargraph({ label: t("vm_disk_alloc"), value: () => used, readout: () => fmt.bytesPair(d.diskBytes, d.virtualBytes), valueText: () => t("vm_disk_alloc_text", { used: fmt.bytes(d.diskBytes), size: fmt.bytes(d.virtualBytes) }) })
      ),
      f.el
    );
  };

  const body = h("div", { class: "vm-disks" });
  effect(() => {
    if (disks.loading()) return void body.replaceChildren(skeleton("lines", 3));
    if (disks.error() && !disks.data())
      return void body.replaceChildren(callout({ tone: "fault", title: t("vm_disk_load_failed"), body: disks.error()!, action: button({ label: t("retry"), size: "sm", onClick: () => void disks.reload() }) }));
    const list = disks.data()?.disks ?? [];
    body.replaceChildren(...(list.length ? list.map(growRow) : [emptyState({ icon: "hard-drive", title: t("vm_disk_none"), body: t("vm_disk_none_d") })]));
  });
  const offNote = h("div", { hidden: () => isOff(c) }, callout({ tone: "info", title: t("vm_disk_need_off"), body: t("vm_disk_need_off_d") }));
  return h("div", { class: "vm-tab" }, section({ title: t("vm_disks"), description: t("vm_disks_d") }, offNote, body));
}

// ---------------------------------------------------------------- settings

export function settingsTab(c: VmCtx, scope: Scope): Node {
  const parts: Array<HTMLElement | null> = [resources(c), publicIpSection(c, scope)];
  if (c.admin) parts.push(identity(c), ownership(c, scope), migration(c));
  parts.push(definition(c, scope));
  if (c.operate) parts.push(danger(c));
  return h("div", { class: "vm-tab" }, parts);
}

function resources(c: VmCtx): HTMLElement {
  const v0 = c.vm()!;
  if (!c.admin) {
    const box = h("div");
    effect(() => {
      const v = c.vm();
      if (v)
        box.replaceChildren(
          facts([
            [t("vm_f_cpu"), t("unit_vcpu", { n: v.cpu })],
            [t("vm_f_mem"), fmt.bytes(v.maxMemKiB * 1024)],
            [t("vm_f_autostart"), v.autostart ? t("vm_yes") : t("vm_no")],
          ])
        );
    });
    return section({ title: t("vm_res") }, box);
  }
  const cpu = textField({ label: t("vm_res_cpu"), type: "number", value: String(v0.cpu), required: true, mono: true, attrs: { min: "1", max: "64", inputmode: "numeric" } });
  const mem = textField({ label: t("vm_res_mem"), value: memInput(v0.maxMemKiB), required: true, mono: true, hint: t("vm_res_mem_hint") });
  const f = form({
    label: t("vm_res"),
    class: "vm-form-row",
    fields: [cpu, mem],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      const n = Number(cpu.value());
      if (!(Number.isInteger(n) && n >= 1 && n <= 64)) out.push([cpu, t("vm_res_bad_cpu")]);
      if (parseMemMiB(mem.value()) === null) out.push([mem, t("vm_res_bad_mem")]);
      return out;
    },
    submit: async () => {
      const v = c.vm();
      if (!v) return;
      const body: { cpu?: number; memory?: string } = {};
      const n = Number(cpu.value());
      const mib = parseMemMiB(mem.value())!;
      if (n !== v.cpu) body.cpu = n;
      if (mib !== Math.round(v.maxMemKiB / 1024)) body.memory = mib + "M";
      if (!Object.keys(body).length) return void toast.info(t("vm_res_same"));
      let j: { message?: string; warnings?: string[]; ok?: boolean };
      try {
        j = await api(c.path("/config"), { method: "POST", body });
      } catch (e) {
        c.fail(t("vm_res_failed", { name: c.name }), e);
        return;
      }
      if (j.warnings?.length) toast.error(t("vm_res_partial", { name: c.name }), j.warnings.join(" · "));
      else toast.ok(t("vm_res_saved", { name: c.name }), j.message);
      logActivity(t("vm_res_saved", { name: c.name }) + (j.message ? " - " + j.message : ""));
      c.refresh();
    },
    actions: (busy) => [button({ label: t("vm_res_apply"), type: "submit", icon: "check", busy })],
  });
  const autoBusy = signal(false);
  const auto = switchField({
    label: t("vm_res_autostart"),
    hint: t("vm_res_autostart_d"),
    checked: () => !!c.vm()?.autostart,
    disabled: () => autoBusy(),
    onChange: async (on) => {
      autoBusy.set(true);
      try {
        await api(c.path("/action"), { method: "POST", body: { action: on ? "autostart" : "noautostart" } });
        toast.ok(on ? t("vm_autostart_set", { name: c.name }) : t("vm_autostart_unset", { name: c.name }));
        logActivity(on ? t("vm_autostart_set", { name: c.name }) : t("vm_autostart_unset", { name: c.name }));
        await refreshInventory().catch(() => {});
      } catch (e) {
        c.fail(t("toast_action_failed", { name: c.name }), e);
      } finally {
        autoBusy.set(false);
      }
    },
  });
  const running = h("div", { hidden: () => isOff(c) }, callout({ tone: "info", title: t("vm_res_next_boot"), body: t("vm_res_next_boot_d") }));
  return section({ title: t("vm_res"), description: t("vm_res_d") }, running, f.el, h("div", { class: "vm-narrow" }, auto));
}

function identity(c: VmCtx): HTMLElement {
  const v0 = c.vm()!;
  const nameF = textField({ label: t("vm_id_name"), value: c.name, mono: true, maxlength: 63, required: true, hint: t("vm_id_name_hint") });
  const rename = form({
    label: t("vm_id_rename"),
    class: "vm-inline-form",
    fields: [nameF],
    validate: () => (validName(nameF.value().trim()) ? [] : [[nameF, t("vm_id_bad_name")]]),
    submit: async () => {
      const next = nameF.value().trim();
      if (next === c.name) return;
      try {
        await api(c.path("/rename"), { method: "PUT", body: { display: next } });
      } catch (e) {
        throw new FieldError(nameF, (e as Error).message);
      }
      toast.ok(t("vm_renamed", { from: c.name, name: next }));
      logActivity(t("vm_renamed", { from: c.name, name: next }));
      await refreshInventory().catch(() => {});
      if (c.scope.alive) navigate(hrefOf("/vm/:name", { name: next }) + "?tab=settings");
    },
    actions: (busy) => [button({ label: t("vm_id_rename"), type: "submit", busy })],
  });
  const desc = textareaField({ label: t("vm_id_desc"), value: v0.description ?? "", rows: 3, maxlength: 280, hint: t("vm_id_desc_hint") });
  const meta = form({
    label: t("vm_id_desc"),
    fields: [desc],
    submit: async () => {
      try {
        await api(c.path("/meta"), { method: "PUT", body: { description: desc.value() } });
      } catch (e) {
        throw new FieldError(desc, (e as Error).message);
      }
      toast.ok(t("vm_desc_saved", { name: c.name }));
      logActivity(t("vm_desc_saved", { name: c.name }));
      c.refresh();
    },
    actions: (busy) => [button({ label: t("vm_id_desc_save"), type: "submit", busy })],
  });
  const expiry = h("p", { class: "vm-hint", hidden: () => !c.vm()?.expiresAt }, () => (c.vm()?.expiresAt ? t("vm_id_expiry", { date: fmt.date(c.vm()!.expiresAt) }) : ""));
  return section({ title: t("vm_id"), description: t("vm_id_d") }, rename.el, meta.el, expiry);
}

function ownership(c: VmCtx, scope: Scope): HTMLElement {
  const v0 = c.vm()!;
  const listId = uniqueId("vm-owners");
  const owners = h("datalist", { id: listId });
  api<{ users: UserAccount[] }>("/api/users", { signal: scope.signal })
    .then((j) => {
      if (scope.alive) owners.replaceChildren(...(j.users || []).filter((u) => u.active && u.role === "user").map((u) => h("option", { value: u.email })));
    })
    .catch((e) => void (isStale(e) || 0));
  const owner = textField({ label: t("vm_own_owner"), type: "email", value: v0.owner ?? "", mono: true, placeholder: t("vm_own_owner_ph"), hint: t("vm_own_owner_hint"), attrs: { list: listId, autocomplete: "off" } });
  const quota = textField({ label: t("vm_own_quota"), type: "number", value: typeof v0.quota === "number" ? String(v0.quota) : "", mono: true, hint: t("vm_own_quota_hint"), attrs: { min: "0", max: "100", inputmode: "numeric" } });
  const f = form({
    label: t("vm_own"),
    class: "vm-form-row",
    fields: [owner, quota],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      const o = owner.value().trim();
      if (o && !validEmail(o)) out.push([owner, t("form_email_invalid")]);
      const q = quota.value().trim();
      if (q && !(Number.isInteger(Number(q)) && Number(q) >= 0 && Number(q) <= 100)) out.push([quota, t("vm_own_bad_quota")]);
      return out;
    },
    submit: async () => {
      const v = c.vm();
      if (!v) return;
      const o = owner.value().trim();
      const q = quota.value().trim();
      let changed = false;
      if (o.toLowerCase() !== (v.owner ?? "").toLowerCase()) {
        try {
          await api(c.path("/owner"), { method: "PUT", body: { owner: o || null } });
        } catch (e) {
          throw new FieldError(owner, (e as Error).message);
        }
        changed = true;
        const msg = o ? t("vm_own_assigned", { name: c.name, email: o }) : t("vm_own_released", { name: c.name });
        toast.ok(msg);
        logActivity(msg);
      }
      if (q && Number(q) !== v.quota) {
        try {
          await api(c.path("/quota"), { method: "PUT", body: { max: Number(q) } });
        } catch (e) {
          throw new FieldError(quota, (e as Error).message);
        }
        changed = true;
        toast.ok(t("vm_own_quota_saved", { name: c.name, n: q }));
        logActivity(t("vm_own_quota_saved", { name: c.name, n: q }));
      }
      if (!changed) toast.info(t("vm_res_same"));
      c.refresh();
    },
    actions: (busy) => [button({ label: t("vm_own_save"), type: "submit", busy })],
  });
  return section({ title: t("vm_own"), description: t("vm_own_d") }, owners, f.el);
}

// ------------------------------------------------------------- public IP

/**
 * Public IP relayed by an edge: owners and readers see it when there is
 * one; admins assign a free address of an edge serving this node (option:
 * dedicated - only the public IP remains) or release it.
 */
function publicIpSection(c: VmCtx, scope: Scope): HTMLElement | null {
  if (!c.admin) {
    const box = section({ title: t("pip_vm_title"), description: t("pip_vm_d_user") });
    const facts0 = h("div");
    box.append(facts0);
    effect(() => {
      const p = c.vm()?.publicIp;
      box.hidden = !p;
      facts0.replaceChildren(p ? facts([[t("pip_vm_address"), h("code", { class: "pip-copyable" }, p.address)], [t("pip_vm_internal"), h("code", null, p.internal ?? "—")]]) : "");
    });
    return box;
  }
  type Data = { mine: PublicIp | null; free: PublicIp[]; edges: Edge[] };
  const data = resource(scope, async (signal): Promise<Data> => {
    const [mine, all, edges] = await Promise.all([
      api<{ publicIp: PublicIp | null }>(c.path("/public-ip"), { signal }),
      api<{ publicIps: PublicIp[] }>("/api/public-ips", { signal }),
      api<{ edges: Edge[] }>("/api/edges", { signal }),
    ]);
    return { mine: mine.publicIp, free: freeIpsForNode(all.publicIps, edges.edges, c.hv), edges: edges.edges };
  });
  const reload = async () => {
    await data.reload({ quiet: true });
    await refreshInventory().catch(() => {});
  };
  const box = h("div");
  effect(() => {
    if (data.loading() && !data.data()) return void box.replaceChildren(skeleton("lines", 2));
    if (data.error() && !data.data()) return void box.replaceChildren(callout({ tone: "fault", title: t("pip_vm_failed"), body: data.error()! }));
    const d = data.data()!;
    if (d.mine) {
      const ip = d.mine;
      const edge = d.edges.find((e) => e.id === ip.edgeId);
      box.replaceChildren(
        facts([
          [t("pip_vm_address"), h("code", null, ip.address)],
          [t("pip_vm_internal"), h("code", null, ip.internal ?? "—")],
          [t("pip_vm_edge"), edge ? edge.name + " - " + edge.network : (ip.edgeName ?? "—")],
          [t("pip_vm_mac"), h("code", null, ip.mac ?? "—")],
          [t("pip_vm_mode"), ip.dedicated ? t("pip_vm_dedicated") : t("pip_vm_shared")],
        ]),
        h("div", { class: "vm-row pip-vm-row" }, button({ label: t("pip_release_named", { ip: ip.address }), variant: "danger", onClick: () => void releasePublicIp(ip.address, c.name, reload) }), linkButton({ label: t("pip_vm_manage"), href: "#/public-ips", variant: "ghost", icon: "globe" }))
      );
      return;
    }
    if (!d.free.length) {
      box.replaceChildren(callout({ tone: "info", title: t("pip_vm_none"), body: t("pip_vm_none_d", { node: c.hv }), action: linkButton({ label: t("pip_vm_manage"), href: "#/public-ips", size: "sm", icon: "globe" }) }));
      return;
    }
    box.replaceChildren(assignForm(c, d.free, d.edges, reload));
  });
  return section({ title: t("pip_vm_title"), description: t("pip_vm_d") }, box);
}

function assignForm(c: VmCtx, free: PublicIp[], edges: Edge[], reload: () => Promise<void>): HTMLElement {
  const pick = selectField({
    label: t("pip_vm_pick"),
    required: true,
    value: free[0]?.address ?? "",
    options: free.map((i) => {
      const e = edges.find((x) => x.id === i.edgeId);
      return { value: i.address, label: i.address + (i.label ? " - " + i.label : "") + (e ? " (" + e.name + ")" : "") };
    }),
  });
  const dedicated = signal(false);
  const f = form({
    label: t("pip_vm_title"),
    class: "vm-inline-form",
    fields: [pick],
    extra: [switchField({ label: t("pip_f_dedicated"), hint: t("pip_f_dedicated_hint"), checked: dedicated, onChange: (v) => dedicated.set(v) })],
    submit: async () => {
      const address = pick.value();
      const ok = await confirmDialog({ title: t("pip_cf_assign_t", { ip: address, name: c.name }), body: dedicated.peek() ? t("pip_cf_assign_dedicated_d") : t("pip_cf_assign_d"), confirmLabel: t("pip_assign") });
      if (!ok) return;
      try {
        const j = await api<{ assignment: PublicIpAssignment }>(c.path("/public-ip"), { method: "POST", body: { address, dedicated: dedicated.peek() } });
        const a = j.assignment;
        toast.ok(t("pip_assigned", { ip: address, name: c.name, internal: a.internal }), a.warnings.length ? a.warnings.join(" · ") : undefined);
        logActivity(t("pip_assigned", { ip: address, name: c.name, internal: a.internal }));
      } catch (e) {
        c.fail(t("pip_assign_failed", { ip: address, name: c.name }), e);
      }
      await reload();
    },
    actions: (busy) => [button({ label: t("pip_assign"), icon: "globe", type: "submit", variant: "primary", busy })],
  });
  return f.el;
}

function migration(c: VmCtx): HTMLElement {
  const dest = textField({ label: t("vm_mig_dest"), mono: true, required: true, placeholder: "qemu+ssh://root@node-2/system", hint: t("vm_mig_dest_hint"), maxlength: 256 });
  const f = form({
    label: t("vm_mig"),
    class: "vm-inline-form",
    fields: [dest],
    validate: () => (validMigrateDest(dest.value().trim()) ? [] : [[dest, t("vm_mig_bad_dest")]]),
    submit: async () => {
      const d = dest.value().trim();
      const ok = await confirmDialog({ title: t("vm_cf_mig_t", { name: c.name }), body: t("vm_cf_mig_d", { dest: d }), confirmLabel: t("vm_mig_go") });
      if (!ok) return;
      try {
        const j = await api<{ job: string }>(c.path("/migrate"), { method: "POST", body: { dest: d } });
        c.jobs.track("migrate", j.job, d);
        toast.info(t("vm_mig_started", { name: c.name }), t("vm_job_follow"));
        logActivity(t("vm_mig_started", { name: c.name }) + " - " + d);
      } catch (e) {
        c.fail(t("vm_mig_failed", { name: c.name }), e);
      }
    },
    actions: (busy) => [button({ label: t("vm_mig_go"), icon: "rocket", type: "submit", busy, disabled: () => c.jobs.list().some((j) => j.kind === "migrate") })],
  });
  return section({ title: t("vm_mig"), description: t("vm_mig_d") }, f.el);
}

function definition(c: VmCtx, scope: Scope): HTMLElement {
  const xml = resource(scope, (signal) => api<{ xml: string }>(c.path("/xml"), { signal }), { lazy: true });
  const shown = signal(false);
  const box = h("div");
  effect(() => {
    if (!shown()) return void box.replaceChildren();
    if (xml.loading()) return void box.replaceChildren(skeleton("lines", 6));
    if (xml.error() && !xml.data()) return void box.replaceChildren(callout({ tone: "fault", title: t("vm_xml_failed"), body: xml.error()! }));
    box.replaceChildren(codeBlock(xml.data()?.xml ?? "", { label: c.name + ".xml" }));
  });
  const download = async () => {
    try {
      const j = xml.data() ?? (await api<{ xml: string }>(c.path("/xml"), { signal: scope.signal }));
      const url = URL.createObjectURL(new Blob([j.xml], { type: "application/xml" }));
      const a = h("a", { href: url, download: c.name + ".xml" });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast.ok(t("vm_xml_saved"), c.name + ".xml");
    } catch (e) {
      if (!isStale(e)) c.fail(t("vm_xml_failed"), e);
    }
  };
  const toggle = button({
    label: () => (shown() ? t("vm_xml_hide") : t("vm_xml_show")),
    icon: "eye",
    attrs: { "aria-expanded": () => (shown() ? "true" : "false") },
    onClick: () => {
      shown.set(!shown.peek());
      if (shown.peek() && !xml.data()) void xml.reload();
    },
  });
  return section({ title: t("vm_xml"), description: t("vm_xml_d") }, h("div", { class: "vm-row" }, toggle, button({ label: t("vm_xml_download"), icon: "download", onClick: () => void download() })), box);
}

function danger(c: VmCtx): HTMLElement {
  const rows: Node[] = [
    h(
      "div",
      { class: "vm-danger__row" },
      h("div", null, h("p", { class: "vm-danger__title" }, t("vm_act_reinstall")), h("p", { class: "vm-hint" }, t("vm_reinstall_d"))),
      button({ label: t("vm_act_reinstall"), icon: "refresh-cw", variant: "danger", onClick: () => void reinstallVm(c) })
    ),
  ];
  if (c.admin)
    rows.push(
      h(
        "div",
        { class: "vm-danger__row" },
        h("div", null, h("p", { class: "vm-danger__title" }, t("act_delete_named", { name: c.name })), h("p", { class: "vm-hint" }, t("cf_delete_d"))),
        button({ label: t("act_delete_named", { name: c.name }), icon: "trash-2", variant: "danger", onClick: () => void deleteVm(c) })
      )
    );
  return section({ title: t("vm_danger"), class: "vm-danger" }, ...rows);
}
