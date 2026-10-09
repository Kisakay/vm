import { parseHash, go, setRenderer } from "./nav.js";
import type { RouteName } from "./types.js";
import { t } from "./i18n/index.js";
import { $ } from "./utils.js";
import { stopAllTimers } from "./timers.js";
import { vDashboard } from "./views/dashboard.js";
import { vMachines } from "./views/machines.js";
import { vCreate } from "./views/create.js";
import { vIsos } from "./views/isos.js";
import { vRoadmap } from "./views/roadmap.js";
import { vSettings } from "./views/settings.js";
import { vDetail, isDetailOpen, paintDetailHead, stopDetail } from "./views/detail.js";
import { vNetworks } from "./views/networks.js";
import { vAudit } from "./views/audit.js";

const TITLES: Record<Exclude<RouteName, "vm">, string> = {
  dashboard: "t_dashboard",
  machines: "t_machines",
  create: "t_create",
  isos: "t_isos",
  networks: "t_nets",
  roadmap: "t_roadmap",
  audit: "t_audit",
  settings: "t_settings",
};

function setTitle(text: string): void {
  $("#view-title").textContent = text;
  document.title = text + " · VM Manager";
}

/** Re-renders the current view. On an already open VM page:
 *  simple header refresh (graphs + socket preserved). */
export function renderCurrent(): void {
  const r = parseHash();
  if (r.name === "vm" && r.param && isDetailOpen(r.param)) {
    paintDetailHead();
    setTitle(r.param);
    return;
  }
  route();
}

export function route(): void {
  stopDetail();
  stopAllTimers();
  const r = parseHash();
  document
    .querySelectorAll('.navitem[data-nav]')
    .forEach((a) =>
      a.classList.toggle("active", a.getAttribute("data-nav") === r.name || (r.name === "vm" && a.getAttribute("data-nav") === "machines"))
    );
  if (r.name === "vm") {
    setTitle(r.param || "VM");
    vDetail(r.param || "");
    return;
  }
  if (!(r.name in TITLES)) {
    go("#/dashboard");
    return;
  }
  const name = r.name as keyof typeof TITLES;
  setTitle(t(TITLES[name]));
  ({ dashboard: vDashboard, machines: vMachines, create: vCreate, isos: vIsos, networks: vNetworks, roadmap: vRoadmap, audit: vAudit, settings: vSettings })[name]();
  bindGoLinks();
}

/** Declarative data-go links work after each render. */
export function bindGoLinks(): void {
  document.querySelectorAll("#view-inner [data-go]").forEach((el) => {
    el.addEventListener("click", () => go(el.getAttribute("data-go") || "#/dashboard"));
  });
}

export function initRouter(): void {
  setRenderer(() => route());
  window.addEventListener("hashchange", () => route());
}
