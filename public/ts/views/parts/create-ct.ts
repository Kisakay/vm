/**
 * Container path of the create wizard: General (name, image, description,
 * expiry, owner) → Limits (ceilings, not reservations) → Access (SSH keys,
 * recap). POST /api/containers.
 */
import { h } from "../../core/dom.js";
import { signal, computed, effect } from "../../core/signal.js";
import { t, tn, fmt } from "../../core/i18n.js";
import { api, errorText, isStale } from "../../core/api.js";
import { sshKeyLines } from "../../core/validate.js";
import type { CtImage } from "../../core/types.js";
import { button, textField, textareaField, selectField, callout, facts, skeleton, toast } from "../../ui/index.js";
import { rangeField } from "../../ui/range.js";
import { logActivity } from "../../actions.js";
import { newCtDraft, validateCtGeneral, ctBody, mergeKeys, nodeCaps, sliderMax, over, type CtDraft } from "./create-model.js";
import { catalogue, imageTakesKeys } from "./ct-model.js";
import { applyProblems, accountLabel, accountKeys, choiceList, StepError, type WizardCtx, type StepPanel, type Choice } from "./create-common.js";

export interface CtPath {
  general: StepPanel;
  limits: StepPanel;
  access: StepPanel;
  /** Creates the container; resolves with its name. */
  submit(): Promise<string>;
}

export function ctPath(w: WizardCtx): CtPath {
  // ------------------------------------------------------------- catalogue
  const images = signal<CtImage[] | null>(null);
  const imagesErr = signal<string | null>(null);
  let loading = false;
  const loadImages = async () => {
    if (loading) return;
    loading = true;
    images.set(null);
    imagesErr.set(null);
    try {
      const list = catalogue(await api("/api/containers/images", { signal: w.scope.signal }));
      images.set(list);
      if (!image.peek() && list.length) image.set(list[0].id);
    } catch (e) {
      if (!isStale(e)) {
        imagesErr.set(errorText(e));
        images.set([]);
      }
    } finally {
      loading = false;
    }
  };

  const image = signal<string>("");
  const img = computed(() => images()?.find((i) => i.id === image()) ?? null);
  const takesKeys = computed(() => imageTakesKeys(img()));

  // --------------------------------------------------------------- general
  const d0 = newCtDraft();
  const name = textField({ label: t("create_name"), required: true, mono: true, maxlength: 63, autocomplete: "off", placeholder: "web-ct", hint: t("create_name_hint") });
  const choices = computed<Choice<string>[]>(() =>
    (images() ?? []).map((i) => ({ value: i.id, title: i.label || i.id, detail: i.id, icon: "box" as const, tags: i.cloud !== false ? [t("create_ct_cloud_tag")] : [] }))
  );
  const picker = choiceList({ label: t("create_ct_image"), value: image, choices, columns: 2, onPick: () => w.touch() });
  const imageBox = h("div", { class: "cw-images" });
  effect(() => {
    if (images() === null) imageBox.replaceChildren(h("p", { class: "field__label" }, t("create_ct_image")), skeleton("lines", 3));
    else if (imagesErr()) imageBox.replaceChildren(callout({ tone: "fault", title: t("create_ct_images_failed"), body: imagesErr()!, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void loadImages() }) }));
    else if (!images()!.length) imageBox.replaceChildren(callout({ tone: "warn", title: t("create_ct_images_none") }));
    else imageBox.replaceChildren(picker.el);
  });
  const desc = textField({ label: t("create_desc"), maxlength: 280, placeholder: t("create_desc_ph") });
  const exp = textField({ label: t("create_expires"), mono: true, hint: t("create_ct_expires_hint"), attrs: { type: "date" } });
  const owner = selectField({
    label: t("create_owner"),
    hint: t("create_ct_owner_hint"),
    options: () => [{ value: "", label: t("ct_unassigned") }, ...(w.users() ?? []).map((u) => ({ value: u.id, label: accountLabel(u) }))],
  });

  const draft = (): CtDraft => ({ ...d0, name: name.value(), image: image.peek(), cpu: cpu.peek(), mem: mem.peek(), disk: disk.peek(), owner: owner.value(), description: desc.value(), expiresAt: exp.value(), sshKeys: keys.value() });

  const general: StepPanel = {
    el: h("div", { class: "cw-grid" }, name.el, imageBox, desc.el, exp.el, owner.el),
    check: () => applyProblems(validateCtGeneral(draft(), w.taken(), images()), { name, image: picker }, ["name", "image"]),
    shown: () => {
      if (images() === null || imagesErr()) void loadImages();
    },
  };

  // ---------------------------------------------------------------- limits
  const caps = computed(() => nodeCaps(w.host(), null));
  const cpu = signal(d0.cpu);
  const mem = signal(d0.mem);
  const disk = signal(d0.disk);
  effect(() => {
    cpu();
    mem();
    disk();
    w.touch();
  });
  const limits: StepPanel = {
    el: h(
      "div",
      { class: "cw-grid" },
      callout({ tone: "info", title: t("create_ct_ceiling"), body: t("create_ct_ceiling_d") }),
      rangeField({
        label: t("create_cpu"),
        min: 1,
        max: () => sliderMax(16, caps().cores),
        value: cpu,
        readout: (n) => t("unit_vcpu", { n }),
        hint: () => (caps().cores ? t("create_cap_cores", { n: caps().cores! }) : null),
        warn: () => (over(cpu(), caps().cores) ? t("create_ct_over_cores", { n: caps().cores! }) : null),
      }),
      rangeField({
        label: t("create_ram"),
        min: 1,
        max: () => sliderMax(64, caps().memGiB),
        value: mem,
        readout: (n) => fmt.bytes(n * 1073741824, 0),
        hint: () => (caps().memGiB ? t("create_cap_mem", { total: fmt.bytes(caps().memGiB! * 1073741824), free: fmt.bytes((caps().memFreeGiB ?? 0) * 1073741824) }) : null),
        warn: () => (over(mem(), caps().memGiB) ? t("create_ct_over_mem") : null),
      }),
      rangeField({ label: t("create_disk"), min: 1, max: 200, value: disk, readout: (n) => fmt.bytes(n * 1073741824, 0), hint: () => t("create_ct_disk_hint") })
    ),
    check: () => true,
  };

  // ---------------------------------------------------------------- access
  const keys = textareaField({ label: t("create_keys"), mono: true, rows: 4, placeholder: "ssh-ed25519 AAAA… you@laptop", hint: t("create_ct_keys_hint"), disabled: () => !takesKeys() });
  const keysBusy = signal(false);
  const loadKeys = button({
    label: t("create_keys_owner"),
    icon: "key-round",
    size: "sm",
    busy: keysBusy,
    disabled: () => !takesKeys(),
    onClick: async () => {
      const id = owner.value();
      if (!id) {
        toast.error(t("create_keys_owner"), t("create_keys_need_owner"));
        owner.focus();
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
  const recap = h("div", { class: "cw-recap" });
  effect(() => {
    w.rev();
    const d = draft();
    const u = (w.users() ?? []).find((x) => x.id === d.owner);
    const nk = takesKeys() ? sshKeyLines(d.sshKeys).length : 0;
    recap.replaceChildren(
      h("h3", { class: "cw-recap__title" }, t("create_recap")),
      facts([
        [t("create_name"), h("code", { class: "mono" }, d.name.trim() || "—")],
        [t("create_ct_image"), img()?.label || "—"],
        [t("create_ct_limits"), t("create_ct_limits_v", { cpu: d.cpu, mem: fmt.bytes(d.mem * 1073741824, 0), disk: fmt.bytes(d.disk * 1073741824, 0) })],
        [t("create_owner"), u ? u.email : t("ct_unassigned")],
        [t("create_keys"), takesKeys() ? tn(nk, "create_keys_n_one", "create_keys_n_many") : t("create_ct_keys_off_short")],
        ...(d.expiresAt ? ([[t("create_expires"), fmt.date(d.expiresAt)]] as Array<[string, string]>) : []),
      ])
    );
  });
  const access: StepPanel = {
    el: h(
      "div",
      { class: "cw-grid" },
      h("div", { hidden: () => takesKeys() }, callout({ tone: "info", title: t("create_ct_keys_off"), body: t("create_ct_keys_off_d") })),
      keys.el,
      h("div", { class: "cw-inline" }, loadKeys),
      recap
    ),
    check: () => true,
  };

  return {
    general,
    limits,
    access,
    submit: async () => {
      const d = draft();
      if (!applyProblems(validateCtGeneral(d, w.taken(), images()), { name, image: picker }, ["name", "image"])) throw new StepError("general");
      const j = await api<{ warnings?: unknown }>("/api/containers", { method: "POST", body: ctBody(d, img()) });
      const n = d.name.trim();
      toast.ok(t("create_ct_done", { name: n }));
      logActivity(t("create_ct_done", { name: n }));
      // Non-fatal server notes (e.g. SSH keys ignored for an image without cloud-init).
      const warns = Array.isArray(j.warnings) ? j.warnings.filter((x): x is string => typeof x === "string" && !!x) : [];
      if (warns.length) toast.info(t("create_ct_warn"), warns.join(" · "));
      return n;
    },
  };
}
