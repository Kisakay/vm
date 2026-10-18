import { $, $all, ic, esc, mib, osIcon } from "./utils.js";
import { VM_CACHE, ROLE } from "./store.js";
import { t } from "./i18n/index.js";
import { go } from "./nav.js";
import { refresh, openConsole } from "./actions.js";
import { setSettingsTab } from "./views/settings.js";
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
  if (ROLE === "user") return list.filter((i) => !i.admin && !i.noUser);
  return admin ? list : list.filter((i) => !i.admin && !i.owner);
}

export function openPalette(): void {
  $("#palette").classList.add("open");
  const input = $("#pal-input") as HTMLInputElement;
  input.value = "";
  input.placeholder = t("pal_ph");
  paintPal("");
  setTimeout(() => input.focus(), 30);
}

export function closePalette(): void {
  $("#palette").classList.remove("open");
}

function paintPal(q: string): void {
  const query = (q || "").toLowerCase();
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
    : '<div style="padding:18px;text-align:center;color:var(--faint);font-size:13px">' + t("pal_nothing") + "</div>";
  $all("#pal-list .palitem").forEach((el) => {
    el.addEventListener("click", () => {
      closePalette();
      items[Number(el.getAttribute("data-x"))]?.run();
    });
  });
}

function paintSel(): void {
  $all("#pal-list .palitem").forEach((el, x) => el.classList.toggle("sel", x === idx));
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
      const pal = $("#palette");
      if (pal.classList.contains("open")) closePalette();
      else openPalette();
      return;
    }
    if (!$("#palette").classList.contains("open")) return;
    if (e.key === "Escape") closePalette();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      idx = (idx + (e.key === "ArrowDown" ? 1 : -1) + Math.max(items.length, 1)) % Math.max(items.length, 1);
      paintSel();
    }
    if (e.key === "Enter" && items[idx]) {
      closePalette();
      items[idx].run();
    }
  });
}
