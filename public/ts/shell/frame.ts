/**
 * App frame: the cabinet rail (brand, node switcher, navigation, account),
 * the top bar (page title, view actions, live indicator, ⌘K) and the
 * main outlet. On phones the rail becomes a bottom dock.
 */
import { h, icon, svg, uniqueId } from "../core/dom.js";
import { effect, computed, signal } from "../core/signal.js";
import { t, lang, setLang, type Key } from "../core/i18n.js";
import type { Role } from "../core/types.js";
import type { LiveStatus } from "../core/live.js";
import { led } from "../ui/meter.js";
import { menuButton, tooltip, type MenuEntry } from "../ui/menu.js";
import { avatar, kbd } from "../ui/blocks.js";
import { me, role, nodes, node, switchNode, live, displayName } from "../store.js";
import { NAV } from "./routes.js";
import { pageTitle, pageActions } from "./page.js";
import { cycleTheme, themePref, THEME_LABEL } from "./theme.js";
import { openPalette } from "./palette.js";

/** Rail entry highlighted for the current route. */
export const activeNav = signal("");

/** Brand mark: two rack units, the top one with a lit LED. */
export function brandMark(size = 28): SVGElement {
  return svg(
    "svg",
    { class: "brand-mark", viewBox: "0 0 28 28", width: size, height: size, "aria-hidden": "true" },
    svg("rect", { x: 3, y: 5, width: 22, height: 8, rx: 1.5, class: "brand-mark__unit" }),
    svg("rect", { x: 3, y: 15, width: 22, height: 8, rx: 1.5, class: "brand-mark__unit" }),
    svg("circle", { cx: 7.5, cy: 9, r: 1.8, class: "brand-mark__led" }),
    svg("circle", { cx: 7.5, cy: 19, r: 1.8, class: "brand-mark__led brand-mark__led--off" }),
    svg("rect", { x: 12, y: 8.2, width: 9, height: 1.6, rx: 0.8, class: "brand-mark__slot" }),
    svg("rect", { x: 12, y: 18.2, width: 9, height: 1.6, rx: 0.8, class: "brand-mark__slot" })
  );
}

export function accountMenuItems(onLogout: () => void): MenuEntry[] {
  return [
    { label: t("nav_settings"), icon: "settings", onSelect: () => (location.hash = "#/settings") },
    { label: t("theme_cycle", { mode: t(THEME_LABEL[themePref()]) }), icon: "contrast", onSelect: cycleTheme },
    { label: lang() === "fr" ? "English" : "French", icon: "languages", onSelect: () => setLang(lang() === "fr" ? "en" : "fr") },
    "separator",
    { label: t("nav_logout"), icon: "log-out", onSelect: onLogout },
  ];
}

export const ROLE_LABEL: Record<Role, Key> = { admin: "role_admin", reader: "role_reader", user: "role_user" };

const LIVE_LED = { off: "idle", connecting: "busy", live: "run", polling: "frozen", paused: "idle" } as const;
const LIVE_TEXT = { off: "live_off", connecting: "live_connecting", live: "live_on", polling: "live_polling", paused: "live_paused" } as const;

function liveIndicator(): HTMLElement {
  const st = live.status;
  return h(
    "span",
    { class: "live", role: "status", title: () => t(LIVE_TEXT[st() as LiveStatus]) },
    led(() => LIVE_LED[st()]),
    h("span", { class: "live__text" }, () => t(LIVE_TEXT[st()]))
  );
}

function nodeSwitcher(): HTMLElement {
  const id = uniqueId("node");
  const sel = h("select", {
    id,
    class: "node__select",
    onChange: () => switchNode(sel.value),
  });
  effect(() => {
    const list = nodes();
    sel.replaceChildren(...list.map((n) => h("option", { value: n.name }, n.name)));
    sel.value = node();
  });
  const multi = computed(() => nodes().length > 1);
  return h(
    "div",
    { class: () => ["node", multi() && "node--multi"] },
    h("label", { class: "node__label", for: id }, () => t("node_label")),
    h("span", { class: "node__plate" }, led("run"), h("span", { class: "node__name" }, () => node() || "—"), icon("chevron-down", { size: 14, class: "node__chev" }), sel)
  );
}

function navLink(e: (typeof NAV)[number], compact: boolean): HTMLElement {
  const a = h(
    "a",
    { href: e.href, class: "rail__link", "data-nav": e.id },
    icon(e.icon, { size: 20 }),
    h("span", { class: "rail__text" }, () => t(e.label))
  );
  if (compact) tooltip(a, () => t(e.label));
  effect(() => {
    const on = activeNav() === e.id;
    a.classList.toggle("is-active", on);
    if (on) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  return a;
}

export interface Frame {
  root: HTMLElement;
  outlet: HTMLElement;
  title: HTMLElement;
}

export function buildFrame(onLogout: () => void): Frame {
  const visible = computed(() => NAV.filter((e) => e.roles.includes(role())));
  const list = h("ul", { class: "rail__nav" });
  effect(() => {
    let prev = -1;
    list.replaceChildren(
      ...visible().map((e) => {
        const li = h("li", { class: ["rail__item", prev !== -1 && e.group !== prev && "rail__item--seam"] }, navLink(e, true));
        prev = e.group;
        return li;
      })
    );
  });
  const settings = navLink({ id: "settings", href: "#/settings", label: "nav_settings", icon: "settings", roles: ["admin", "reader", "user"], group: 2 }, true);
  const account = menuButton({
    label: () => t("account_menu", { name: displayName(me()) }),
    items: () => accountMenuItems(onLogout),
    class: "rail__account",
    align: "start",
    content: h(
      "span",
      { class: "rail__who" },
      (() => {
        const slot = h("span", { class: "rail__avatar" });
        effect(() => {
          const m = me();
          slot.replaceChildren(avatar({ userId: m?.userId, email: m?.email, name: displayName(m), hasAvatar: !!m?.avatar }, 28));
        });
        return slot;
      })(),
      h("span", { class: "rail__whotext" }, h("span", { class: "rail__whoname" }, () => displayName(me()) || t(ROLE_LABEL[role()])), h("span", { class: "rail__whorole" }, () => t(ROLE_LABEL[role()])))
    ),
  });

  const rail = h(
    "nav",
    { class: "rail", "aria-label": t("nav_main") },
    h("a", { class: "rail__brand", href: "#/dashboard", "aria-label": t("brand_home") }, brandMark(), h("span", { class: "rail__brandname" }, "KisaVM")),
    nodeSwitcher(),
    list,
    h("div", { class: "rail__foot" }, h("div", { class: "rail__item" }, settings), account)
  );

  const title = h("h1", { class: "topbar__title", id: "page-title", tabindex: "-1" }, () => pageTitle());
  const actions = h("div", { class: "topbar__actions" });
  effect(() => actions.replaceChildren(...pageActions()));
  const search = h(
    "button",
    { type: "button", class: "btn btn--quiet search-btn", onClick: () => openPalette(), "aria-keyshortcuts": "Control+K Meta+K" },
    icon("search", { size: 16 }),
    h("span", { class: "search-btn__text" }, () => t("palette_open")),
    kbd(/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl", "K")
  );
  const topbar = h("header", { class: "topbar" }, title, actions, h("div", { class: "topbar__tools" }, liveIndicator(), search));

  const outlet = h("div", { class: "page__body" });
  const main = h("main", { class: "page", id: "main", tabindex: "-1" }, outlet);

  // Phone dock: the essentials + "More".
  const dock = h(
    "nav",
    { class: "dock", "aria-label": t("nav_main") },
    navLink(NAV[0], false),
    navLink(NAV[1], false),
    h("button", { type: "button", class: "rail__link dock__search", onClick: () => openPalette() }, icon("search", { size: 20 }), h("span", { class: "rail__text" }, () => t("palette_short"))),
    menuButton({
      label: () => t("nav_more"),
      class: "rail__link dock__more",
      align: "end",
      content: h("span", { class: "dock__more-in" }, icon("ellipsis", { size: 20 }), h("span", { class: "rail__text" }, () => t("nav_more"))),
      items: () => [
        ...visible()
          .slice(2)
          .map((e) => ({ label: t(e.label), icon: e.icon, onSelect: () => (location.hash = e.href) })),
        "separator" as const,
        ...accountMenuItems(onLogout),
      ],
    })
  );

  const root = h(
    "div",
    { class: "app" },
    h("a", { class: "skip", href: "#main", onClick: (e: MouseEvent) => (e.preventDefault(), main.focus()) }, t("skip_to_content")),
    rail,
    h("div", { class: "stage" }, topbar, main),
    dock
  );
  return { root, outlet, title };
}
