/**
 * ⌘K / Ctrl+K command palette: jump to a page or a machine, open a
 * console, switch node, theme or language, sign out.
 *
 * ARIA combobox (input) + listbox (results, grouped). ↑/↓ move, Enter
 * runs, Escape closes and returns focus. Results are recomputed from the
 * store on every keystroke (always fresh).
 */
import { h, icon, uniqueId, focusQuiet } from "../core/dom.js";
import { signal, effect } from "../core/signal.js";
import { Scope } from "../core/scope.js";
import { t, lang, setLang, type Key } from "../core/i18n.js";
import type { IconName } from "../core/icons.js";
import { navigate } from "../core/router.js";
import { vmRunning, ctRunning } from "../core/inventory.js";
import { led } from "../ui/meter.js";
import { machines, role, canOperate, nodes, node, switchNode, env } from "../store.js";
import { openConsole } from "../actions.js";
import { NAV } from "./routes.js";
import { cycleTheme, themePref, THEME_LABEL } from "./theme.js";
import { machineHref, stateText } from "../views/parts/rack.js";

interface Cmd {
  group: Key;
  label: string;
  hint?: string;
  icon?: IconName;
  led?: Node;
  run: () => void;
  /** Extra words matched by the filter. */
  keywords?: string;
}

let logoutHook: () => void = () => {};
export function setPaletteLogout(fn: () => void): void {
  logoutHook = fn;
}

function commands(): Cmd[] {
  const out: Cmd[] = [];
  for (const e of NAV) if (e.roles.includes(role())) out.push({ group: "pal_pages", label: t(e.label), icon: e.icon, run: () => navigate(e.href) });
  out.push({ group: "pal_pages", label: t("nav_settings"), icon: "settings", run: () => navigate("#/settings") });
  for (const m of machines()) {
    out.push({ group: "pal_machines", label: m.name, hint: stateText(m), led: led(m.led), keywords: [m.os.label, m.ip ?? "", m.kind === "ct" ? "lxc container" : "vm kvm"].join(" "), run: () => navigate(machineHref(m)) });
  }
  if (canOperate()) {
    for (const m of machines()) {
      if (m.kind === "vm" && m.vm && vmRunning(m.vm) && env().console) out.push({ group: "pal_actions", label: t("pal_console", { name: m.name }), icon: "monitor", run: () => void openConsole(m.name) });
      if (m.kind === "ct" && m.ct && ctRunning(m.ct)) out.push({ group: "pal_actions", label: t("pal_shell", { name: m.name }), icon: "terminal", run: () => navigate(machineHref(m) + "?tab=shell") });
    }
  }
  for (const n of nodes()) if (n.name !== node()) out.push({ group: "pal_actions", label: t("pal_node", { name: n.name }), icon: "hard-drive", run: () => switchNode(n.name) });
  out.push({ group: "pal_actions", label: t("theme_cycle", { mode: t(THEME_LABEL[themePref()]) }), icon: "contrast", keywords: "theme dark light", run: cycleTheme });
  out.push({ group: "pal_actions", label: lang() === "fr" ? "Switch to English" : "Switch to French", icon: "languages", keywords: "language", run: () => setLang(lang() === "fr" ? "en" : "fr") });
  out.push({ group: "pal_actions", label: t("nav_logout"), icon: "log-out", keywords: "logout sign out disconnect", run: () => logoutHook() });
  return out;
}

/** Case/accent-insensitive "all words appear" match. */
export function paletteMatch(text: string, query: string): boolean {
  const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const hay = norm(text);
  return norm(query)
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

let current: { close: () => void } | null = null;

export function openPalette(): void {
  if (current) return;
  const opener = document.activeElement as HTMLElement | null;
  const scope = new Scope();
  const q = signal("");
  const idx = signal(0);
  const listId = uniqueId("pal");
  let results: Cmd[] = [];
  const input = h("input", {
    class: "palette__input",
    type: "text",
    role: "combobox",
    "aria-expanded": "true",
    "aria-controls": listId,
    "aria-autocomplete": "list",
    "aria-label": t("palette_label"),
    placeholder: t("palette_ph"),
    autocomplete: "off",
    spellcheck: "false",
    onInput: () => {
      q.set(input.value);
      idx.set(0);
    },
  });
  const list = h("div", { class: "palette__list", role: "listbox", id: listId, "aria-label": t("palette_results") });
  const dlg = h(
    "dialog",
    { class: "palette", "aria-label": t("palette_label") },
    h("div", { class: "palette__panel" }, h("div", { class: "palette__bar" }, icon("search", { size: 18 }), input, h("kbd", { class: "kbd" }, "Esc")), list)
  );

  const close = () => {
    scope.dispose();
    if (dlg.open) dlg.close();
    dlg.remove();
    current = null;
    if (opener?.isConnected) focusQuiet(opener);
  };

  scope.run(() =>
    effect(() => {
      const all = commands();
      const query = q();
      results = (query ? all.filter((c) => paletteMatch(c.label + " " + (c.hint ?? "") + " " + (c.keywords ?? ""), query)) : all).slice(0, 40);
      const sel = Math.min(idx(), Math.max(0, results.length - 1));
      const groups: Node[] = [];
      let i = 0;
      for (const g of ["pal_pages", "pal_machines", "pal_actions"] as const) {
        const items = results.filter((c) => c.group === g);
        if (!items.length) continue;
        const gid = uniqueId("palg");
        groups.push(
          h(
            "div",
            { role: "group", class: "palette__group", "aria-labelledby": gid },
            h("div", { class: "palette__ghead", id: gid, role: "presentation" }, t(g)),
            items.map((c) => {
              const my = results.indexOf(c);
              const on = my === sel;
              i++;
              return h(
                "div",
                { role: "option", id: listId + "-" + my, class: ["palette__opt", on && "is-active"], "aria-selected": on ? "true" : "false", onClick: () => run(c), onMousemove: () => idx.peek() !== my && idx.set(my) },
                c.led ? h("span", { class: "palette__led" }, c.led) : c.icon ? icon(c.icon, { size: 16 }) : null,
                h("span", { class: "palette__label" }, c.label),
                c.hint ? h("span", { class: "palette__hint" }, c.hint) : null
              );
            })
          )
        );
      }
      list.replaceChildren(...(groups.length ? groups : [h("p", { class: "palette__none" }, t("palette_none"))]));
      if (results.length) input.setAttribute("aria-activedescendant", listId + "-" + sel);
      else input.removeAttribute("aria-activedescendant");
      list.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
      void i;
    })
  );

  const run = (c: Cmd) => {
    close();
    c.run();
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") idx.set(Math.min(results.length - 1, idx.peek() + 1));
    else if (e.key === "ArrowUp") idx.set(Math.max(0, idx.peek() - 1));
    else if (e.key === "Home" && e.ctrlKey) idx.set(0);
    else if (e.key === "End" && e.ctrlKey) idx.set(results.length - 1);
    else if (e.key === "Enter") {
      const c = results[idx.peek()];
      if (c) run(c);
    } else return;
    e.preventDefault();
  });
  dlg.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  dlg.addEventListener("mousedown", (e) => {
    if (e.target === dlg) close();
  });
  document.body.appendChild(dlg);
  dlg.showModal();
  input.focus();
  current = { close };
}

/** Global shortcut (⌘K / Ctrl+K). */
export function bindPaletteShortcut(scope: Scope): void {
  scope.on(document, "keydown", (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (current) current.close();
      else if (!document.querySelector("dialog[open]")) openPalette();
    }
  });
}
