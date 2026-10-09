import type { VM, IsoFile, EnvInfo, Role } from "./types.js";
import { t } from "./i18n/index.js";

/** Mutable global app state (stored here to avoid import cycles). */

export const HIST_N = 90;

export let VM_CACHE: VM[] = [];
export let ISO_CACHE: IsoFile[] = [];
export let ENV_INFO: EnvInfo = { mode: "?", host: null, console: false, totpRequired: false };
export let ROLE: Role = "admin";
export let SESSION: string | null = null;
/** Email of the logged-in account ("user" sessions, returned by /api/auth/verify). */
export let EMAIL: string | null = null;
export let SELECT: Record<string, boolean> = {};
export let MACH_Q = "";
export let MACH_VIEW: "grid" | "table" = "grid";
export let MACH_SORT: { key: string; dir: 1 | -1 } = { key: "name", dir: 1 };

export function setVmCache(vms: VM[]): void {
  VM_CACHE = vms;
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

export function clearSelection(): void {
  SELECT = {};
}

export function loadPersistedView(): void {
  try {
    const v = localStorage.getItem("vm_view");
    if (v === "grid" || v === "table") MACH_VIEW = v;
  } catch {
    /* storage unavailable */
  }
}

/** API key (sessionStorage: tab only). */
export function getKey(): string {
  return sessionStorage.getItem("vm_key") || "";
}

/** Effective bearer: 12h session if present, otherwise API key. */
export function getBearer(): string {
  return SESSION || getKey();
}

export function setRole(r: Role): void {
  ROLE = r;
  document.body.classList.toggle("reader", r === "reader");
  document.body.classList.toggle("user", r === "user");
  paintRoleBadge();
}

/** Role badge (recalled on language change). */
export function paintRoleBadge(): void {
  const b = document.getElementById("role-badge");
  if (!b) return;
  b.style.display = ROLE !== "admin" ? "" : "none";
  b.textContent = ROLE === "user" ? EMAIL || t("role_user") : ROLE !== "admin" ? t("role_reader") : "";
}

export function setEmail(e: string | null): void {
  EMAIL = e;
  paintRoleBadge();
}

export function setSession(s: string | null): void {
  SESSION = s;
  try {
    if (s) sessionStorage.setItem("vm_sess", s);
    else sessionStorage.removeItem("vm_sess");
  } catch {
    /* storage unavailable */
  }
}

export function loadSession(): void {
  try {
    SESSION = sessionStorage.getItem("vm_sess");
  } catch {
    SESSION = null;
  }
}

/** Called by api() on 401, wired at boot by app.ts (avoids an auth↔api cycle). */
export let onUnauthorized: () => void = () => location.reload();

export function setOnUnauthorized(fn: () => void): void {
  onUnauthorized = fn;
}
