/**
 * VM path of the create wizard: General (name, description, expiry, owner
 * + quota) → Resources (delegation, CPU / RAM / disk with node capacity,
 * storage pool) → System (ISO with rescan, manual path and upload, or a
 * cloud image + cloud-init account; nothing when delegated). POST /api/vms.
 */
import { h } from "../../core/dom.js";
import { signal, computed, effect, untrack } from "../../core/signal.js";
import { t, tn, fmt } from "../../core/i18n.js";
import { api, endpoints, errorText, isStale, withNode } from "../../core/api.js";
import { sshKeyLines } from "../../core/validate.js";
import type { Edge, IsoFile, PoolInfo, PublicIp, VirtNet } from "../../core/types.js";
import { button, iconButton, linkButton, textField, textareaField, selectField, checkbox, switchField, segmented, callout, facts, fileDrop, bargraph, led, toast } from "../../ui/index.js";
import { rangeField } from "../../ui/range.js";
import { bearer, node } from "../../store.js";
import { logActivity } from "../../actions.js";
import { newVmDraft, validateVmGeneral, validateVmResources, validateVmSystem, vmBody, cloudHostname, mergeKeys, nodeCaps, sliderMax, over, CLOUD_DISTROS, type VmDraft, type VmMethod, type Problems } from "./create-model.js";
import { applyProblems, accountLabel, accountKeys, StepError, type WizardCtx, type StepPanel } from "./create-common.js";

export interface VmCreated {
  name: string;
  pending: boolean;
  message: string;
  setupUrl: string | null;
  mailed: boolean;
}

export interface VmPath {
  general: StepPanel;
  resources: StepPanel;
  system: StepPanel;
  submit(): Promise<VmCreated>;
}

const DISTRO_LABEL: Record<(typeof CLOUD_DISTROS)[number], string> = { "debian-13": "Debian 13", "ubuntu-24.04": "Ubuntu 24.04 LTS" };
const GIB = 1073741824;

interface CloudList {
  pool?: string;
  images?: Array<{ id: string; label: string; present: boolean }>;
  downloads?: Array<{ id: string; received: number; total: number; done: boolean; ok: boolean; error: string }>;
}

const isoName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

export function vmPath(w: WizardCtx, preset: string): VmPath {
  const d0 = newVmDraft(preset);

  // --------------------------------------------------------------- general
  const name = textField({ label: t("create_name"), required: true, mono: true, maxlength: 63, autocomplete: "off", placeholder: "web-prod", hint: t("create_name_hint") });
  const desc = textField({ label: t("create_desc"), maxlength: 280, placeholder: t("create_desc_ph") });
  const exp = textField({ label: t("create_expires"), mono: true, hint: t("create_vm_expires_hint"), attrs: { type: "date" } });
  const ownerId = signal("");
  const owner = selectField({
    label: t("create_owner"),
    required: true,
    hint: t("create_vm_owner_hint"),
    options: () => [{ value: "", label: w.users() === null ? t("loading") : t("create_owner_pick") }, ...(w.users() ?? []).map((u) => ({ value: u.id, label: accountLabel(u) }))],
    onChange: (v) => (ownerId.set(v), w.touch()),
  });
  const quota = textField({ label: t("create_quota"), mono: true, inputmode: "numeric", maxlength: 3, placeholder: "3", hint: t("create_quota_hint"), disabled: () => !ownerId(), autocomplete: "off" });
  const noUsers = h("div", { hidden: () => !(w.users() && !w.users()!.length) }, callout({ tone: "warn", title: t("create_no_accounts"), body: t("create_no_accounts_d"), action: linkButton({ label: t("create_add_account"), href: "#/accounts", icon: "users" }) }));
  const usersErr = h("div");
  effect(() => usersErr.replaceChildren(w.usersError() ? callout({ tone: "fault", title: t("create_users_failed"), body: w.usersError()! }) : ""));

  // ------------------------------------------------------------- resources
  const delegate = signal(false);
  const cpu = signal(d0.cpu);
  const mem = signal(d0.mem);
  const disk = signal(d0.disk);
  effect(() => {
    delegate();
    cpu();
    mem();
    disk();
    w.touch();
  });
  const pools = signal<PoolInfo[]>([]);
  const pool = signal("");
  api<{ pools?: PoolInfo[]; defaultPool?: string }>("/api/pools", { signal: w.scope.signal })
    .then((j) => {
      const list = (j.pools || []).filter((p) => /active/i.test(p.state));
      pools.set(list);
      const def = j.defaultPool || "";
      pool.set(list.some((p) => p.name === def) ? def : (list[0]?.name ?? ""));
    })
    .catch(() => {
      /* the server picks its default pool */
    });
  const poolSel = selectField({ label: t("create_pool"), hint: t("create_pool_hint"), options: () => pools().map((p) => ({ value: p.name, label: p.name + (p.usage ? " - " + t("create_pool_free", { size: fmt.bytes(p.usage.available, 0) }) : "") })), onChange: (v) => pool.set(v) });
  effect(() => {
    if (pool()) poolSel.set(pool());
  });
  const caps = computed(() => nodeCaps(w.host(), pools().find((p) => p.name === pool()) ?? null));
  // Network of the NIC: `default`, or an edge network for a VM that will
  // get a public IP (#/public-ips assigns it afterwards).
  const nets = signal<VirtNet[]>([]);
  const network = signal("default");
  api<{ networks?: VirtNet[] }>("/api/networks", { signal: w.scope.signal })
    .then((j) => nets.set((j.networks || []).filter((n) => n.state === "active" && n.name !== "default")))
    .catch(() => {
      /* default network only */
    });
  // Edges and public IPs (admin lists): a delegated VM on an edge network
  // gets its public IP reserved with it, so the owner installs online.
  const edges = signal<Edge[]>([]);
  const ips = signal<PublicIp[]>([]);
  api<{ edges?: Edge[] }>("/api/edges", { signal: w.scope.signal })
    .then((j) => edges.set((j.edges || []).filter((e) => e.active === 1)))
    .catch(() => {
      /* not an admin, or no edge */
    });
  api<{ publicIps?: PublicIp[] }>("/api/public-ips", { signal: w.scope.signal })
    .then((j) => ips.set(j.publicIps || []))
    .catch(() => {
      /* not an admin */
    });
  const edgeNets = computed(() => edges().map((e) => e.network));
  const edgeOf = computed(() => edges().find((e) => e.network === network()) ?? null);
  const freeIps = computed(() => {
    const e = edgeOf();
    return e ? ips().filter((i) => !i.vm && i.edgeId === e.id) : [];
  });
  const publicIp = signal("");
  const dedicated = signal(true);
  const netSel = selectField({ label: t("create_network"), hint: t("create_network_hint"), value: "default", options: () => [{ value: "default", label: "default" }, ...nets().map((n) => ({ value: n.name, label: n.name }))], onChange: (v) => (network.set(v), publicIp.set(""), ipSel.setError(null), w.touch()) });
  const ipSel = selectField({
    label: t("create_public_ip"),
    hint: () => (freeIps().length ? t("create_public_ip_hint") : t("create_public_ip_none")),
    value: "",
    options: () => [{ value: "", label: t("create_public_ip_pick") }, ...freeIps().map((i) => ({ value: i.address, label: i.address + (i.label ? " — " + i.label : "") }))],
    onChange: (v) => (publicIp.set(v), ipSel.setError(null), w.touch()),
  });
  const ipBox = h(
    "div",
    { class: "cw-grid", hidden: () => !delegate() || !edgeOf() },
    ipSel.el,
    switchField({ label: t("create_public_ip_dedicated"), hint: t("create_public_ip_dedicated_hint"), checked: dedicated, onChange: (v) => (dedicated.set(v), w.touch()) })
  );

  // ---------------------------------------------------------------- system
  const method = signal<VmMethod>("iso");
  effect(() => {
    method();
    w.touch();
  });

  // ISO
  const isos = signal<IsoFile[] | null>(null);
  const loadIsos = async (announce = false) => {
    try {
      const j = await endpoints.isos(w.scope.signal);
      isos.set(j.isos || []);
      if (announce) toast.info(tn((j.isos || []).length, "create_iso_found_one", "create_iso_found_many"));
    } catch (e) {
      if (!isStale(e)) {
        isos.set(isos.peek() ?? []);
        toast.error(t("create_iso_failed"), errorText(e));
      }
    }
  };
  void loadIsos();
  const isoPick = selectField({
    label: t("create_iso"),
    options: () => [
      { value: "", label: isos() === null ? t("loading") : isos()!.length ? t("create_iso_pick") : t("create_iso_none") },
      ...(isos() ?? []).map((f) => ({ value: f.path, label: (f.distro?.label ? f.distro.label + (f.distro.version ? " " + f.distro.version : "") + " - " : "") + isoName(f.path) + " (" + fmt.bytes(f.size, 1) + ")" })),
    ],
    onChange: () => w.touch(),
  });
  const isoManual = textField({ label: t("create_iso_manual"), mono: true, placeholder: "/var/lib/libvirt/images/debian.iso", hint: t("create_iso_manual_hint"), autocomplete: "off" });
  /** Selected ISO path, kept while the list reloads (preset, upload). */
  const sel = signal(preset);
  let presetPlaced = !preset;
  effect(() => {
    const list = isos();
    if (!list) return;
    if (sel.peek()) isoPick.set(sel.peek());
    // a preset outside the node's ISO directories goes to the manual path
    if (!presetPlaced) {
      presetPlaced = true;
      if (!list.some((f) => f.path === preset)) untrack(() => isoManual.set(preset));
    }
  });
  isoPick.input.addEventListener("change", () => sel.set(isoPick.value()));
  const rescan = iconButton({ icon: "refresh-cw", label: t("create_iso_rescan"), onClick: () => void loadIsos(true) });

  // Upload shortcut (streamed to the node's ISO directory, like #/isos).
  const up = signal<{ name: string; pct: number | null } | null>(null);
  let xhr: XMLHttpRequest | null = null;
  w.scope.add(() => xhr?.abort());
  const upload = (files: File[]) => {
    const f = files[0];
    if (!f) return;
    if (!/\.iso$/i.test(f.name)) {
      toast.error(t("create_upload_bad"), t("create_upload_bad_d"));
      return;
    }
    xhr?.abort();
    const x = new XMLHttpRequest();
    xhr = x;
    up.set({ name: f.name, pct: 0 });
    x.open("POST", withNode("/api/isos/upload", node.peek()));
    x.setRequestHeader("Authorization", "Bearer " + bearer());
    x.setRequestHeader("X-Filename", encodeURIComponent(f.name));
    x.setRequestHeader("Content-Type", "application/octet-stream");
    x.upload.onprogress = (e) => e.lengthComputable && up.set({ name: f.name, pct: (e.loaded / e.total) * 100 });
    x.onload = () => {
      xhr = null;
      type UpRes = { ok?: boolean; path?: string; error?: string };
      let j: UpRes | null = null;
      try {
        j = JSON.parse(x.responseText) as UpRes;
      } catch {
        j = null;
      }
      up.set(null);
      if (x.status >= 200 && x.status < 300 && j?.ok && j.path) {
        toast.ok(t("create_upload_done", { name: f.name }));
        logActivity(t("create_upload_done", { name: f.name }));
        sel.set(j.path);
        isoPick.set(j.path);
        isoManual.set("");
        void loadIsos();
        w.touch();
      } else toast.error(t("create_upload_failed", { name: f.name }), j?.error || "HTTP " + x.status);
    };
    x.onerror = () => {
      xhr = null;
      up.set(null);
      toast.error(t("create_upload_failed", { name: f.name }), t("create_upload_neterr"));
    };
    x.onabort = () => {
      if (xhr === x) xhr = null;
      up.set(null);
    };
    x.send(f);
  };
  const upBox = h(
    "div",
    { class: "cw-upload" },
    h("div", { hidden: () => !!up() }, fileDrop({ label: t("create_upload"), hint: t("create_upload_hint"), accept: ".iso", onFiles: upload })),
    h(
      "div",
      { class: "cw-upload__run", hidden: () => !up() },
      h("p", { class: "cw-upload__name" }, () => t("create_upload_sending", { name: up()?.name ?? "" })),
      bargraph({ label: t("create_upload_progress"), value: () => up()?.pct ?? null, readout: () => (up()?.pct != null ? fmt.pct(up()!.pct!) : "—"), size: "lg", hotAt: 101 }),
      button({ label: t("create_upload_cancel"), icon: "x", size: "sm", variant: "ghost", onClick: () => xhr?.abort() })
    ),
    linkButton({ label: t("create_iso_library"), href: "#/isos", icon: "disc-3", variant: "ghost", size: "sm" })
  );
  const isoBox = h("div", { class: "cw-grid", hidden: () => method() !== "iso" }, h("div", { class: "cw-pick" }, isoPick.el, rescan), isoManual.el, upBox);

  // Cloud image
  const distro = selectField({ label: t("create_distro"), options: CLOUD_DISTROS.map((d) => ({ value: d, label: DISTRO_LABEL[d] })), value: d0.distro, onChange: () => (void checkBase(), w.touch()) });
  type Base = { st: "checking" } | { st: "ready"; pool: string } | { st: "missing" } | { st: "fetching"; pct: number | null } | { st: "error"; msg: string };
  const base = signal<Base>({ st: "checking" });
  let polling = false;
  const checkBase = async (): Promise<void> => {
    const want = distro.value();
    base.set({ st: "checking" });
    try {
      const j = await api<CloudList>("/api/cloud-images", { signal: w.scope.signal });
      if (distro.value() !== want) return;
      const img = (j.images || []).find((i) => i.id === want);
      base.set(img?.present ? { st: "ready", pool: String(j.pool ?? "") } : { st: "missing" });
    } catch (e) {
      if (!isStale(e) && distro.value() === want) base.set({ st: "error", msg: errorText(e) });
    }
  };
  const poll = async (job: string) => {
    if (polling) return;
    polling = true;
    const want = distro.value();
    try {
      for (let i = 0; i < 400 && w.scope.alive; i++) {
        await new Promise<void>((r) => w.scope.after(3000, r));
        if (!w.scope.alive || distro.value() !== want) return;
        try {
          const j = await api<CloudList>("/api/cloud-images", { signal: w.scope.signal });
          if ((j.images || []).find((x) => x.id === want)?.present) {
            await checkBase();
            toast.ok(t("create_base_ready_t", { name: DISTRO_LABEL[want as keyof typeof DISTRO_LABEL] ?? want }));
            return;
          }
          const dl = (j.downloads || []).find((x) => x.id === job);
          if (dl?.done && !dl.ok) {
            base.set({ st: "error", msg: dl.error || t("create_base_failed") });
            return;
          }
          base.set({ st: "fetching", pct: dl && dl.total > 0 ? (dl.received / dl.total) * 100 : null });
        } catch (e) {
          if (isStale(e)) return;
        }
      }
    } finally {
      polling = false;
    }
  };
  const fetchBase = async () => {
    try {
      base.set({ st: "fetching", pct: null });
      const j = await api<{ job?: string; cached?: boolean }>("/api/cloud-images/fetch", { method: "POST", body: { distro: distro.value() } });
      if (j.cached || !j.job) await checkBase();
      else void poll(j.job);
    } catch (e) {
      base.set({ st: "error", msg: errorText(e) });
      toast.error(t("create_base_failed"), errorText(e));
    }
  };
  const baseLine = h("div", { class: "cw-base", role: "status" });
  effect(() => {
    const b = base();
    const ledSt = b.st === "ready" ? "run" : b.st === "error" ? "fault" : b.st === "missing" ? "idle" : "busy";
    const text = b.st === "ready" ? t("create_base_ready", { pool: b.pool || "—" }) : b.st === "missing" ? t("create_base_missing") : b.st === "fetching" ? t("create_base_fetching") : b.st === "error" ? t("create_base_error", { msg: b.msg }) : t("create_base_checking");
    untrack(() =>
      baseLine.replaceChildren(
        h("p", { class: "cw-base__line" }, led(ledSt), h("span", null, text)),
        b.st === "fetching" ? bargraph({ label: t("create_base_progress"), value: () => b.pct, readout: () => (b.pct !== null ? fmt.pct(b.pct) : "…"), size: "md", hotAt: 101 }) : "",
        b.st === "missing" || b.st === "error" ? button({ label: t("create_base_fetch"), icon: "download", size: "sm", onClick: () => void fetchBase() }) : ""
      )
    );
  });
  const hostname = textField({ label: t("create_hostname"), mono: true, maxlength: 63, autocomplete: "off", hint: t("create_hostname_hint") });
  effect(() => {
    w.rev();
    (hostname.input as HTMLInputElement).placeholder = name.value().trim().toLowerCase() || "web-prod";
  });
  const username = textField({ label: t("create_username"), mono: true, maxlength: 32, autocomplete: "off", placeholder: "soren", hint: t("create_username_hint") });
  const keys = textareaField({ label: t("create_keys"), mono: true, rows: 4, placeholder: "ssh-ed25519 AAAA… you@laptop" });
  const keyAccount = selectField({ label: t("create_keys_account"), hideLabel: true, options: () => [{ value: "", label: t("create_keys_account") }, ...(w.users() ?? []).map((u) => ({ value: u.id, label: accountLabel(u) }))], class: "field--inline" });
  effect(() => {
    // default to the owner's keys
    if (ownerId() && !untrack(() => keyAccount.value())) keyAccount.set(ownerId());
  });
  const keysBusy = signal(false);
  const loadKeys = button({
    label: t("create_keys_load"),
    icon: "key-round",
    size: "sm",
    busy: keysBusy,
    onClick: async () => {
      const id = keyAccount.value();
      if (!id) {
        toast.error(t("create_keys_load"), t("create_keys_account_d"));
        keyAccount.focus();
        return;
      }
      keysBusy.set(true);
      try {
        const list = await accountKeys(id, w.scope.signal);
        keys.set(mergeKeys(keys.value(), list));
        w.touch();
        toast.ok(tn(list.length, "create_keys_loaded_one", "create_keys_loaded_many"));
      } catch (e) {
        if (!isStale(e)) toast.error(t("create_keys_failed"), errorText(e));
      } finally {
        keysBusy.set(false);
      }
    },
  });
  const pw1 = textField({ label: t("create_password"), type: "password", autocomplete: "new-password", maxlength: 72, hint: t("create_password_hint") });
  const pw2 = textField({ label: t("create_password2"), type: "password", autocomplete: "new-password", maxlength: 72 });
  const sudo = checkbox({ label: t("create_sudo"), checked: true });
  const cloudBox = h(
    "div",
    { class: "cw-grid", hidden: () => method() !== "cloud" },
    distro.el,
    baseLine,
    hostname.el,
    username.el,
    keys.el,
    h("div", { class: "cw-inline" }, keyAccount.el, loadKeys),
    pw1.el,
    pw2.el,
    sudo.el
  );
  effect(() => {
    if (method() === "cloud") untrack(() => base.peek().st === "checking" && void checkBase());
  });

  const draft = (): VmDraft => ({
    ...d0,
    name: name.value(),
    description: desc.value(),
    expiresAt: exp.value(),
    owner: owner.value(),
    quota: quota.value(),
    cpu: cpu.peek(),
    mem: mem.peek(),
    disk: disk.peek(),
    pool: pool.peek(),
    network: network.peek(),
    publicIp: delegate.peek() && edgeOf.peek() ? publicIp.peek() : "",
    dedicated: dedicated.peek(),
    delegate: delegate.peek(),
    method: method.peek(),
    iso: isoPick.value(),
    isoManual: isoManual.value(),
    distro: distro.value(),
    hostname: hostname.value(),
    username: username.value(),
    sshKeys: keys.value(),
    password: pw1.value(),
    password2: pw2.value(),
    sudo: sudo.value(),
  });

  const userIds = () => (w.users() ?? []).map((u) => u.id);
  const checkGeneral = () => applyProblems(validateVmGeneral(draft(), w.taken(), userIds()), { name, owner, quota }, ["name", "owner", "quota"]);
  const systemProblems = (): Problems => {
    const d = draft();
    const p = validateVmSystem(d);
    if (!d.delegate && d.method === "cloud" && !p.distro && base.peek().st !== "ready") p.distro = "base_missing";
    return p;
  };
  const checkResources = () => applyProblems(validateVmResources(draft(), edgeNets.peek()), { publicIp: ipSel }, ["publicIp"]);
  const checkSystem = () => applyProblems(systemProblems(), { iso: isoPick, distro, hostname, username, sshKeys: keys, password: pw1, password2: pw2 }, ["iso", "distro", "hostname", "username", "sshKeys", "password", "password2"]);

  // Recap (system step)
  const recap = h("div", { class: "cw-recap" });
  effect(() => {
    w.rev();
    const d = draft();
    const u = (w.users() ?? []).find((x) => x.id === d.owner);
    const sys = d.delegate
      ? t("create_recap_delegated")
      : d.method === "cloud"
        ? t("create_recap_cloud", { distro: DISTRO_LABEL[d.distro as keyof typeof DISTRO_LABEL] ?? d.distro, host: cloudHostname(d) || "—", user: d.username.trim() || "—" }) + " · " + tn(sshKeyLines(d.sshKeys).length, "create_keys_n_one", "create_keys_n_many")
        : d.isoManual.trim() || (d.iso ? isoName(d.iso) : "—");
    untrack(() =>
      recap.replaceChildren(
        h("h3", { class: "cw-recap__title" }, t("create_recap")),
        facts([
          [t("create_name"), h("code", { class: "mono" }, d.name.trim() || "—")],
          [t("create_vm_hw"), t("create_vm_hw_v", { cpu: d.cpu, mem: fmt.bytes(d.mem * GIB, 0), disk: fmt.bytes(d.disk * GIB, 0) }) + (d.pool ? " · " + d.pool : "") + (d.network !== "default" ? " · " + t("create_recap_network", { net: d.network }) + (d.publicIp ? " · " + d.publicIp : "") : "")],
          [t("create_owner"), u ? u.email : "—"],
          [t("create_system"), sys],
        ])
      )
    );
  });

  return {
    general: {
      el: h("div", { class: "cw-grid" }, usersErr, name.el, desc.el, exp.el, owner.el, noUsers, quota.el),
      check: checkGeneral,
    },
    resources: {
      el: h(
        "div",
        { class: "cw-grid" },
        switchField({ label: t("create_delegate"), hint: t("create_delegate_hint"), checked: delegate, onChange: (v) => delegate.set(v) }),
        rangeField({
          label: t("create_cpu"),
          min: 1,
          max: () => sliderMax(16, caps().cores),
          value: cpu,
          readout: (n) => t("unit_vcpu", { n }),
          hint: () => (caps().cores ? t("create_cap_cores", { n: caps().cores! }) : null),
          warn: () => (over(cpu(), caps().cores) ? t("create_vm_over_cores", { n: caps().cores! }) : null),
        }),
        rangeField({
          label: t("create_ram"),
          min: 1,
          max: () => sliderMax(64, caps().memGiB),
          value: mem,
          readout: (n) => fmt.bytes(n * GIB, 0),
          hint: () => (caps().memGiB ? t("create_cap_mem", { total: fmt.bytes(caps().memGiB! * GIB), free: fmt.bytes((caps().memFreeGiB ?? 0) * GIB) }) : null),
          warn: () => (over(mem(), caps().memFreeGiB) ? t("create_vm_over_mem") : null),
        }),
        rangeField({
          label: t("create_disk"),
          min: 10,
          step: 10,
          max: () => sliderMax(500, caps().diskFreeGiB, 10),
          value: disk,
          readout: (n) => fmt.bytes(n * GIB, 0),
          hint: () => (caps().diskFreeGiB !== null ? t("create_cap_disk", { free: fmt.bytes(caps().diskFreeGiB! * GIB, 0), pool: pool() }) : null),
          warn: () => (over(disk(), caps().diskFreeGiB) ? t("create_vm_over_disk") : null),
        }),
        h("div", { hidden: () => pools().length === 0 }, poolSel.el),
        h("div", { hidden: () => nets().length === 0 }, netSel.el),
        ipBox
      ),
      check: () => checkResources(),
    },
    system: {
      el: h(
        "div",
        { class: "cw-grid" },
        h("div", { hidden: () => !delegate() }, callout({ tone: "info", title: t("create_delegated_t"), body: t("create_delegated_d") })),
        h(
          "div",
          { class: "cw-grid", hidden: () => delegate() },
          h("div", { class: "field" }, h("span", { class: "field__label", "aria-hidden": "true" }, t("create_method")), segmented({ label: t("create_method"), value: method, options: [{ value: "iso", label: t("create_method_iso") }, { value: "cloud", label: t("create_method_cloud") }] })),
          h("p", { class: "sec__desc" }, () => (method() === "iso" ? t("create_method_iso_d") : t("create_method_cloud_d"))),
          isoBox,
          cloudBox
        ),
        recap
      ),
      check: checkSystem,
    },
    submit: async () => {
      if (!checkGeneral()) throw new StepError("general");
      if (!checkResources()) throw new StepError("resources");
      if (!checkSystem()) throw new StepError("system");
      const d = draft();
      const j = await api<{ message?: string; pending?: boolean; mailed?: boolean; setupUrl?: string }>("/api/vms", { method: "POST", body: vmBody(d) });
      const n = d.name.trim();
      logActivity(j.pending ? t("create_vm_pending", { name: n }) : t("create_vm_done", { name: n }));
      pw1.set("");
      pw2.set("");
      return { name: n, pending: !!j.pending, message: j.message || "", setupUrl: j.setupUrl ?? null, mailed: j.mailed !== false };
    },
  };
}
