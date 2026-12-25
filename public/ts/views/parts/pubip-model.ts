/**
 * Pure helpers of the public IPs screen (#/public-ips) and the VM network
 * section: client mirrors of the server rules (`server/src/pubip.rs`) for
 * early, precise form errors, edge health, sorting, and the install
 * instructions of the edge helper. No DOM here (tested by bun).
 */
import type { Edge, EdgeCheck, PublicIp, VM } from "../../core/types.js";

export const EDGE_HELPER = "/usr/local/sbin/kisavm-edge";

/** Strict dotted quad → 32-bit number (no leading zero, no CIDR), else null. */
export function parseIpv4(s: string): number | null {
  const p = s.split(".");
  if (p.length !== 4) return null;
  let n = 0;
  for (const x of p) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(x)) return null;
    const v = Number(x);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

const inCidr = (ip: number, net: number, prefix: number): boolean => {
  const size = 2 ** (32 - prefix);
  return Math.floor(ip / size) === Math.floor(net / size);
};

const NOT_PUBLIC: ReadonlyArray<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
const PRIVATE: ReadonlyArray<[string, number]> = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
];

const within = (ip: number, list: ReadonlyArray<[string, number]>) => list.some(([n, p]) => inCidr(ip, parseIpv4(n)!, p));

/** Why an address cannot be registered: "format" | "private" | null. */
export function publicIpProblem(s: string): "format" | "private" | null {
  const n = parseIpv4(s.trim());
  if (n === null) return "format";
  return within(n, NOT_PUBLIC) ? "private" : null;
}

/** Tenant subnet rule (private, /16–/29, network address). */
export function subnetProblem(s: string): "format" | "host_bits" | "public" | null {
  const m = /^([0-9.]+)\/([1-9][0-9]?)$/.exec(s.trim());
  if (!m) return "format";
  const ip = parseIpv4(m[1]!);
  const prefix = Number(m[2]);
  if (ip === null || prefix < 16 || prefix > 29) return "format";
  if (ip % 2 ** (32 - prefix) !== 0) return "host_bits";
  return within(ip, PRIVATE) ? null : "public";
}

/** Interface name accepted by the helper. */
export function validIface(s: string): boolean {
  return /^[a-z0-9]{1,15}$/.test(s);
}

/** User part of `user@host` ("kisavm" when absent). */
export function sshUser(target: string): string {
  const i = target.indexOf("@");
  return i > 0 ? target.slice(0, i) : "kisavm";
}

export function sudoersLine(user: string): string {
  return `${user} ALL=(root) NOPASSWD: ${EDGE_HELPER}`;
}

/**
 * One-time install on the relay, as root (Debian). `helperSha` lets the
 * admin check the copied file against the one the panel ships.
 */
export function installCommands(user: string, publicKey: string | null, helperSha: string | null): string {
  const key = publicKey ?? "<public key of the edge>";
  return [
    "apt install jq nftables iproute2 wireguard-tools conntrack",
    `id ${user} >/dev/null 2>&1 || useradd --system --create-home --shell /bin/sh ${user}`,
    `install -d -m 700 -o ${user} -g ${user} ~${user}/.ssh`,
    `echo '${key}' >> ~${user}/.ssh/authorized_keys`,
    `chown ${user}: ~${user}/.ssh/authorized_keys && chmod 600 ~${user}/.ssh/authorized_keys`,
    ...(helperSha ? [`echo '${helperSha}  kisavm-edge' | sha256sum -c -`] : []),
    `install -m 755 -o root -g root kisavm-edge ${EDGE_HELPER}`,
    `echo '${sudoersLine(user)}' > /etc/sudoers.d/kisavm-edge`,
    "chmod 440 /etc/sudoers.d/kisavm-edge && visudo -cf /etc/sudoers.d/kisavm-edge",
  ].join("\n");
}

export type EdgeHealth = "run" | "fault" | "idle";

/** LED of an edge: idle until trusted, fault after a failed push. */
export function edgeHealth(e: Pick<Edge, "active" | "syncOk">): EdgeHealth {
  if (!e.active) return "idle";
  return e.syncOk === 0 ? "fault" : "run";
}

/** Blocking findings first, then warnings, then the rest. */
export function sortChecks(list: readonly EdgeCheck[]): EdgeCheck[] {
  const rank = (c: EdgeCheck) => (c.ok ? 3 : c.level === "error" ? 0 : c.level === "warn" ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b));
}

/** Numeric order of dotted quads (unparsable last). */
export function compareIp(a: string, b: string): number {
  return (parseIpv4(a) ?? Infinity) - (parseIpv4(b) ?? Infinity);
}

export function sortIps(list: readonly PublicIp[]): PublicIp[] {
  return [...list].sort((a, b) => (a.edgeName ?? "").localeCompare(b.edgeName ?? "") || compareIp(a.address, b.address));
}

/** VMs that can receive an address (none already). */
export function assignableVms(vms: readonly VM[]): VM[] {
  return vms.filter((v) => !v.publicIp).sort((a, b) => a.name.localeCompare(b.name));
}

/** Free addresses whose edge serves `node`. */
export function freeIpsForNode(ips: readonly PublicIp[], edges: readonly Edge[], node: string): PublicIp[] {
  const ok = new Set(edges.filter((e) => e.node === node && e.active).map((e) => e.id));
  return sortIps(ips.filter((i) => !i.vm && ok.has(i.edgeId)));
}

/** "Unreachable edge" refusal of a release: offer the forced variant. */
export function isEdgeRefusal(status: number, msg: string): boolean {
  return status === 502 && /edge could not be updated/i.test(msg);
}
