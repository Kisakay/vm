import { $, $all, ic, esc, mib, osIcon } from "./utils.js";
import { VM_CACHE, CT_CACHE, ROLE } from "./store.js";
import { ctRunning, fmtMiB } from "./containers.js";
import { t, memU } from "./i18n/index.js";
import { go } from "./nav.js";
import { refresh, openConsole } from "./actions.js";
import { setSettingsTab } from "./views/settings.js";
import { goCtShell } from "./views/container.js";
import { toggleLang } from "./i18n/index.js";

interface PalItem {
  icon: string;
  label: string;
  hint: string;
  run: () => void;
  /** Visible to admins only (hidden read-only). */
  admin?: boolean;
  /** Actions on one's own VMs (admin + user accounts, hidden for reader). */
  owner?: boolean;
  /** Hidden from user accounts (e.g. views forbidden by the backend). */
  noUser?: boolean;
}

let idx = 0;
let items: PalItem[] = [];

function allItems(): PalItem[] {
  const admin = ROLE === "admin";
  const list: PalItem[] = [
    { icon: "plus", label: t("quick_create"), hint: t("pal_view"), run: () => go("#/create"), admin: true },
    { icon: "layout-dashboard", label: t("nav_dashboard"), hint: t("pal_view"), run: () => go("#/dashboard") },
    { icon: "monitor", label: t("nav_machines"), hint: t("pal_view"), run: () => go("#/machines") },
    { icon: "disc-3", label: t("nav_isos"), hint: t("pal_view"), run: () => go("#/isos"), noUser: true },
    { icon: "milestone", label: t("nav_roadmap"), hint: t("pal_view"), run: () => go("#/roadmap"), admin: true },
    { icon: "settings", label: t("nav_settings"), hint: t("pal_view"), run: () => go("#/settings") },
    { icon: "sun", label: t("set_theme"), hint: t("pal_view"), run: () => { setSettingsTab("appearance"); go("#/settings"); } },
    { icon: "globe", label: "FR/EN", hint: t("pal_action"), run: () => toggleLang() },
    { icon: "refresh-cw", label: t("msg_refresh"), hint: t("pal_action"), run: () => refresh() },
  ];
  VM_CACHE.forEach((v) => {
    const running = /running/i.test(v.state);
    const n = v.name;
    list.push({
      icon: osIcon((v.os || { family: "other", label: "?" }).family),
      label: n,
      hint: (v.cpu || "?") + "c · " + mib(v.maxMemKiB || 0) + "M",
      run: () => go("#/vm/" + encodeURIComponent(n)),
    });
    if (running && (admin || ROLE === "user")) {
      list.push({ icon: "monitor", label: t("d_console") + " : " + n, hint: "VNC/SPICE", run: () => openConsole(n), owner: true });
      list.push({ icon: "terminal", label: t("serial_open") + " : " + n, hint: "virsh console", run: () => go("#/serial/" + encodeURIComponent(n)), owner: true });
    }
  });
  CT_CACHE.forEach((c) => {
    const n = c.name;
    list.push({
      icon: "box",
      label: n,
      hint: "LXC · " + (c.cpu ? c.cpu + "c" : "∞c") + " · " + (c.memMiB ? fmtMiB(c.memMiB, memU()) : "∞") + (c.ipv4[0] ? " · " + c.ipv4[0] : ""),
      run: () => go("#/ct/" + encodeURIComponent(n)),
    });
    if (ctRunning(c) && (admin || ROLE === "user")) {
      list.push({ icon: "terminal", label: t("ct_shell") + " : " + n, hint: "incus exec", run: () => goCtShell(n), owner: true });
    }
  });
  if (ROLE === "user") return list.filter((i) => !i.admin && !i.noUser);
  return admin ? list : list.filter((i) => !i.admin && !i.owner);
}

let lastFocus: HTMLElement | null = null;

function isOpen(): boolean {
  return $("#palette").classList.contains("open");
}

export function openPalette(): void {
  if (!isOpen()) lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $("#palette").classList.add("open");
  const input = $("#pal-input") as HTMLInputElement;
  input.value = "";
  input.placeholder = t("pal_ph");
  input.setAttribute("aria-label", t("pal_ph"));
  paintPal("");
  setTimeout(() => input.focus(), 30);
}

export function closePalette(): void {
  if (!isOpen()) return;
  $("#palette").classList.remove("open");
  // Give the focus back to whatever opened the palette (button, page…).
  const back = lastFocus;
  lastFocus = null;
  if (back && back.isConnected) back.focus();
}

function paintPal(q: string): void {
  const query = (q || "").trim().toLowerCase();
  items = allItems()
    .filter((i) => i.label.toLowerCase().indexOf(query) !== -1)
    .slice(0, 9);
  idx = 0;
  const list = $("#pal-list");
  list.innerHTML = items.length
    ? items
        .map(
          (it, x) =>
            '<div class="palitem' +
            (x === 0 ? " sel" : "") +
            '" role="option" id="pal-opt-' +
            x +
            '" aria-selected="' +
            (x === 0 ? "true" : "false") +
            '" data-x="' +
            x +
            '">' +
            ic(it.icon) +
            "<span>" +
            esc(it.label) +
            "</span><small>" +
            esc(it.hint) +
            "</small></div>"
        )
        .join("")
    : '<div class="pal-empty">' + ic("search") + "<span>" + esc(t("pal_nothing")) + "</span></div>";
  $all("#pal-list .palitem").forEach((el) => {
    el.addEventListener("click", () => runAt(Number(el.getAttribute("data-x"))));
    // Mouse and keyboard share one highlight (Enter runs what is shown).
    el.addEventListener("mousemove", () => {
      const x = Number(el.getAttribute("data-x"));
      if (x !== idx) {
        idx = x;
        paintSel();
      }
    });
  });
  paintSel();
}

function runAt(x: number): void {
  const it = items[x];
  if (!it) return;
  // Close without restoring focus: the action navigates / opens elsewhere.
  lastFocus = null;
  closePalette();
  it.run();
}

function paintSel(): void {
  const input = document.getElementById("pal-input");
  $all("#pal-list .palitem").forEach((el, x) => {
    const on = x === idx;
    el.classList.toggle("sel", on);
    el.setAttribute("aria-selected", on ? "true" : "false");
    if (on) el.scrollIntoView({ block: "nearest" });
  });
  if (input) {
    if (items.length) input.setAttribute("aria-activedescendant", "pal-opt-" + idx);
    else input.removeAttribute("aria-activedescendant");
  }
}

export function initPalette(getKey: () => string): void {
  ($("#pal-input") as HTMLInputElement).addEventListener("input", (e) => {
    paintPal((e.target as HTMLInputElement).value);
  });
  document.querySelector("#palette .scrim")?.addEventListener("click", closePalette);
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (!getKey()) return;
      if (isOpen()) closePalette();
      else openPalette();
      return;
    }
    if (!isOpen()) return;
    if (e.key === "Escape") {
      // Handled here: the global Escape (clear machine selection) must not fire too.
      e.preventDefault();
      closePalette();
      return;
    }
    if (e.key === "Tab") {
      // Modal: focus stays in the search field (was escaping to the page behind).
      e.preventDefault();
      ($("#pal-input") as HTMLInputElement).focus();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = Math.max(items.length, 1);
      idx = (idx + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      paintSel();
      return;
    }
    if (e.key === "Home" || e.key === "End") {
      if (!items.length) return;
      e.preventDefault();
      idx = e.key === "Home" ? 0 : items.length - 1;
      paintSel();
      return;
    }
    if (e.key === "Enter" && items[idx]) {
      e.preventDefault();
      runAt(idx);
    }
  });
}
