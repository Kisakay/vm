import type { VM, IsoFile, EnvInfo, Role, Hypervisor, Profile, PendingVm, Container } from "./types.js";
import { t } from "./i18n/index.js";
import { acctAvatar, esc } from "./utils.js";

/** Mutable global app state (kept here to avoid import cycles). */

export const HIST_N = 90;

export let VM_CACHE: VM[] = [];
export let ISO_CACHE: IsoFile[] = [];
export let PENDING_CACHE: PendingVm[] = [];
/** Incus containers of the selected node (`containers` of /api/vms and /ws/live). */
export let CT_CACHE: Container[] = [];
export let ENV_INFO: EnvInfo = { mode: "?", host: null, console: false, totpRequired: false, serialSsh: null };
export let ROLE: Role = "admin";
export let SESSION: string | null = null;
/** Email of the signed-in account ("user" sessions, returned by /api/auth/verify). */
export let EMAIL: string | null = null;
export let SELECT: Record<string, boolean> = {};
export let MACH_Q = "";
export let MACH_VIEW: "grid" | "table" = "grid";
export let MACH_SORT: { key: string; dir: 1 | -1 } = { key: "name", dir: 1 };
/** Admin owner scope: all VMs, mine (owner === my email), or others. */
export let MACH_OWNER: "all" | "mine" | "others" = "all";
/** Machines list kind filter: everything, VMs only, containers only. */
export let MACH_KIND: "all" | "vm" | "ct" = "all";
/** VM page: widget (current cards) or minimal (sub-sections in a menu). */
export type DetailMode = "widget" | "compact";
export type DetailTab = "overview" | "system" | "protect" | "advanced";
export let DETAIL_MODE: DetailMode = "widget";
export let DETAIL_TAB: DetailTab = "overview";

export function setDetailMode(v: DetailMode): void {
  DETAIL_MODE = v === "compact" ? "compact" : "widget";
  try {
    localStorage.setItem("vm_detail_mode", DETAIL_MODE);
  } catch {
    /* storage unavailable */
  }
}

export function setDetailTab(v: DetailTab): void {
  if (v === "overview" || v === "system" || v === "protect" || v === "advanced") DETAIL_TAB = v;
  else DETAIL_TAB = "overview";
  try {
    localStorage.setItem("vm_detail_tab", DETAIL_TAB);
  } catch {
    /* storage unavailable */
  }
}
/** Known hypervisors + current selection (persisted in localStorage). */
export let HVS: Hypervisor[] = [];
export let HV = "";

export function setHVs(list: Hypervisor[]): void {
  HVS = Array.isArray(list) ? list : [];
  if (!HVS.some((h) => h.name === HV)) HV = HVS[0]?.name ?? "";
  try {
    if (HV) localStorage.setItem("vm_hv", HV);
    else localStorage.removeItem("vm_hv");
  } catch {
    /* storage unavailable */
  }
  paintHvSelect();
}

export function setHv(name: string): void {
  if (!HVS.some((h) => h.name === name)) return;
  HV = name;
  clearSelection();
  try {
    localStorage.setItem("vm_hv", HV);
  } catch {
    /* storage unavailable */
  }
  paintHvSelect();
}

export function loadPersistedHv(): void {
  try {
    const v = localStorage.getItem("vm_hv") || "";
    if (v) HV = v;
  } catch {
    /* storage unavailable */
  }
}

/** Fills the sidebar selector (hidden with a single hypervisor). */
export function paintHvSelect(): void {
  const sel = document.getElementById("hv-sel") as HTMLSelectElement | null;
  const wrap = document.getElementById("hv-wrap");
  if (!sel) return;
  sel.innerHTML = HVS.map(
    (h) => '<option value="' + esc(h.name) + '"' + (h.name === HV ? " selected" : "") + ">" + esc(h.name) + "</option>"
  ).join("");
  if (wrap) wrap.style.display = HVS.length > 1 ? "" : "none";
}

export function setVmCache(vms: VM[]): void {
  VM_CACHE = vms;
}

export function setCtCache(cts: Container[]): void {
  CT_CACHE = cts;
}

export function setPendingCache(pending: PendingVm[]): void {
  PENDING_CACHE = pending;
}

export function setIsoCache(isos: IsoFile[]): void {
  ISO_CACHE = isos;
}

export function setEnvInfo(e: EnvInfo): void {
  ENV_INFO = e;
}

export function setMachQuery(q: string): void {
  MACH_Q = q;
}

export function setMachView(v: "grid" | "table"): void {
  MACH_VIEW = v;
  try {
    localStorage.setItem("vm_view", v);
  } catch {
    /* storage unavailable */
  }
}

export function setMachSort(key: string): void {
  if (MACH_SORT.key === key) MACH_SORT = { key, dir: MACH_SORT.dir === 1 ? -1 : 1 };
  else MACH_SORT = { key, dir: 1 };
}

export function setMachOwner(v: "all" | "mine" | "others"): void {
  MACH_OWNER = v;
  try {
    localStorage.setItem("vm_owner", v);
  } catch {
    /* storage unavailable */
  }
}

export function setMachKind(v: "all" | "vm" | "ct"): void {
  MACH_KIND = v === "vm" || v === "ct" ? v : "all";
  try {
    localStorage.setItem("vm_kind", MACH_KIND);
  } catch {
    /* storage unavailable */
  }
}

export function clearSelection(): void {
  SELECT = {};
}

export function loadPersistedView(): void {
  try {
    const v = localStorage.getItem("vm_view");
    if (v === "grid" || v === "table") MACH_VIEW = v;
    const o = localStorage.getItem("vm_owner");
    if (o === "all" || o === "mine" || o === "others") MACH_OWNER = o;
    const k = localStorage.getItem("vm_kind");
    if (k === "all" || k === "vm" || k === "ct") MACH_KIND = k;
    const dm = localStorage.getItem("vm_detail_mode");
    if (dm === "widget" || dm === "compact") DETAIL_MODE = dm;
    const dt = localStorage.getItem("vm_detail_tab");
    if (dt === "overview" || dt === "system" || dt === "protect" || dt === "advanced") DETAIL_TAB = dt as DetailTab;
  } catch {
    /* storage unavailable */
  }
}

/** Navigation position: left sidebar or top bar. */
export let NAV_POS: "left" | "top" = "left";

export function applyNavPos(): void {
  document.documentElement.classList.toggle("nav-top", NAV_POS === "top");
}

export function setNavPos(v: "left" | "top"): void {
  NAV_POS = v === "top" ? "top" : "left";
  try {
    localStorage.setItem("vm_navpos", NAV_POS);
  } catch {
    /* storage unavailable */
  }
  applyNavPos();
}

export function loadPersistedNav(): void {
  try {
    if (localStorage.getItem("vm_navpos") === "top") NAV_POS = "top";
  } catch {
    /* storage unavailable */
  }
  applyNavPos();
}

/** API key (sessionStorage: tab only). */
export function getKey(): string {
  return sessionStorage.getItem("vm_key") || "";
}

/** Effective bearer: 12h session when present, else API key. */
export function getBearer(): string {
  return SESSION || getKey();
}

export function setRole(r: Role): void {
  ROLE = r;
  document.body.classList.toggle("reader", r === "reader");
  document.body.classList.toggle("user", r === "user");
  paintRoleBadge();
}

/** True when the admin (API key, no account) must first create an admin account. */
export let NEED_ADMIN = false;
export function setNeedAdmin(v: boolean): void {
  NEED_ADMIN = v;
}

/** Role badge (repainted on language switch). */
export function paintRoleBadge(): void {
  const b = document.getElementById("role-badge");
  if (!b) return;
  b.style.display = ROLE !== "admin" ? "" : "none";
  b.textContent = ROLE === "user" ? EMAIL || t("role_user") : ROLE !== "admin" ? t("role_reader") : "";
  paintProfile();
}

/** Displayed profile (avatar + name, repainted on language switch / login). */
export let PROFILE: Profile = { first_name: "", last_name: "", avatar: "", user_id: "" };

export function setProfile(p: Partial<Profile> | null): void {
  PROFILE = {
    first_name: p?.first_name ?? "",
    last_name: p?.last_name ?? "",
    avatar: p?.avatar ?? "",
    // Kept when the patch omits it (verify/login provide it).
    user_id: p?.user_id ?? PROFILE.user_id,
  };
  paintProfile();
}

/** Public avatar URL (readable by <img>, no auth). */
export function avatarUrl(): string {
  if (!PROFILE.avatar || !PROFILE.user_id) return "";
  return "/api/avatar/" + encodeURIComponent(PROFILE.user_id);
}

function paintProfile(): void {
  const av = document.getElementById("profile-avatar");
  const nm = document.getElementById("profile-name");
  const full = (PROFILE.first_name + " " + PROFILE.last_name).trim();
  if (nm) nm.textContent = full || EMAIL || "";
  if (av) {
    // Always render an avatar: photo if the account has one, coloured initial
    // placeholder otherwise (an account never appears without an identity).
    av.outerHTML = acctAvatar(
      {
        id: PROFILE.user_id,
        email: EMAIL ?? "",
        first_name: PROFILE.first_name,
        last_name: PROFILE.last_name,
        avatar: PROFILE.avatar,
      },
      24,
      "",
      "profile-avatar"
    );
  }
}

export function setEmail(e: string | null): void {
  EMAIL = e;
  paintRoleBadge();
}

/** Account session token: localStorage, so it is shared by every tab and
 *  survives a browser restart (the server expires it after a period of
 *  inactivity). It used to live in sessionStorage: each new tab, closed tab
 *  or browser restart meant logging in again. */
export const SESSION_KEY = "vm_sess";

export function setSession(s: string | null): void {
  SESSION = s;
  try {
    if (s) localStorage.setItem(SESSION_KEY, s);
    else localStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem(SESSION_KEY); // legacy location
  } catch {
    /* storage unavailable */
  }
}

export function loadSession(): void {
  try {
    SESSION = localStorage.getItem(SESSION_KEY);
    // One-time migration from the 1.x tab-only storage.
    const legacy = sessionStorage.getItem(SESSION_KEY);
    if (!SESSION && legacy) setSession(legacy);
    else if (legacy) sessionStorage.removeItem(SESSION_KEY);
  } catch {
    SESSION = null;
  }
}

/** Current account session token (memory, then storage). */
export function getSession(): string | null {
  return SESSION;
}

/** Called by api() on 401 - wired at boot by app.ts (avoids an auth↔api cycle). */
export let onUnauthorized: () => void = () => location.reload();

export function setOnUnauthorized(fn: () => void): void {
  onUnauthorized = fn;
}
