/**
 * Pure model of the create wizard (#/create): drafts kept across steps,
 * per-step validation (error codes, the view maps them to messages),
 * request bodies for POST /api/vms and POST /api/containers, node
 * capacity hints. No DOM, no i18n → tested in create-model.test.ts.
 */
import { validName, validUsername, sshKeyLines } from "../../core/validate.js";
import { hostCores, hostMem } from "../../core/inventory.js";
import type { CtImage, HostStats, PoolInfo } from "../../core/types.js";
import { imageTakesKeys } from "./ct-model.js";

export type Kind = "vm" | "ct";
export type VmMethod = "iso" | "cloud";

/** Steps of each path, in order ("kind" only when the node runs Incus). */
export type VmStep = "kind" | "general" | "resources" | "system";
export type CtStep = "kind" | "general" | "limits" | "access";

export function stepsOf(kind: Kind, withKind: boolean): Array<VmStep | CtStep> {
  const tail: Array<VmStep | CtStep> = kind === "vm" ? ["general", "resources", "system"] : ["general", "limits", "access"];
  return withKind ? ["kind", ...tail] : tail;
}

export interface VmDraft {
  name: string;
  description: string;
  expiresAt: string;
  owner: string;
  /** Snapshot/backup quota of the owner for this VM, "" = server default. */
  quota: string;
  cpu: number;
  /** GiB. */
  mem: number;
  /** GiB. */
  disk: number;
  pool: string;
  /** libvirt network of the NIC (`default`, or an edge network such as pub-m). */
  network: string;
  /** Hand the software step to the owner (pending setup). */
  delegate: boolean;
  /** Public IP reserved with a delegated VM on an edge network ("" = none). */
  publicIp: string;
  /** With `publicIp`: no NIC on `default`, the VM only goes out through it. */
  dedicated: boolean;
  method: VmMethod;
  iso: string;
  isoManual: string;
  distro: string;
  hostname: string;
  username: string;
  sshKeys: string;
  password: string;
  password2: string;
  sudo: boolean;
}

export interface CtDraft {
  name: string;
  image: string;
  cpu: number;
  /** GiB. */
  mem: number;
  /** GiB. */
  disk: number;
  owner: string;
  description: string;
  expiresAt: string;
  sshKeys: string;
}

export function newVmDraft(iso = ""): VmDraft {
  return { name: "", description: "", expiresAt: "", owner: "", quota: "", cpu: 2, mem: 4, disk: 40, pool: "", network: "default", delegate: false, publicIp: "", dedicated: true, method: "iso", iso, isoManual: "", distro: "debian-13", hostname: "", username: "", sshKeys: "", password: "", password2: "", sudo: true };
}

export function newCtDraft(): CtDraft {
  return { name: "", image: "", cpu: 2, mem: 1, disk: 10, owner: "", description: "", expiresAt: "", sshKeys: "" };
}

export const CLOUD_DISTROS = ["debian-13", "ubuntu-24.04"] as const;
const RESERVED_USERS = ["root", "admin", "administrator", "toor", "debian", "ubuntu"];

/** Error code per field id; empty object = step valid. */
export type Problems = Partial<Record<string, string>>;

/** Machine names are unique across VMs and containers (case-insensitive). */
export function nameProblem(name: string, taken: readonly string[]): string | null {
  const n = name.trim();
  if (!n) return "required";
  if (!validName(n)) return "bad_name";
  const low = n.toLowerCase();
  if (taken.some((x) => x.toLowerCase() === low)) return "name_taken";
  return null;
}

/** "" or an integer 0–100. */
export function quotaOk(raw: string): boolean {
  const s = raw.trim();
  return s === "" || (/^\d{1,3}$/.test(s) && Number(s) <= 100);
}

export function validateVmGeneral(d: VmDraft, taken: readonly string[], userIds: readonly string[]): Problems {
  const p: Problems = {};
  const n = nameProblem(d.name, taken);
  if (n) p.name = n;
  if (!d.owner || !userIds.includes(d.owner)) p.owner = "owner_required";
  if (!quotaOk(d.quota)) p.quota = "bad_quota";
  return p;
}

/**
 * Host name derived from a machine name: lower case, any character a host
 * name cannot hold (`_`, `.`) turned into "-", no edge dash, 63 max.
 */
export function hostnameOf(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

/** Effective cloud-init hostname: typed, else derived from the name. */
export function cloudHostname(d: Pick<VmDraft, "hostname" | "name">): string {
  return d.hostname.trim() || hostnameOf(d.name);
}

export function validHostname(h: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h);
}

export function validateVmSystem(d: VmDraft): Problems {
  const p: Problems = {};
  if (d.delegate) return p;
  if (d.method === "iso") {
    if (!d.isoManual.trim() && !d.iso) p.iso = "need_iso";
    return p;
  }
  if (!(CLOUD_DISTROS as readonly string[]).includes(d.distro)) p.distro = "bad_distro";
  if (!validHostname(cloudHostname(d))) p.hostname = "bad_hostname";
  const u = d.username.trim();
  if (!u) p.username = "required";
  else if (!validUsername(u)) p.username = "bad_username";
  else if (RESERVED_USERS.includes(u)) p.username = "reserved_username";
  if (d.password) {
    if (d.password.length > 72) p.password = "bad_password";
    else if (d.password !== d.password2) p.password2 = "password_mismatch";
  }
  if (!d.password && !sshKeyLines(d.sshKeys).length) p.sshKeys = "need_access";
  return p;
}

export function validateCtGeneral(d: CtDraft, taken: readonly string[], images: readonly CtImage[] | null): Problems {
  const p: Problems = {};
  const n = nameProblem(d.name, taken);
  if (n) p.name = n;
  if (!d.image || (images && !images.some((i) => i.id === d.image))) p.image = "need_image";
  return p;
}

const opt = (s: string): string | undefined => s.trim() || undefined;

/** POST /api/vms body: delegated (pending), cloud image, or ISO. */
export function vmBody(d: VmDraft): Record<string, unknown> {
  const quota = d.quota.trim() === "" ? undefined : Number(d.quota.trim());
  const base = {
    name: d.name.trim(),
    diskSize: d.disk + "G",
    memory: d.mem + "G",
    cpu: d.cpu,
    pool: d.pool || undefined,
    owner: d.owner || undefined,
    backupQuota: quota,
    description: opt(d.description),
    expiresAt: d.expiresAt || undefined,
  };
  const net = d.network && d.network !== "default" ? { network: d.network } : {};
  // Delegated: the network (and the public IP of an edge network) is fixed
  // now; the owner's setup recreates exactly that.
  if (d.delegate) return { ...base, ...net, ...(d.publicIp ? { publicIp: d.publicIp, dedicated: d.dedicated } : {}), pending: true };
  if (d.method === "cloud") {
    return {
      ...base,
      ...net,
      method: "cloud",
      cloud: { distro: d.distro, hostname: cloudHostname(d), username: d.username.trim(), sshKeys: sshKeyLines(d.sshKeys), password: d.password || undefined, sudo: d.sudo },
    };
  }
  return { ...base, ...net, iso: d.isoManual.trim() || d.iso };
}

// ------------------------------------------------------------ pending setup

/** A cloud image as the owner of a reservation sees it (no URL, no pool). */
export interface SetupCloudImage {
  id: string;
  label: string;
  /** Base image on the node: only those can be installed. */
  present: boolean;
}

/** Distribution picked by default: the first one whose base is on the node. */
export function defaultDistro(images: readonly SetupCloudImage[] | null): string {
  return images?.find((i) => i.present)?.id ?? images?.[0]?.id ?? CLOUD_DISTROS[0];
}

/**
 * Setup of a reservation (#/setup/:id): the system step of the wizard,
 * `d.name` being the reserved name; a cloud image whose base is not on the
 * node is refused here (the owner cannot download it, an admin must).
 */
export function validateSetup(d: VmDraft, images: readonly SetupCloudImage[] | null): Problems {
  const p = validateVmSystem({ ...d, delegate: false });
  // no upload here: "pick or type a path"
  if (p.iso === "need_iso") p.iso = "need_iso_path";
  if (d.method === "cloud" && !p.distro && images && !images.some((i) => i.id === d.distro && i.present)) p.distro = "base_unavailable";
  return p;
}

/** POST /api/vms/pending/:id/setup body: hardware, owner and network come from the reservation. */
export function setupBody(d: VmDraft): Record<string, unknown> {
  if (d.method === "cloud") {
    return { method: "cloud", cloud: { distro: d.distro, hostname: cloudHostname(d), username: d.username.trim(), sshKeys: sshKeyLines(d.sshKeys), password: d.password || undefined, sudo: d.sudo } };
  }
  return { method: "iso", iso: d.isoManual.trim() || d.iso };
}

/** POST /api/containers body; SSH keys dropped for images without cloud-init. */
export function ctBody(d: CtDraft, img: CtImage | null | undefined): Record<string, unknown> {
  const keys = imageTakesKeys(img) ? sshKeyLines(d.sshKeys) : [];
  return {
    name: d.name.trim(),
    image: d.image,
    cpu: d.cpu,
    memory: d.mem + "G",
    disk: d.disk + "G",
    owner: d.owner || undefined,
    description: opt(d.description),
    expiresAt: d.expiresAt || undefined,
    sshKeys: keys.length ? keys : undefined,
  };
}

/** Keys merged without duplicates, order kept (typed ones first). */
export function mergeKeys(typed: string, loaded: readonly string[]): string {
  return Array.from(new Set([...sshKeyLines(typed), ...loaded.map((k) => k.trim()).filter(Boolean)])).join("\n");
}

/** An account key from `GET /api/users/:id/ssh-keys` → one authorized_keys line. */
export function keyLine(k: { key?: string; key_type?: string; key_b64?: string }): string {
  return String(k.key ?? (k.key_type && k.key_b64 ? k.key_type + " " + k.key_b64 : "")).trim();
}

// --------------------------------------------------------------- capacity

export interface NodeCaps {
  cores: number | null;
  /** Total RAM in GiB. */
  memGiB: number | null;
  /** Free RAM (total − used, cache counted as free) in GiB. */
  memFreeGiB: number | null;
  /** Free space of the chosen storage pool in GiB. */
  diskFreeGiB: number | null;
}

const GIB = 1073741824;

export function nodeCaps(host: HostStats | null | undefined, pool: Pick<PoolInfo, "usage"> | null | undefined): NodeCaps {
  const cores = hostCores(host?.info);
  const mem = hostMem(host?.mem);
  const memGiB = mem.total > 0 ? mem.total / 1048576 : null;
  const memFreeGiB = mem.total > 0 ? Math.max(0, mem.total - mem.used) / 1048576 : null;
  const avail = pool?.usage?.available;
  return { cores, memGiB, memFreeGiB, diskFreeGiB: typeof avail === "number" && avail >= 0 ? avail / GIB : null };
}

/** Slider maximum: the default, raised to the node's capacity when bigger. */
export function sliderMax(def: number, cap: number | null, step = 1): number {
  if (!cap || !(cap > def)) return def;
  return Math.ceil(cap / step) * step;
}

/** Above the node's capacity (unknown capacity = never). */
export function over(value: number, cap: number | null): boolean {
  return cap !== null && cap > 0 && value > cap;
}

/**
 * Resources step. A delegated VM on an edge network (`edgeNets`) needs its
 * public IP now: without the mapping the edge drops its traffic, so the
 * owner could not even reach a mirror to install.
 */
export function validateVmResources(d: VmDraft, edgeNets: readonly string[]): Problems {
  const p: Problems = {};
  if (d.delegate && edgeNets.includes(d.network) && !d.publicIp) p.publicIp = "need_public_ip";
  return p;
}
