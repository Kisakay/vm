/**
 * Pure helpers of the infrastructure screens (#/isos, #/networks, #/nodes):
 * distro detection, transfer maths, client mirrors of the server's
 * validation rules, host key fingerprint formatting. No DOM, no state -
 * unit-tested in infra.test.ts.
 */
import type { IsoDownload, IsoFile } from "../../core/types.js";

// ------------------------------------------------------------------ ISOs

export interface Distro {
  slug: string;
  label: string;
  version: string;
}

/** Last path segment ("/srv/isos/debian.iso" → "debian.iso"). */
export function isoBase(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
}

type Rule = [test: RegExp, slug: string, label: string, version: RegExp];

const RULES: Rule[] = [
  [/debian/, "debian", "Debian", /debian[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+(?:\.\d+)*)/],
  [/ubuntu/, "ubuntu", "Ubuntu", /ubuntu[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+(?:\.\d+)*)/],
  [/rocky/, "rockylinux", "Rocky Linux", /rocky[-_ ]?(?:linux[-_ ]?)?(\d+(?:\.\d+)*)/],
  [/(?:^|[^a-z])alma/, "almalinux", "AlmaLinux", /alma(?:linux)?[-_ ]?(\d+(?:\.\d+)*)/],
  [/fedora/, "fedora", "Fedora", /fedora[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+)/],
  [/archlinux|(?:^|[^a-z])arch[-_]/, "archlinux", "Arch Linux", /(\d{4}\.\d{2}(?:\.\d+)?)/],
  [/centos/, "centos", "CentOS", /centos(?:-stream)?[-_ ]?(\d+)/],
  [/nixos/, "nixos", "NixOS", /nixos[-_ ]?(?:[a-z]+[-_ ]+)*?(\d+(?:\.\d+)*)/],
  [
    /(?:^|[^a-z])win(?:dows)?[-_ ]?(?:server[-_ ]?)?(?:2025|2022|2019|2016|11|10|8\.1|8|7|xp)/,
    "windows",
    "Windows",
    /(?:^|[^a-z])win(?:dows)?[-_ ]?(?:server[-_ ]?)?(2025|2022|2019|2016|11|10|8\.1|8|7|xp)/,
  ],
  [/windows|(?:^|[^a-z])win(?:10|11|7|8)/, "windows", "Windows", /(?:^|[^0-9a-z.])(11|10|8\.1|8|7)(?:[^0-9]|$)/],
];

/**
 * Distribution of an ISO from its file name - same rules as the server's
 * `detect_iso_distro` (used when an older server sends no `distro`, and for
 * names typed before a download starts).
 */
export function detectDistro(filename: string): Distro | null {
  const low = filename.toLowerCase();
  // CPU architecture tokens carry digits that are never versions.
  const vlow = low.replace(/x86[-_]64|aarch64|amd64|arm64|i[3-6]86|ppc64le|s390x/g, "");
  for (const [test, slug, label, vre] of RULES) {
    if (!test.test(low)) continue;
    const m = vre.exec(vlow);
    const version = m?.[1] ? m[1].replace(/[-_]/g, ".") : "";
    return { slug, label: version ? label + " " + version : label, version };
  }
  return null;
}

/** Server-detected distro, else the client rule. */
export function distroOf(iso: IsoFile): Distro | null {
  return iso.distro ?? detectDistro(isoBase(iso.path));
}

export interface CatalogEntry {
  slug: string;
  name: string;
  /** File name on the node ("" when there is no direct link). */
  file: string;
  /** Direct link from an allow-listed mirror, or null (vendor site only). */
  url: string | null;
  site?: string;
}

/** Official images (stable "-latest" links where the vendor has them). */
export const CATALOG: readonly CatalogEntry[] = [
  { slug: "debian", name: "Debian 13", file: "debian-13.7.0-amd64-netinst.iso", url: "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/debian-13.7.0-amd64-netinst.iso" },
  { slug: "ubuntu", name: "Ubuntu 24.04 LTS", file: "ubuntu-24.04.5-live-server-amd64.iso", url: "https://releases.ubuntu.com/24.04/ubuntu-24.04.5-live-server-amd64.iso" },
  { slug: "rockylinux", name: "Rocky Linux 9", file: "Rocky-9-latest-x86_64-minimal.iso", url: "https://download.rockylinux.org/pub/rocky/9/isos/x86_64/Rocky-9-latest-x86_64-minimal.iso" },
  { slug: "almalinux", name: "AlmaLinux 9", file: "AlmaLinux-9-latest-x86_64-minimal.iso", url: "https://repo.almalinux.org/almalinux/9/isos/x86_64/AlmaLinux-9-latest-x86_64-minimal.iso" },
  { slug: "fedora", name: "Fedora Server 41", file: "Fedora-Server-netinst-x86_64-41-1.4.iso", url: "https://download.fedoraproject.org/pub/fedora/linux/releases/41/Server/x86_64/iso/Fedora-Server-netinst-x86_64-41-1.4.iso" },
  { slug: "archlinux", name: "Arch Linux", file: "archlinux-x86_64.iso", url: "https://geo.mirror.pkgbuild.com/iso/latest/archlinux-x86_64.iso" },
  { slug: "centos", name: "CentOS Stream 9", file: "", url: null, site: "https://www.centos.org/download/" },
  { slug: "windows", name: "Windows 11", file: "", url: null, site: "https://www.microsoft.com/software-download/windows11" },
  { slug: "windows", name: "Windows 10", file: "", url: null, site: "https://www.microsoft.com/software-download/windows10" },
];

/** Is `file` already in the library? */
export function inLibrary(isos: readonly IsoFile[], file: string): boolean {
  return !!file && isos.some((f) => isoBase(f.path) === file);
}

export type IsoNameProblem = "ext" | "length" | "start" | "chars";

/** Mirror of the server's `sanitize_iso_name` (on the base name). */
export function isoNameProblem(input: string): IsoNameProblem | null {
  const name = (input.split(/[/\\]/).pop() ?? "").trim();
  if (!name.toLowerCase().endsWith(".iso")) return "ext";
  const len = name.length;
  if (len > 128 || len <= 4) return "length";
  if (name.startsWith("-") || name.startsWith(".")) return "start";
  if (!/^[A-Za-z0-9._+() @-]+$/.test(name)) return "chars";
  return null;
}

export type FetchKind = "magnet" | "torrent" | "http";

/** What `POST /api/isos/fetch` will do with this link (server: `classify_fetch_url`). */
export function fetchKind(raw: string): FetchKind | null {
  const s = raw.trim();
  if (!s || s.length > 2048) return null;
  if (s.slice(0, 8).toLowerCase() === "magnet:?") return "magnet";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  return u.pathname.toLowerCase().endsWith(".torrent") ? "torrent" : "http";
}

// -------------------------------------------------------------- transfers

export interface TransferStats {
  /** 0–100, null when the total is unknown. */
  pct: number | null;
  /** Bytes per second, null before there is anything to measure. */
  rate: number | null;
  /** Seconds left, null when unknown. */
  eta: number | null;
}

/** Progress, throughput and time left of a transfer. */
export function transferStats(done: number, total: number, elapsedMs: number): TransferStats {
  const d = Number.isFinite(done) && done > 0 ? done : 0;
  const tot = Number.isFinite(total) && total > 0 ? total : 0;
  const pct = tot ? Math.min(100, (d / tot) * 100) : null;
  const rate = elapsedMs >= 500 && d > 0 ? d / (elapsedMs / 1000) : null;
  const eta = rate && tot ? Math.max(0, Math.round((tot - Math.min(d, tot)) / rate)) : null;
  return { pct, rate, eta };
}

/** Download progress in % (null = size unknown). */
export function downloadPct(d: IsoDownload): number | null {
  if (d.done && d.ok) return 100;
  return transferStats(d.received, d.total, 0).pct;
}

/**
 * Finished downloads not announced yet. `notified` lives as long as the
 * view: ids that left the server list are forgotten, so the set stays small.
 */
export function freshDownloads(list: readonly IsoDownload[], notified: Set<string>): IsoDownload[] {
  for (const id of [...notified]) if (!list.some((d) => d.id === id)) notified.delete(id);
  const fresh = list.filter((d) => d.done && d.ok && !notified.has(d.id));
  for (const d of fresh) notified.add(d.id);
  return fresh;
}

/** Recently finished or running downloads worth showing (2 min grace). */
export function visibleDownloads(list: readonly IsoDownload[], nowMs: number): IsoDownload[] {
  return list.filter((d) => !d.done || nowMs - d.started < 120_000);
}

// --------------------------------------------------------------- networks

/** libvirt object names (server `valid_name`). */
export function validObjectName(s: string): boolean {
  return s.length > 0 && s.length <= 128 && s !== "." && s !== ".." && /^[A-Za-z0-9._-]+$/.test(s);
}

export interface SubnetPlan {
  gateway: string;
  netmask: string;
  dhcpFrom: string;
  dhcpTo: string;
}

const ip = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/** NAT network plan from a CIDR, /8 to /30 (server `plan_subnet`). */
export function planSubnet(subnet: string): SubnetPlan | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(subnet);
  if (!m) return null;
  const bits = Number(m[5]);
  if (bits < 8 || bits > 30) return null;
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const v = Number(m[i]);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  const size = 2 ** (32 - bits);
  const net = n - (n % size);
  const bcast = net + size - 1;
  const mask = 2 ** 32 - size;
  return { gateway: ip(net + 1), netmask: ip(mask), dhcpFrom: ip(net + 2), dhcpTo: ip(bcast - 1) };
}

// ------------------------------------------------------------------ nodes

/** Node names: libvirt name rule, 32 characters max. */
export function validNodeName(s: string): boolean {
  return validObjectName(s) && s.length <= 32;
}

/** Pool names: object name starting with a letter or digit. */
export function validPoolName(s: string): boolean {
  return s === "" || (validObjectName(s) && /^[A-Za-z0-9]/.test(s));
}

function safeUser(u: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(u);
}

function safeHost(h: string): boolean {
  if (!h || h.length > 253) return false;
  if (h.startsWith("[")) return /^\[[0-9a-fA-F:.]+\]$/.test(h) && h.includes(":");
  if (h.includes(":")) return /^[0-9a-fA-F:.]+$/.test(h);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(h);
}

/** `user@host` for direct SSH (server `is_safe_ssh_target`). */
export function validSshTarget(s: string): boolean {
  const i = s.indexOf("@");
  return i > 0 && safeUser(s.slice(0, i)) && safeHost(s.slice(i + 1));
}

const URI_SCHEMES = ["qemu", "qemu+ssh", "qemu+tcp", "qemu+tls", "qemu+libssh", "qemu+libssh2"];
const URI_PARAMS = ["no_tty", "mode", "proxy"];

export type UriProblem = "uri" | "param";

/**
 * libvirt URI grammar accepted by the server (`check_libvirt_uri`):
 * `qemu:///system` locally, `qemu+ssh://[user@]host[:port]/system`
 * remotely, only the no_tty / mode / proxy parameters. Empty = local node.
 */
export function uriProblem(uri: string): UriProblem | null {
  if (uri === "") return null;
  const sep = uri.indexOf("://");
  if (sep < 0 || !URI_SCHEMES.includes(uri.slice(0, sep))) return "uri";
  const scheme = uri.slice(0, sep);
  const rest = uri.slice(sep + 3);
  const q = rest.indexOf("?");
  const main = q < 0 ? rest : rest.slice(0, q);
  const slash = main.indexOf("/");
  if (slash < 0) return "uri";
  const authority = main.slice(0, slash);
  const path = main.slice(slash);
  if (path !== "/system" && path !== "/session") return "uri";
  if (!authority) {
    if (scheme !== "qemu") return "uri";
  } else {
    const at = authority.lastIndexOf("@");
    if (at >= 0 && !safeUser(authority.slice(0, at))) return "uri";
    const hp = at >= 0 ? authority.slice(at + 1) : authority;
    let host = hp;
    if (hp.startsWith("[")) {
      const end = hp.indexOf("]");
      if (end < 0) return "uri";
      const port = hp.slice(end + 1);
      if (port && !/^:\d{1,5}$/.test(port)) return "uri";
      host = hp.slice(0, end + 1);
    } else if (hp.includes(":")) {
      const [h, port] = hp.split(":", 2);
      if (!/^\d{1,5}$/.test(port ?? "")) return "uri";
      host = h;
    }
    if (!safeHost(host)) return "uri";
  }
  if (q >= 0) {
    for (const kv of rest.slice(q + 1).split("&")) {
      const [k, v = ""] = kv.split("=", 2);
      if (!URI_PARAMS.includes(k) || !/^[A-Za-z0-9]*$/.test(v)) return "param";
    }
  }
  return null;
}

/** SSH target implied by a `qemu+ssh://user@host/system` URI ("" otherwise). */
export function sshFromUri(uri: string): string {
  const m = /^qemu\+(?:ssh|libssh2?):\/\/([^/?]+)\//.exec(uri.trim());
  if (!m) return "";
  const auth = m[1];
  const at = auth.lastIndexOf("@");
  const user = at >= 0 ? auth.slice(0, at) : "root";
  let host = at >= 0 ? auth.slice(at + 1) : auth;
  if (!host.startsWith("[")) host = host.split(":")[0];
  const s = user + "@" + host;
  return validSshTarget(s) ? s : "";
}

export interface Fingerprint {
  /** "SHA256", "MD5"… ("" when the text has no prefix). */
  algo: string;
  /** Hash cut in groups of 4 characters, easier to compare aloud. */
  groups: string[];
  /** The exact text to send back to the server. */
  raw: string;
}

/** "SHA256:AbCd…" → { algo: "SHA256", groups: ["AbCd", …] }. */
export function formatFingerprint(fp: string): Fingerprint {
  const raw = fp.trim();
  const i = raw.indexOf(":");
  const algo = i > 0 && /^[A-Z0-9]+$/.test(raw.slice(0, i)) ? raw.slice(0, i) : "";
  const hash = algo ? raw.slice(i + 1) : raw;
  const groups: string[] = [];
  for (let k = 0; k < hash.length; k += 4) groups.push(hash.slice(k, k + 4));
  return { algo, groups, raw };
}

/** Same fingerprint, ignoring spaces and the case of the algorithm prefix (a pasted value). */
export function sameFingerprint(a: string, b: string): boolean {
  const norm = (s: string) => {
    const f = formatFingerprint(s.replace(/\s+/g, ""));
    return f.algo.toUpperCase() + ":" + f.groups.join("");
  };
  return !!a.trim() && norm(a) === norm(b);
}
