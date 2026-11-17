import { getBearer, onUnauthorized, setVmCache, setIsoCache, setPendingCache, setCtCache, HV } from "./store.js";
import { containersOf } from "./containers.js";
import type { VM, IsoFile, PendingVm } from "./types.js";

export interface ApiOptions {
  method?: string;
  body?: BodyInit | null;
  /** TOTP code (login only when required). */
  totp?: string;
  /** Explicit hypervisor (default: sidebar selection). */
  hv?: string;
}

// Global routes (no ?hv=): auth, inventory, audit, jobs, accounts.
const HV_GLOBAL = ["/api/auth/", "/api/hypervisors", "/api/audit", "/api/jobs/", "/api/users"];

/** Authenticated API call (401 → global hook, wired at boot). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function api(path: string, opts: ApiOptions = {}): Promise<any> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Authorization: "Bearer " + getBearer() };
  if (opts.totp) headers["X-TOTP"] = opts.totp;
  const hv = opts.hv ?? HV;
  if (hv && path.startsWith("/api/") && !HV_GLOBAL.some((pre) => path.startsWith(pre)) && !/[?&]hv=/.test(path)) {
    path += (path.includes("?") ? "&" : "?") + "hv=" + encodeURIComponent(hv);
  }
  const r = await fetch(path, { headers, method: opts.method, body: opts.body ?? undefined });
  let j: unknown = null;
  try {
    j = await r.json();
  } catch {
    j = null;
  }
  const o = j as { ok?: boolean; error?: string } | null;
  // Only the gateway's "unauthorized" means the session/key is gone. Other
  // 401s (a wrong TOTP code typed in a form…) must not log the user out.
  if (isSessionGone(r.status, o?.error)) {
    onUnauthorized();
    throw new Error("unauthorized");
  }
  if (!o || !o.ok) throw new Error((o && o.error) || "HTTP " + r.status);
  return o;
}

/** Does this response mean "your credentials are no longer valid"? */
export function isSessionGone(status: number, error: string | undefined | null): boolean {
  return status === 401 && (!error || error === "unauthorized");
}

export async function fetchVMs(): Promise<VM[]> {
  const j = await api("/api/vms");
  const vms = (j as { vms: VM[] }).vms;
  setVmCache(vms);
  setPendingCache(((j as { pending?: PendingVm[] }).pending || []) as PendingVm[]);
  // Containers ride along (absent on a backend/node without Incus → []).
  setCtCache(containersOf(j));
  return vms;
}

export async function fetchISOs(): Promise<IsoFile[]> {
  try {
    const j = await api("/api/isos");
    const isos = (j as { isos: IsoFile[] }).isos || [];
    setIsoCache(isos);
    return isos;
  } catch {
    setIsoCache([]);
    return [];
  }
}
