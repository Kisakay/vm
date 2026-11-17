/**
 * #/setup/:id - a delegated machine waiting for its owner: choose how to
 * install it (ISO, or a cloud image with cloud-init account + SSH keys).
 * Hardware (CPU, RAM, disk) was fixed by the admin.
 */
import { h } from "../core/dom.js";
import { computed, effect, signal } from "../core/signal.js";
import { t, fmt } from "../core/i18n.js";
import { navigate, type ViewCtx } from "../core/router.js";
import { endpoints, errorText, isStale } from "../core/api.js";
import { sshKeyLines, validUsername, passwordProblem } from "../core/validate.js";
import type { IsoFile } from "../core/types.js";
import { button, linkButton, textField, textareaField, selectField, checkbox, segmented, form, section, emptyState, skeleton, facts, toast, type Field } from "../ui/index.js";
import { setTitle } from "../shell/page.js";
import { inventory, inventoryReady, refreshInventory } from "../store.js";
import { logActivity } from "../actions.js";

const DISTROS = [
  { value: "debian-13", label: "Debian 13" },
  { value: "ubuntu-24.04", label: "Ubuntu 24.04 LTS" },
];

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
    slot.replaceChildren(ctx.scope.run(() => build(ctx, p.id, p.display)));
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

function build(ctx: ViewCtx, id: string, display: string): HTMLElement {
  const method = signal<"iso" | "cloud">("iso");
  const isos = signal<IsoFile[] | null>(null);
  endpoints
    .isos(ctx.scope.signal)
    .then((j) => isos.set(j.isos || []))
    .catch((e) => !isStale(e) && isos.set([]));

  // ISO
  const isoPick = selectField({
    label: t("setup_iso"),
    options: () => [{ value: "", label: isos() === null ? t("loading") : isos()!.length ? t("setup_iso_pick") : t("setup_iso_none") }, ...(isos() ?? []).map((f) => ({ value: f.path, label: f.distro?.label ? f.distro.label + " " + (f.distro.version || "") + " - " + (f.path.split("/").pop() ?? f.path) : (f.path.split("/").pop() ?? f.path) }))],
  });
  const isoManual = textField({ label: t("setup_iso_manual"), hint: t("setup_iso_manual_hint"), mono: true, placeholder: "/var/lib/libvirt/images/debian-13.iso" });
  const isoBox = h("div", { class: "setup__group", hidden: () => method() !== "iso" }, isoPick.el, isoManual.el);

  // Cloud image
  const distro = selectField({ label: t("setup_distro"), options: DISTROS, value: "debian-13" });
  const hostname = textField({ label: t("setup_hostname"), mono: true, maxlength: 63, placeholder: display.toLowerCase() });
  const username = textField({ label: t("setup_username"), mono: true, maxlength: 32, placeholder: "admin", hint: t("setup_username_hint") });
  const keys = textareaField({ label: t("setup_keys"), mono: true, rows: 4, placeholder: "ssh-ed25519 AAAA… you@laptop" });
  const mine = button({
    label: t("setup_keys_mine"),
    icon: "key-round",
    size: "sm",
    onClick: async () => {
      try {
        const j = await endpoints.sshKeys();
        const list = (j.keys || []).map((k) => String(k.key ?? (k.key_type && k.key_b64 ? k.key_type + " " + k.key_b64 : ""))).filter(Boolean);
        keys.set(list.join("\n"));
        toast.ok(t("setup_keys_loaded", { n: list.length }));
      } catch (e) {
        toast.error(t("setup_keys_failed"), errorText(e));
      }
    },
  });
  const pw1 = textField({ label: t("setup_password"), type: "password", autocomplete: "new-password", maxlength: 72, hint: t("setup_password_hint") });
  const pw2 = textField({ label: t("setup_password_again"), type: "password", autocomplete: "new-password", maxlength: 72 });
  const sudo = checkbox({ label: t("setup_sudo"), checked: true });
  const cloudBox = h("div", { class: "setup__group", hidden: () => method() !== "cloud" }, distro.el, hostname.el, username.el, keys.el, h("div", { class: "setup__keys" }, mine), pw1.el, pw2.el, sudo.el);

  const allFields = [isoPick, isoManual, distro, hostname, username, keys, pw1, pw2] as Field<unknown>[];
  const f = form({
    label: t("setup_title"),
    fields: allFields,
    extra: [],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      if (method.peek() === "iso") {
        if (!isoManual.value().trim() && !isoPick.value()) out.push([isoPick, t("setup_need_iso")]);
      } else {
        if (!validUsername(username.value().trim())) out.push([username, t("setup_bad_username")]);
        const pw = pw1.value();
        if (pw && pw !== pw2.value()) out.push([pw2, t("setpw_mismatch")]);
        if (pw && passwordProblem(pw) === "pw_long") out.push([pw1, t("pw_long")]);
        if (!sshKeyLines(keys.value()).length && !pw) out.push([keys, t("setup_need_access")]);
      }
      return out;
    },
    submit: async () => {
      const body =
        method.peek() === "cloud"
          ? {
              method: "cloud",
              cloud: {
                distro: distro.value(),
                hostname: hostname.value().trim() || display.toLowerCase(),
                username: username.value().trim(),
                sshKeys: sshKeyLines(keys.value()),
                password: pw1.value() || undefined,
                sudo: sudo.value(),
              },
            }
          : { method: "iso", iso: isoManual.value().trim() || isoPick.value() };
      const j = await endpoints.pendingSetup(id, body);
      toast.ok(t("setup_done", { name: display }), j.message);
      logActivity(t("setup_done", { name: display }));
      void refreshInventory().catch(() => {});
      navigate("#/machines");
    },
    actions: (busy) => [linkButton({ label: t("cancel"), href: "#/machines" }), button({ label: t("setup_submit", { name: display }), type: "submit", variant: "primary", icon: "check", busy })],
  });
  // Only the visible method's fields are part of the form.
  const methodSeg = segmented({
    label: t("setup_method"),
    value: method,
    options: [
      { value: "iso", label: t("setup_method_iso") },
      { value: "cloud", label: t("setup_method_cloud") },
    ],
  });
  for (const fl of allFields) fl.el.remove();
  f.el.prepend(h("div", { class: "field" }, h("span", { class: "field__label", "aria-hidden": "true" }, t("setup_method")), methodSeg), isoBox, cloudBox);
  return section({ title: t("setup_install") }, h("p", { class: "sec__desc" }, () => (method() === "iso" ? t("setup_method_iso_d") : t("setup_method_cloud_d"))), f.el);
}
