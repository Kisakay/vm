/**
 * Small building blocks: page header, section, empty state, skeleton,
 * callout, key/value list, code block, copy field, file drop, avatar, kbd.
 */
import { h, icon, uniqueId, type Child } from "../core/dom.js";
import type { IconName } from "../core/icons.js";
import { signal, read, type MaybeGetter } from "../core/signal.js";
import { t } from "../core/i18n.js";
import { button, iconButton } from "./button.js";
import { toast } from "./toast.js";

/** A view section: optional heading + actions, content separated by seams. */
export function section(o: { title?: MaybeGetter<string>; actions?: Node[]; class?: string; id?: string; description?: MaybeGetter<string> }, ...children: Child[]): HTMLElement {
  const hid = o.title ? uniqueId("sec") : undefined;
  return h(
    "section",
    { class: ["sec", o.class], "aria-labelledby": hid, id: o.id },
    o.title || o.actions
      ? h(
          "header",
          { class: "sec__head" },
          o.title ? h("h2", { class: "sec__title", id: hid }, typeof o.title === "function" ? (o.title as () => string) : o.title) : null,
          o.actions ? h("div", { class: "sec__actions" }, o.actions) : null
        )
      : null,
    o.description ? h("p", { class: "sec__desc" }, typeof o.description === "function" ? (o.description as () => string) : o.description) : null,
    ...children
  );
}

/** Empty state: says what is missing and invites the action. */
export function emptyState(o: { icon: IconName; title: MaybeGetter<string>; body?: MaybeGetter<string>; action?: Node; tone?: "fault" }): HTMLElement {
  return h(
    "div",
    { class: ["empty", o.tone === "fault" && "empty--fault"] },
    h("span", { class: "empty__icon", "aria-hidden": "true" }, icon(o.icon, { size: 22 })),
    h("p", { class: "empty__title" }, typeof o.title === "function" ? (o.title as () => string) : o.title),
    o.body ? h("p", { class: "empty__body" }, typeof o.body === "function" ? (o.body as () => string) : o.body) : null,
    o.action ?? null
  );
}

/** Loading placeholder: `lines` text bars, or `rack` unit rows. */
export function skeleton(kind: "lines" | "rack" | "panel", n = 3): HTMLElement {
  const items: HTMLElement[] = [];
  for (let i = 0; i < n; i++) {
    if (kind === "rack") items.push(h("div", { class: "skel-unit" }, h("i", { class: "skel skel--ear" }), h("i", { class: "skel skel--name" }), h("i", { class: "skel skel--bar" }), h("i", { class: "skel skel--bar" })));
    else if (kind === "panel") items.push(h("i", { class: "skel skel--panel" }));
    else items.push(h("i", { class: "skel skel--line", vars: { "--w": 60 + ((i * 17) % 35) + "%" } }));
  }
  return h("div", { class: "skel-wrap skel-wrap--" + kind, "aria-hidden": "true" }, items);
}

/** Inline message block (warning, fault, info). */
export function callout(o: { tone: "info" | "warn" | "fault"; title: MaybeGetter<string>; body?: MaybeGetter<string>; action?: Node }): HTMLElement {
  const ic: IconName = o.tone === "fault" ? "circle-x" : o.tone === "warn" ? "triangle-alert" : "info";
  return h(
    "div",
    { class: ["callout", "callout--" + o.tone], role: o.tone === "fault" ? "alert" : "status" },
    icon(ic, { class: "callout__icon" }),
    h("div", { class: "callout__text" }, h("p", { class: "callout__title" }, typeof o.title === "function" ? (o.title as () => string) : o.title), o.body ? h("p", { class: "callout__body" }, typeof o.body === "function" ? (o.body as () => string) : o.body) : null),
    o.action ?? null
  );
}

/** Definition list of facts ("Kernel" → "6.12…"). */
export function facts(rows: Array<[MaybeGetter<string>, Child]>): HTMLElement {
  return h(
    "dl",
    { class: "facts" },
    rows.map(([k, v]) => h("div", { class: "facts__row" }, h("dt", null, typeof k === "function" ? (k as () => string) : k), h("dd", null, v)))
  );
}

export async function copyText(text: string, what?: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.ok(what ? t("copied_named", { what }) : t("copied"));
  } catch {
    toast.error(t("copy_failed"), t("copy_failed_d"));
  }
}

/** Code / config block (XML, commands) with a copy button. */
export function codeBlock(text: MaybeGetter<string>, o: { label: string; wrap?: boolean } = { label: "" }): HTMLElement {
  return h(
    "div",
    { class: "code" },
    h("div", { class: "code__bar" }, h("span", { class: "code__label" }, o.label), iconButton({ icon: "copy", label: t("copy_named", { what: o.label || t("code") }), size: "sm", onClick: () => void copyText(read(text), o.label) })),
    h("pre", { class: ["code__pre", o.wrap && "code__pre--wrap"], tabindex: "0" }, h("code", null, typeof text === "function" ? (text as () => string) : text))
  );
}

/** Read-only value with a copy button (IP, UUID, SSH command). */
export function copyField(o: { label: string; value: MaybeGetter<string> }): HTMLElement {
  const id = uniqueId("cp");
  return h(
    "div",
    { class: "field copy" },
    h("label", { class: "field__label", for: id }, o.label),
    h(
      "div",
      { class: "copy__row" },
      h("input", { id, class: "input input--mono", readonly: true, value: typeof o.value === "function" ? () => (o.value as () => string)() : o.value, onFocus: (e: FocusEvent) => (e.target as HTMLInputElement).select() }),
      button({ label: t("copy"), icon: "copy", onClick: () => void copyText(read(o.value), o.label) })
    )
  );
}

/**
 * File drop zone: click or keyboard opens the picker, drag-and-drop
 * accepted. `accept` filters the picker; `onFiles` validates.
 */
export function fileDrop(o: { label: MaybeGetter<string>; hint?: MaybeGetter<string>; accept?: string; multiple?: boolean; onFiles: (files: File[]) => void; disabled?: () => boolean }): HTMLElement {
  const over = signal(false);
  const input = h("input", { type: "file", class: "sr-only", accept: o.accept, multiple: o.multiple, tabindex: "-1", onChange: () => {
    if (input.files?.length) o.onFiles(Array.from(input.files));
    input.value = "";
  } });
  const zone = h(
    "button",
    {
      type: "button",
      class: () => ["drop", over() && "is-over"],
      disabled: o.disabled ? () => o.disabled!() : undefined,
      onClick: () => input.click(),
      onDragover: (e: DragEvent) => {
        e.preventDefault();
        over.set(true);
      },
      onDragleave: () => over.set(false),
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        over.set(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length) o.onFiles(o.multiple ? files : files.slice(0, 1));
      },
    },
    icon("file-up", { size: 24, class: "drop__icon" }),
    h("span", { class: "drop__label" }, typeof o.label === "function" ? (o.label as () => string) : o.label),
    o.hint ? h("span", { class: "drop__hint" }, typeof o.hint === "function" ? (o.hint as () => string) : o.hint) : null
  );
  return h("div", { class: "drop-wrap" }, zone, input);
}

/** Stable hue from an email/name (avatar placeholder colour). */
export function hueOf(seed: string): number {
  let x = 0;
  for (let i = 0; i < seed.length; i++) x = (x * 31 + seed.charCodeAt(i)) >>> 0;
  return x % 360;
}

/** Upload counter per account: a new photo gets a new URL (the old one is cached 1 h). */
const avatarRev = new Map<string, number>();

/** Call after uploading/removing an account's photo, before re-rendering it. */
export function bumpAvatar(userId: string): void {
  avatarRev.set(userId, (avatarRev.get(userId) ?? 0) + 1);
}

/** Account avatar: photo when set, coloured initial otherwise. */
export function avatar(u: { userId?: string; email?: string | null; name?: string; hasAvatar?: boolean }, size = 28): HTMLElement {
  const label = (u.name || "").trim() || u.email || "?";
  const initial = ((label.match(/[\p{L}\p{N}]/u) || ["?"])[0] || "?").toUpperCase();
  const el = h("span", { class: "avatar", "aria-hidden": "true", vars: { "--size": size + "px", "--hue": hueOf(u.email || label) } }, h("span", { class: "avatar__ini" }, initial));
  if (u.hasAvatar && u.userId) {
    const rev = avatarRev.get(u.userId);
    const img = h("img", { src: "/api/avatar/" + encodeURIComponent(u.userId) + (rev ? "?v=" + rev : ""), alt: "", loading: "lazy", decoding: "async" });
    img.addEventListener("error", () => img.remove());
    el.appendChild(img);
  }
  return el;
}

export function kbd(...keys: string[]): HTMLElement {
  return h("span", { class: "kbd-group" }, keys.map((k) => h("kbd", { class: "kbd" }, k)));
}
