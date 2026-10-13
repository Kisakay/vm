// hv.ts: Hypervisor registry + per-request selection (AsyncLocalStorage).
import type { HV } from "./types.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { LIBVIRT_URI, REMOTE_SSH, LIBVIRT_POOL, REMOTE } from "./config.js";

export function parseHVs(): HV[] {
  const raw = (process.env.HYPERVISORS ?? "").trim();
  if (raw) {
    try {
      const arr = JSON.parse(raw) as Array<{ name?: unknown; uri?: unknown; ssh?: unknown; pool?: unknown }>;
      if (Array.isArray(arr)) {
        const out: HV[] = [];
        for (const e of arr) {
          const name = String(e?.name ?? "").trim();
          if (!name || !/^[a-zA-Z0-9._-]+$/.test(name) || out.some((h) => h.name === name)) continue;
          const uri = String(e?.uri ?? "");
          out.push({ id: "nix:" + name, name, uri, ssh: String(e?.ssh ?? ""), pool: String(e?.pool ?? "") || "default", remote: uri !== "" });
        }
        if (out.length) return out;
        console.error("[hv] HYPERVISORS invalid/empty, legacy fallback");
      }
    } catch (e: any) {
      console.error("[hv] invalid HYPERVISORS JSON, legacy fallback: " + (e?.message ?? e));
    }
  }
  return [{ id: "legacy", name: "default", uri: LIBVIRT_URI, ssh: REMOTE_SSH, pool: LIBVIRT_POOL, remote: REMOTE }];
}
export let HVS = parseHVs();
export function setHVs(h: HV[]): void {
  HVS = h;
}
export function defaultHv(): HV {
  return HVS[0];
}
if (HVS.length > 1) console.error(`[hv] ${HVS.length} hypervisors: ${HVS.map((h) => h.name).join(", ")}`);

export const HV_GLOBAL_ROUTES = ["/api/auth/", "/api/hypervisors", "/api/audit", "/api/jobs/", "/api/users"];
// Per-request hv resolution: global routes -> default, otherwise ?hv= (400 if unknown).
export function hvFromParam(v: string | null, p: string): HV | null {
  if (HV_GLOBAL_ROUTES.some((pre) => p.startsWith(pre))) return defaultHv();
  return hvByName(v);
}

export function hvByName(name: string | null | undefined): HV | null {
  if (!name) return defaultHv();
  return HVS.find((h) => h.name === name) ?? null;
}

// Current hypervisor of the request (via AsyncLocalStorage: the helpers
// virshCmd/sshRun/etc. stay unchanged at call sites).
export const hvStore = new AsyncLocalStorage<HV>();
export function curHV(): HV {
  return hvStore.getStore() ?? defaultHv();
}

// Remote ISO folder: first of REMOTE_ISO_DIRS that is (or becomes) writable.