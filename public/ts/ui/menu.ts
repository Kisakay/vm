/**
 * Menu button (actions overflow, account menu) and tooltip.
 *
 *   menuButton({
 *     label: t("unit_more", { name }),
 *     icon: "ellipsis",
 *     items: () => [
 *       { label: t("act_open"), icon: "arrow-right", onSelect: () => navigate(href) },
 *       "separator",
 *       { label: t("act_delete_named", { name }), icon: "trash-2", danger: true, onSelect: del },
 *     ],
 *   })
 *
 * WAI-ARIA menu button: Enter/Space/ArrowDown open on the first item,
 * ArrowUp on the last; arrows/Home/End move; typing a letter jumps;
 * Escape closes and returns focus; Tab closes. Items are computed when the
 * menu opens (always fresh state).
 */
import { h, icon, uniqueId, focusQuiet } from "../core/dom.js";
import type { IconName } from "../core/icons.js";
import { read, effect, type MaybeGetter } from "../core/signal.js";

export interface MenuItem {
  label: string;
  icon?: IconName;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Secondary text on the right (shortcut, value). */
  hint?: string;
}

export type MenuEntry = MenuItem | "separator";

export interface MenuButtonOpts {
  /** Accessible name (and tooltip for icon-only triggers). */
  label: MaybeGetter<string>;
  icon?: IconName;
  /** Visible text; omit for an icon-only trigger. */
  text?: MaybeGetter<string>;
  items: () => MenuEntry[];
  variant?: "ghost" | "quiet";
  size?: "sm" | "md";
  align?: "start" | "end";
  class?: string;
  /** Custom trigger content (avatar…), replaces icon/text. */
  content?: Node;
}

let openMenu: { close: (focusBack: boolean) => void } | null = null;

export function menuButton(o: MenuButtonOpts): HTMLButtonElement {
  const menuId = uniqueId("menu");
  const label = () => read(o.label);
  const trigger = h(
    "button",
    {
      type: "button",
      class: ["btn", "btn--" + (o.variant ?? "ghost"), !o.text && !o.content && "btn--icon", o.size === "sm" && "btn--sm", o.class],
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "aria-label": o.text ? undefined : label,
      title: o.text ? undefined : label,
    },
    o.content ?? null,
    !o.content && o.icon ? icon(o.icon) : null,
    !o.content && o.text ? h("span", { class: "btn__label" }, typeof o.text === "function" ? (o.text as () => string) : o.text) : null
  );

  const open = (focus: "first" | "last") => {
    openMenu?.close(false);
    const entries = o.items();
    const items: HTMLButtonElement[] = [];
    const list = h(
      "div",
      { class: "menu", role: "menu", id: menuId, "aria-label": label() },
      entries.map((e) => {
        if (e === "separator") return h("div", { class: "menu__sep", role: "separator" });
        const b = h(
          "button",
          {
            type: "button",
            role: "menuitem",
            class: ["menu__item", e.danger && "menu__item--danger"],
            tabindex: "-1",
            "aria-disabled": e.disabled ? "true" : undefined,
            onClick: () => {
              if (e.disabled) return;
              close(true);
              e.onSelect();
            },
          },
          e.icon ? icon(e.icon, { size: 16 }) : h("span", { class: "menu__noicon", "aria-hidden": "true" }),
          h("span", { class: "menu__label" }, e.label),
          e.hint ? h("span", { class: "menu__hint" }, e.hint) : null
        );
        items.push(b);
        return b;
      })
    );
    document.body.appendChild(list);
    place(trigger, list, o.align ?? "end");
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", menuId);

    const move = (i: number) => {
      const n = items.length;
      if (!n) return;
      items[((i % n) + n) % n].focus();
    };
    const idx = () => items.indexOf(document.activeElement as HTMLButtonElement);
    list.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") move(idx() + 1);
      else if (e.key === "ArrowUp") move(idx() - 1);
      else if (e.key === "Home") move(0);
      else if (e.key === "End") move(items.length - 1);
      else if (e.key === "Escape") close(true);
      else if (e.key === "Tab") {
        close(false);
        return;
      } else if (e.key.length === 1 && /\S/.test(e.key)) {
        const k = e.key.toLowerCase();
        const start = idx() + 1;
        for (let j = 0; j < items.length; j++) {
          const it = items[(start + j) % items.length];
          if ((it.textContent || "").trim().toLowerCase().startsWith(k)) {
            it.focus();
            break;
          }
        }
      } else return;
      e.preventDefault();
      e.stopPropagation();
    });
    const outside = (e: Event) => {
      if (!list.contains(e.target as Node) && !trigger.contains(e.target as Node)) close(false);
    };
    const reposition = () => close(false);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    function close(focusBack: boolean) {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      list.remove();
      trigger.setAttribute("aria-expanded", "false");
      trigger.removeAttribute("aria-controls");
      if (openMenu?.close === close) openMenu = null;
      if (focusBack) focusQuiet(trigger);
    }
    openMenu = { close };
    move(focus === "first" ? 0 : items.length - 1);
  };

  trigger.addEventListener("click", () => {
    if (trigger.getAttribute("aria-expanded") === "true") openMenu?.close(true);
    else open("first");
  });
  trigger.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      open("first");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      open("last");
    }
  });
  return trigger;
}

function place(anchor: HTMLElement, pop: HTMLElement, align: "start" | "end"): void {
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  let left = align === "end" ? r.right - pw : r.left;
  left = Math.max(8, Math.min(left, vw - pw - 8));
  let top = r.bottom + 4;
  if (top + ph > vh - 8 && r.top - ph - 4 > 8) top = r.top - ph - 4;
  pop.style.left = Math.round(left) + "px";
  pop.style.top = Math.round(top) + "px";
}

let tipEl: HTMLElement | null = null;

/**
 * Tooltip for icon-only controls whose accessible name already says the
 * same thing (aria-label): purely visual, shown on hover and keyboard focus.
 */
export function tooltip(target: HTMLElement, text: MaybeGetter<string>): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  effect(() => {
    target.setAttribute("aria-label", read(text));
    target.removeAttribute("title");
  });
  const show = () => {
    timer = setTimeout(() => {
      tipEl ??= h("div", { class: "tip", "aria-hidden": "true" });
      tipEl.textContent = read(text);
      document.body.appendChild(tipEl);
      const r = target.getBoundingClientRect();
      const left = r.right + 8;
      tipEl.style.left = Math.round(left) + "px";
      tipEl.style.top = Math.round(r.top + r.height / 2 - tipEl.offsetHeight / 2) + "px";
    }, 350);
  };
  const hide = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    tipEl?.remove();
  };
  target.addEventListener("mouseenter", show);
  target.addEventListener("focus", show);
  target.addEventListener("mouseleave", hide);
  target.addEventListener("blur", hide);
  target.addEventListener("click", hide);
}
