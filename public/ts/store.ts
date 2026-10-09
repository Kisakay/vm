import type { VM, IsoFile, EnvInfo } from "./types.js";

/** Mutable global app state (stored here to avoid import cycles). */

export const HIST_N = 90;

export let VM_CACHE: VM[] = [];
export let ISO_CACHE: IsoFile[] = [];
export let ENV_INFO: EnvInfo = { mode: "?", host: null, console: false };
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

/** Called by api() on 401, wired at boot by app.ts (avoids an auth↔api cycle). */
export let onUnauthorized: () => void = () => location.reload();

export function setOnUnauthorized(fn: () => void): void {
  onUnauthorized = fn;
}
