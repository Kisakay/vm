/**
 * Buttons. Variants: "primary" (amber, one per area), "quiet" (default:
 * seam outline), "ghost" (no chrome, toolbars), "danger" (destructive).
 *
 *   button({ label: t("act_start"), icon: "play", onClick: start })
 *   button({ label: t("setpw_submit"), variant: "primary", type: "submit", busy: saving })
 *   iconButton({ icon: "ellipsis", label: t("unit_more", { name }), onClick })
 *
 * `busy` (signal/getter) disables the button and shows a spinner while
 * keeping its width. `label` is the accessible name of icon buttons and
 * also their tooltip.
 */
import { h, icon } from "../core/dom.js";
import type { IconName } from "../core/icons.js";
import { read, type MaybeGetter } from "../core/signal.js";

export type ButtonVariant = "primary" | "quiet" | "ghost" | "danger";

export interface ButtonOpts {
  label: MaybeGetter<string>;
  icon?: IconName;
  variant?: ButtonVariant;
  size?: "sm" | "md";
  type?: "button" | "submit";
  onClick?: (e: MouseEvent) => void;
  busy?: () => boolean;
  disabled?: MaybeGetter<boolean>;
  class?: string;
  /** Extra attributes (aria-*, data-*, id…). */
  attrs?: Record<string, unknown>;
}

export function button(o: ButtonOpts): HTMLButtonElement {
  const busy = o.busy;
  return h(
    "button",
    {
      type: o.type ?? "button",
      class: () => ["btn", "btn--" + (o.variant ?? "quiet"), o.size === "sm" && "btn--sm", busy?.() && "is-busy", o.class],
      disabled: o.disabled !== undefined || busy ? () => !!read(o.disabled ?? false) || !!busy?.() : undefined,
      "aria-busy": busy ? () => (busy() ? "true" : null) : undefined,
      onClick: o.onClick,
      ...o.attrs,
    },
    o.icon ? icon(o.icon) : null,
    h("span", { class: "btn__label" }, typeof o.label === "function" ? (o.label as () => string) : o.label),
    busy ? h("span", { class: "btn__spin", "aria-hidden": "true" }) : null
  );
}

export interface IconButtonOpts {
  icon: IconName;
  label: MaybeGetter<string>;
  onClick?: (e: MouseEvent) => void;
  variant?: "ghost" | "quiet";
  size?: "sm" | "md";
  pressed?: () => boolean;
  attrs?: Record<string, unknown>;
}

export function iconButton(o: IconButtonOpts): HTMLButtonElement {
  const label = o.label;
  return h(
    "button",
    {
      type: "button",
      class: ["btn", "btn--icon", "btn--" + (o.variant ?? "ghost"), o.size === "sm" && "btn--sm"],
      "aria-label": typeof label === "function" ? () => (label as () => string)() : label,
      title: typeof label === "function" ? () => (label as () => string)() : label,
      "aria-pressed": o.pressed ? () => (o.pressed!() ? "true" : "false") : undefined,
      onClick: o.onClick,
      ...o.attrs,
    },
    icon(o.icon)
  );
}

/** Anchor styled as a button (navigation: keeps middle-click / copy link). */
export function linkButton(o: { label: MaybeGetter<string>; href: string; icon?: IconName; variant?: ButtonVariant; size?: "sm" | "md"; attrs?: Record<string, unknown> }): HTMLAnchorElement {
  return h(
    "a",
    { href: o.href, class: ["btn", "btn--" + (o.variant ?? "quiet"), o.size === "sm" && "btn--sm"], ...o.attrs },
    o.icon ? icon(o.icon) : null,
    h("span", { class: "btn__label" }, typeof o.label === "function" ? (o.label as () => string) : o.label)
  );
}
