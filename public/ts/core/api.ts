/**
 * HTTP client for the KisaVM API.
 *
 *   const j = await api<{ vms: VM[] }>("/api/vms", { signal: scope.signal });
 *   await api("/api/vms/web/action", { method: "POST", body: { action: "start" } });
 *
 * - Bearer token (account session, else the tab's API key) on every call.
 * - `?hv=<node>` appended to node-scoped routes (everything except the
 *   global prefixes below) unless the path already has one; `hv: null`
 *   opts out, `hv: "name"` targets another node.
 * - JSON in and out; `{ ok: false, error }` and non-2xx → ApiError.
 * - 401 rule: only `{error: "unauthorized"}` (or no body) means the
 *   session/key is gone → `onSessionGone()` (logout). Other 401s - a wrong
 *   TOTP code typed in a form - are ordinary errors for the caller.
 * - Aborted requests (scope disposed) reject with `StaleError`; ignore it
 *   with `isStale(e)`.
 */
import type { HostStats, Hypervisor, InventoryPayload, VerifyResponse, AuditList, IsoFile, Health } from "./types.js";

export interface ApiConfig {
  bearer: () => string;
  node: () => string;
  onSessionGone: () => void;
}

let config: ApiConfig = { bearer: () => "", node: () => "", onSessionGone: () => {} };

/** Wired once at boot by store.ts (keeps core free of app state). */
export function configureApi(c: ApiConfig): void {
  config = c;
}

/** Routes that are not node-scoped (no `?hv=`). */
export const GLOBAL_PREFIXES = ["/api/auth/", "/api/hypervisors", "/api/audit", "/api/jobs/", "/api/users", "/api/onboarding", "/api/avatar/", "/api/edges", "/api/public-ips"];

export class ApiError extends Error {
  readonly status: number;
  /** Machine-readable code when the server sends one (`expired`, `invalid`…). */
  readonly code: string | undefined;
  readonly body: unknown;
  constructor(message: string, status: number, code?: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class StaleError extends Error {
  constructor() {
    super("stale");
    this.name = "StaleError";
  }
}

export function isStale(e: unknown): boolean {
  return e instanceof StaleError || (e instanceof DOMException && e.name === "AbortError");
}

/** Readable message of anything thrown. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Does this response mean "your credentials are no longer valid"? */
export function isSessionGone(status: number, error: string | undefined | null): boolean {
  return status === 401 && (!error || error === "unauthorized");
}

/** `path` with `?hv=` appended when the route is node-scoped. */
export function withNode(path: string, node: string | null | undefined): string {
  if (!node || !path.startsWith("/api/")) return path;
  if (GLOBAL_PREFIXES.some((p) => path.startsWith(p))) return path;
  if (/[?&]hv=/.test(path)) return path;
  return path + (path.includes("?") ? "&" : "?") + "hv=" + encodeURIComponent(node);
}

export interface ApiOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Plain object → JSON; FormData / Blob / string sent as is. */
  body?: unknown;
  /** TOTP code header (sensitive admin actions). */
  totp?: string;
  /** Node override: a name, or null for "no ?hv=". Default: selected node. */
  hv?: string | null;
  signal?: AbortSignal;
}

function encodeBody(b: unknown): { body: BodyInit | undefined; json: boolean } {
  if (b === undefined || b === null) return { body: undefined, json: false };
  if (typeof b === "string" || b instanceof Blob || b instanceof FormData || b instanceof ArrayBuffer || b instanceof URLSearchParams) return { body: b as BodyInit, json: false };
  return { body: JSON.stringify(b), json: true };
}

/** Authenticated API call. */
export async function api<T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const token = config.bearer();
  if (token) headers.Authorization = "Bearer " + token;
  if (opts.totp) headers["X-TOTP"] = opts.totp;
  const { body, json } = encodeBody(opts.body);
  if (json || body === undefined) headers["Content-Type"] = "application/json";
  const url = withNode(path, opts.hv === undefined ? config.node() : opts.hv);
  let r: Response;
  try {
    r = await fetch(url, { method: opts.method ?? (body !== undefined ? "POST" : "GET"), headers, body, signal: opts.signal });
  } catch (e) {
    if (isStale(e) || opts.signal?.aborted) throw new StaleError();
    throw e;
  }
  const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; code?: string } | null;
  if (opts.signal?.aborted) throw new StaleError();
  if (isSessionGone(r.status, j?.error)) {
    config.onSessionGone();
    throw new ApiError("unauthorized", 401, "unauthorized", j);
  }
  if (!r.ok || !j || j.ok === false) throw new ApiError((j && j.error) || "HTTP " + r.status, r.status, j?.code, j);
  return j as T;
}

/**
 * Unauthenticated JSON POST (login, password links, onboarding): never
 * triggers the logout hook, returns status + body for the caller to read.
 */
export async function publicPost<T = Record<string, unknown>>(path: string, body: unknown): Promise<{ status: number; ok: boolean; data: (T & { ok?: boolean; error?: string; code?: string }) | null }> {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = (await r.json().catch(() => null)) as (T & { ok?: boolean; error?: string; code?: string }) | null;
  return { status: r.status, ok: r.ok && !!data && data.ok !== false, data };
}

export async function publicGet<T>(path: string): Promise<T> {
  const r = await fetch(path, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new ApiError("HTTP " + r.status, r.status);
  return (await r.json()) as T;
}

// ------------------------------------------------------------ typed calls

export const endpoints = {
  health: () => publicGet<Health>("/health"),
  onboarding: () => publicGet<{ needed?: boolean; defaults?: { name: string; uri: string; ssh: string; pool: string } | null }>("/api/onboarding"),
  verify: (signal?: AbortSignal) => api<VerifyResponse>("/api/auth/verify", { signal }),
  hypervisors: (signal?: AbortSignal) => api<{ hypervisors: Hypervisor[] }>("/api/hypervisors", { signal }),
  inventory: (opts: { signal?: AbortSignal; hv?: string } = {}) => api<InventoryPayload>("/api/vms", opts),
  hostStats: (opts: { signal?: AbortSignal; hv?: string } = {}) => api<HostStats>("/api/host/stats", opts),
  vmHistory: (name: string, range: "live" | "1h" | "24h" | "7d", signal?: AbortSignal) =>
    api<{ points: Array<{ t: number; cpu: number; mem: number }> }>("/api/vms/" + encodeURIComponent(name) + "/history?range=" + range, { signal }),
  vmAction: (name: string, action: string) => api<{ message: string }>("/api/vms/" + encodeURIComponent(name) + "/action", { method: "POST", body: { action } }),
  vmDelete: (name: string) => api<{ message?: string; warnings?: string[] }>("/api/vms/" + encodeURIComponent(name) + "?deleteStorage=true", { method: "DELETE" }),
  vmConsole: (name: string) => api<{ url: string; client: string; expiresIn: number }>("/api/vms/" + encodeURIComponent(name) + "/console", { method: "POST" }),
  ctAction: (name: string, action: string) => api<{ message?: string }>("/api/containers/" + encodeURIComponent(name) + "/action", { method: "POST", body: { action } }),
  pendingCancel: (id: string) => api("/api/vms/pending/" + encodeURIComponent(id), { method: "DELETE" }),
  pendingImages: (id: string, signal?: AbortSignal) =>
    api<{ isos: IsoFile[]; cloudImages: Array<{ id: string; label: string; present: boolean }> }>("/api/vms/pending/" + encodeURIComponent(id) + "/images", { signal }),
  pendingSetup: (id: string, body: unknown) => api<{ message?: string; id?: string; warnings?: string[] }>("/api/vms/pending/" + encodeURIComponent(id) + "/setup", { method: "POST", body }),
  isos: (signal?: AbortSignal) => api<{ isos: IsoFile[] }>("/api/isos", { signal }),
  audit: (limit: number, signal?: AbortSignal) => api<AuditList>("/api/audit?limit=" + limit, { signal }),
  liveTicket: () => api<{ path: string }>("/api/live-ticket", { method: "POST" }),
  sshKeys: () => api<{ keys: Array<{ key?: string; key_type?: string; key_b64?: string }> }>("/api/auth/ssh-keys"),
  logout: (token: string) => fetch("/api/auth/session", { method: "DELETE", headers: { Authorization: "Bearer " + token } }),
};
