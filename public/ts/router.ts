import { parseHash, go, setRenderer, bumpView } from "./nav.js";
import type { RouteName } from "./types.js";
import { t } from "./i18n/index.js";
import { $ } from "./utils.js";
import { ROLE, NEED_ADMIN } from "./store.js";
import { stopAllTimers } from "./timers.js";
import { clearLiveSubs } from "./live.js";
import { renderSetPassword } from "./auth.js";
import { vDashboard } from "./views/dashboard.js";
import { vMachines } from "./views/machines.js";
import { vCreate } from "./views/create.js";
import { vIsos } from "./views/isos.js";
import { vRoadmap } from "./views/roadmap.js";
import { vSettings } from "./views/settings.js";
import { vDetail, isDetailOpen, paintDetailHead, stopDetail } from "./views/detail.js";
import { vSetup } from "./views/setup.js";
import { vSerial, stopSerial } from "./views/serial.js";
import { vContainer, isCtOpen, paintLive as paintCtLive, stopContainer } from "./views/container.js";
import { vNetworks } from "./views/networks.js";
import { vAudit } from "./views/audit.js";
import { vUsers } from "./views/users.js";
import { vHypervisors } from "./views/hypervisors.js";
import { renderOnboarding } from "./views/onboarding.js";

const TITLES: Record<Exclude<RouteName, "vm" | "ct" | "serial" | "setup" | "onboarding">, string> = {
  dashboard: "t_dashboard",
  machines: "t_machines",
  create: "t_create",
  isos: "t_isos",
  networks: "t_nets",
  roadmap: "t_roadmap",
  audit: "t_audit",
  settings: "t_settings",
  users: "nav_users",
  hypervisors: "nav_hypervisors",
};

function setTitle(text: string): void {
  $("#view-title").textContent = text;
  document.title = text + " · KisaVM";
}

/** Re-renders the current view. On an already open VM detail page:
 *  header-only refresh (graphs + socket preserved). */
export function renderCurrent(): void {
  const r = parseHash();
  if (r.name === "vm" && r.param && isDetailOpen(r.param)) {
    paintDetailHead();
    setTitle(r.param);
    return;
  }
  // Open container page: soft refresh (the shell socket survives an action).
  if (r.name === "ct" && r.param && isCtOpen(r.param)) {
    paintCtLive();
    return;
  }
  route();
}

export function route(): void {
  bumpView();
  stopDetail();
  stopSerial();
  stopContainer();
  stopAllTimers();
  clearLiveSubs();
  const r = parseHash();
  // The bulk-action bar only belongs to the machines list.
  if (r.name !== "machines") document.getElementById("bulkbar")?.classList.remove("show");
  // Public password page (invitation / reset): no auth.
  if (r.name === "set-password" || r.name.startsWith("set-password?")) {
    const m = (location.hash || "").match(/token=([0-9a-f]+)/);
    if (m) {
      renderSetPassword(m[1]);
      return;
    }
  }
  // First-boot onboarding: public, the view checks `needed` itself.
  if (r.name === "onboarding") {
    setTitle(t("ob_title"));
    renderOnboarding();
    return;
  }
  // Role guards (the backend enforces too: this only hides).
  // Account-less admin: everything but settings stays locked until the claim.
  if (NEED_ADMIN && r.name !== "settings") {
    go("#/settings");
    return;
  }
  if ((r.name === "users" || r.name === "hypervisors" || r.name === "roadmap") && ROLE !== "admin") {
    go("#/dashboard");
    return;
  }
  if (ROLE === "user" && (r.name === "create" || r.name === "isos" || r.name === "networks" || r.name === "audit" || r.name === "hypervisors")) {
    go("#/dashboard");
    return;
  }
  if (ROLE === "reader" && (r.name === "create" || r.name === "audit" || r.name === "users" || r.name === "serial" || r.name === "hypervisors" || r.name === "setup")) {
    go("#/dashboard");
    return;
  }
  document
    .querySelectorAll('.navitem[data-nav]')
    .forEach((a) =>
      a.classList.toggle("active", a.getAttribute("data-nav") === r.name || ((r.name === "vm" || r.name === "ct") && a.getAttribute("data-nav") === "machines"))
    );
  if (r.name === "vm") {
    setTitle(r.param || "VM");
    vDetail(r.param || "");
    return;
  }
  if (r.name === "ct") {
    setTitle(r.param || "LXC");
    void vContainer(r.param || "");
    return;
  }
  if (r.name === "serial") {
    setTitle(t("serial_title") + " · " + (r.param || ""));
    vSerial(r.param || "");
    return;
  }
  if (r.name === "setup") {
    setTitle(t("setup_title"));
    vSetup(r.param || "");
    return;
  }
  if (!(r.name in TITLES)) {
    go("#/dashboard");
    return;
  }
  const name = r.name as keyof typeof TITLES;
  setTitle(t(TITLES[name]));
  ({ dashboard: vDashboard, machines: vMachines, create: vCreate, isos: vIsos, networks: vNetworks, roadmap: vRoadmap, audit: vAudit, settings: vSettings, users: vUsers, hypervisors: vHypervisors })[name]();
  bindGoLinks();
}

/** Declarative data-go links work after every render. */
export function bindGoLinks(): void {
  document.querySelectorAll("#view-inner [data-go]").forEach((el) => {
    el.addEventListener("click", () => go(el.getAttribute("data-go") || "#/dashboard"));
  });
}

export function initRouter(): void {
  setRenderer(() => route());
  window.addEventListener("hashchange", () => route());
}
