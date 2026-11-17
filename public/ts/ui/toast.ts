/**
 * Toasts: short confirmations that repeat the verb ("web-prod started"),
 * and errors that say what failed and what to do.
 *
 *   toast.ok(t("toast_vm_start", { name }));
 *   toast.error(t("toast_action_failed", { name }), errorText(e));
 *
 * Successes are announced politely, errors assertively. Auto-dismiss after
 * 5 s (errors 10 s), paused while hovered or focused; max 4 on screen.
 * The host is mounted once by the shell (`toastHost()`).
 */
import { h, icon } from "../core/dom.js";
import { t } from "../core/i18n.js";
import type { IconName } from "../core/icons.js";

let host: HTMLElement | null = null;
let politeRegion: HTMLElement | null = null;
let alertRegion: HTMLElement | null = null;

export function toastHost(): HTMLElement {
  if (host) return host;
  politeRegion = h("div", { class: "sr-only", "aria-live": "polite", "aria-atomic": "true" });
  alertRegion = h("div", { class: "sr-only", role: "alert", "aria-atomic": "true" });
  host = h("section", { class: "toasts", "aria-label": t("toasts_label") }, politeRegion, alertRegion);
  return host;
}

type Tone = "ok" | "error" | "info";
const ICON: Record<Tone, IconName> = { ok: "circle-check", error: "circle-x", info: "info" };

function show(tone: Tone, title: string, detail?: string): void {
  const root = toastHost();
  if (!root.isConnected) document.body.appendChild(root);
  const ttl = tone === "error" ? 10_000 : 5_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const remove = () => {
    if (timer) clearTimeout(timer);
    el.classList.add("is-leaving");
    setTimeout(() => el.remove(), 160);
  };
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(remove, ttl);
  };
  const el = h(
    "div",
    { class: ["toast", "toast--" + tone] },
    icon(ICON[tone], { class: "toast__icon" }),
    h("div", { class: "toast__text" }, h("p", { class: "toast__title" }, title), detail ? h("p", { class: "toast__detail" }, detail) : null),
    h("button", { type: "button", class: "btn btn--ghost btn--icon btn--sm toast__x", "aria-label": t("close"), title: t("close"), onClick: remove }, icon("x", { size: 16 }))
  );
  el.addEventListener("mouseenter", () => timer && clearTimeout(timer));
  el.addEventListener("mouseleave", arm);
  el.addEventListener("focusin", () => timer && clearTimeout(timer));
  el.addEventListener("focusout", arm);
  root.appendChild(el);
  const all = root.querySelectorAll(".toast:not(.is-leaving)");
  if (all.length > 4) (all[0] as HTMLElement).remove();
  arm();
  // Screen readers: a fresh text node in a live region.
  const region = tone === "error" ? alertRegion : politeRegion;
  if (region) region.textContent = title + (detail ? ". " + detail : "");
}

export const toast = {
  ok: (title: string, detail?: string) => show("ok", title, detail),
  error: (title: string, detail?: string) => show("error", title, detail),
  info: (title: string, detail?: string) => show("info", title, detail),
};
