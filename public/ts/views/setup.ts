/**
 * #/setup/:id - a delegated machine (or a reinstall) waiting for its owner:
 * choose how to install it (ISO, or a cloud image with cloud-init account +
 * SSH keys). Hardware (CPU, RAM, disk) and network were fixed by the
 * reservation. What can be installed comes from
 * GET /api/vms/pending/:id/images (the owner has no access to the admin
 * ISO / cloud-image catalogue).
 */
import { h } from "../core/dom.js";
import { computed, effect, signal } from "../core/signal.js";
import { t, fmt } from "../core/i18n.js";
import { navigate, hrefOf, type ViewCtx } from "../core/router.js";
import { endpoints, errorText, isStale } from "../core/api.js";
import type { IsoFile, PendingVm } from "../core/types.js";
import { button, linkButton, textField, textareaField, selectField, checkbox, segmented, form, section, emptyState, skeleton, facts, callout, toast, type Field } from "../ui/index.js";
import { setTitle } from "../shell/page.js";
import { inventory, inventoryReady, refreshInventory, isAdmin } from "../store.js";
import { logActivity, cancelPending } from "../actions.js";
import { newVmDraft, validateSetup, setupBody, defaultDistro, hostnameOf, keyLine, mergeKeys, type VmDraft, type VmMethod, type SetupCloudImage } from "./parts/create-model.js";
import { problemText } from "./parts/create-common.js";

const isoName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const id = ctx.params.id;
  const pd = computed(() => inventory().pending.find((p) => p.id === id) ?? null);
  const slot = h("div", { class: "setup" }, skeleton("panel", 1));
  root.append(slot);
  void refreshInventory(ctx.scope.signal).catch(() => {});

  let built = false;
  effect(() => {
    if (built || !inventoryReady()) return;
    const p = pd();
    if (!p) {
      slot.replaceChildren(emptyState({ icon: "search", title: t("setup_missing"), body: t("setup_missing_d"), action: linkButton({ label: t("placeholder_back"), href: "#/machines", icon: "server" }) }));
      return;
    }
    built = true;
    setTitle(t("setup_title_named", { name: p.display }));
    slot.replaceChildren(ctx.scope.run(() => build(ctx, p)));
    slot.prepend(
      section(
        { title: t("setup_hw") },
        p.description ? h("p", { class: "sec__desc" }, p.description) : null,
        facts([
          [t("setup_cpu"), t("unit_vcpu", { n: p.cpu })],
          [t("setup_ram"), fmt.mib(p.mem)],
          [t("setup_disk"), fmt.bytes(p.disk * 1073741824, 0)],
          ...(p.expiresAt ? ([[t("setup_expires"), fmt.date(p.expiresAt)]] as Array<[string, string]>) : []),
        ])
      )
    );
  });
}

function build(ctx: ViewCtx, p: PendingVm): HTMLElement {
  const { id, display } = p;
  const method = signal<VmMethod>("iso");
  const isos = signal<IsoFile[] | null>(null);
  const clouds = signal<SetupCloudImage[] | null>(null);
  const loadErr = signal<string | null>(null);

  // ISO
  const isoPick = selectField({
    label: t("setup_iso"),
    options: () => [
      { value: "", label: isos() === null ? t("loading") : isos()!.length ? t("setup_iso_pick") : t("setup_iso_none") },
      ...(isos() ?? []).map((f) => ({ value: f.path, label: (f.distro?.label ? f.distro.label + " - " : "") + isoName(f.path) + " (" + fmt.bytes(f.size, 1) + ")" })),
    ],
  });
  const isoManual = textField({ label: t("setup_iso_manual"), hint: t("setup_iso_manual_hint"), mono: true, autocomplete: "off", placeholder: "/var/lib/libvirt/isos/debian-13.iso" });

  // Cloud image
  const distro = selectField({
    label: t("setup_distro"),
    options: () =>
      clouds() === null
        ? [{ value: "", label: t("loading") }]
        : clouds()!.map((c) => ({ value: c.id, label: c.present ? c.label : t("setup_distro_absent", { label: c.label }), disabled: !c.present })),
  });
  const hostname = textField({ label: t("setup_hostname"), mono: true, maxlength: 63, autocomplete: "off", placeholder: hostnameOf(display), hint: t("setup_hostname_hint", { name: hostnameOf(display) }) });
  const username = textField({ label: t("setup_username"), mono: true, maxlength: 32, autocomplete: "off", placeholder: "soren", hint: t("setup_username_hint") });
  const keys = textareaField({ label: t("setup_keys"), mono: true, rows: 4, placeholder: "ssh-ed25519 AAAA… you@laptop" });
  const keysBusy = signal(false);
  const mine = button({
    label: t("setup_keys_mine"),
    icon: "key-round",
    size: "sm",
    busy: keysBusy,
    onClick: async () => {
      keysBusy.set(true);
      try {
        const j = await endpoints.sshKeys();
        const list = (j.keys || []).map(keyLine).filter(Boolean);
        keys.set(mergeKeys(keys.value(), list));
        toast.ok(t("setup_keys_loaded", { n: list.length }));
      } catch (e) {
        toast.error(t("setup_keys_failed"), errorText(e));
      } finally {
        keysBusy.set(false);
      }
    },
  });
  const pw1 = textField({ label: t("setup_password"), type: "password", autocomplete: "new-password", maxlength: 72, hint: t("setup_password_hint") });
  const pw2 = textField({ label: t("setup_password_again"), type: "password", autocomplete: "new-password", maxlength: 72 });
  const sudo = checkbox({ label: t("setup_sudo"), checked: true });

  endpoints
    .pendingImages(id, ctx.scope.signal)
    .then((j) => {
      isos.set(j.isos || []);
      const list = j.cloudImages || [];
      clouds.set(list);
      distro.set(defaultDistro(list));
    })
    .catch((e) => {
      if (isStale(e)) return;
      isos.set([]);
      clouds.set([]);
      loadErr.set(errorText(e));
    });

  const draft = (): VmDraft => ({
    ...newVmDraft(),
    name: display,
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
  const targets: Record<string, Field<unknown>> = { iso: isoPick, distro, hostname, username, sshKeys: keys, password: pw1, password2: pw2 };

  const allFields = [isoPick, isoManual, distro, hostname, username, keys, pw1, pw2] as Field<unknown>[];
  const f = form({
    label: t("setup_title"),
    fields: allFields,
    validate: () => {
      const probs = validateSetup(draft(), clouds.peek());
      return Object.keys(targets)
        .filter((k) => probs[k])
        .map((k) => [targets[k], problemText(probs[k]!)] as [Field<unknown>, string]);
    },
    submit: async () => {
      const j = await endpoints.pendingSetup(id, setupBody(draft()));
      pw1.set("");
      pw2.set("");
      const warn = (j.warnings ?? []).join(" · ");
      toast.ok(t("setup_done", { name: display }), [j.message, warn].filter(Boolean).join(" - ") || undefined);
      logActivity(t("setup_done", { name: display }));
      await refreshInventory().catch(() => {});
      if (ctx.scope.alive) navigate(inventory.peek().vms.some((v) => v.name === display) ? hrefOf("/vm/:name", { name: display }) : "#/machines");
    },
    actions: (busy) => [
      linkButton({ label: t("placeholder_back"), href: "#/machines" }),
      button({ label: t("act_cancel_setup"), icon: "x", variant: "ghost", disabled: busy, onClick: async () => void ((await cancelPending(p)) && ctx.scope.alive && navigate("#/machines")) }),
      button({ label: t("setup_submit", { name: display }), type: "submit", variant: "primary", icon: "check", busy }),
    ],
  });

  // form() appended every field in a row: regroup them per method (only the
  // visible group is validated and sent).
  const cloudNone = h(
    "div",
    { hidden: () => !(clouds() && !clouds()!.some((c) => c.present)) },
    callout({ tone: "warn", title: t("setup_cloud_none"), body: t("setup_cloud_none_d"), action: isAdmin.peek() ? linkButton({ label: t("create_iso_library"), href: "#/isos", icon: "disc-3", size: "sm" }) : undefined })
  );
  const isoBox = h("div", { class: "setup__group", hidden: () => method() !== "iso" }, isoPick.el, isoManual.el);
  const cloudBox = h("div", { class: "setup__group", hidden: () => method() !== "cloud" }, cloudNone, distro.el, hostname.el, username.el, keys.el, h("div", { class: "setup__keys" }, mine), pw1.el, pw2.el, sudo.el);
  const methodSeg = segmented({
    label: t("setup_method"),
    value: method,
    options: [
      { value: "iso", label: t("setup_method_iso") },
      { value: "cloud", label: t("setup_method_cloud") },
    ],
  });
  const errBox = h("div", { hidden: () => !loadErr() }, callout({ tone: "fault", title: t("setup_images_failed"), body: () => loadErr() ?? "" }));
  f.el.prepend(errBox, h("div", { class: "field" }, h("span", { class: "field__label", "aria-hidden": "true" }, t("setup_method")), methodSeg), isoBox, cloudBox);
  return section({ title: t("setup_install") }, h("p", { class: "sec__desc" }, () => (method() === "iso" ? t("setup_method_iso_d") : t("setup_method_cloud_d"))), f.el);
}
