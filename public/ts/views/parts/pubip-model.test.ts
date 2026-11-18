import { test, expect } from "bun:test";
import { parseIpv4, publicIpProblem, subnetProblem, validIface, sshUser, sudoersLine, installCommands, edgeHealth, sortChecks, compareIp, sortIps, assignableVms, freeIpsForNode, isEdgeRefusal } from "./pubip-model.js";
import type { Edge, PublicIp, VM } from "../../core/types.js";

test("strict IPv4 parsing mirrors the server", () => {
  expect(parseIpv4("11.22.34.85")).toBe(11 * 2 ** 24 + 22 * 2 ** 16 + 34 * 256 + 85);
  expect(parseIpv4("255.255.255.255")).toBe(2 ** 32 - 1);
  for (const bad of ["", "1.2.3", "1.2.3.4.5", "01.2.3.4", "1.2.3.256", "1.2.3.4/32", " 1.2.3.4", "a.b.c.d", "1..2.3", "::1", "1.2.3.-4"]) expect(parseIpv4(bad)).toBeNull();
});

test("public address rule", () => {
  expect(publicIpProblem("11.22.34.85")).toBeNull();
  expect(publicIpProblem(" 11.22.35.9 ")).toBeNull();
  expect(publicIpProblem("100.63.255.255")).toBeNull();
  expect(publicIpProblem("172.32.0.1")).toBeNull();
  for (const p of ["10.0.0.1", "192.168.1.1", "172.16.0.1", "172.31.255.255", "100.64.0.1", "127.0.0.1", "169.254.1.1", "224.0.0.1", "255.255.255.255", "203.0.113.4", "198.18.0.1", "0.1.2.3"]) expect(publicIpProblem(p)).toBe("private");
  expect(publicIpProblem("11.22.34.085")).toBe("format");
  expect(publicIpProblem("2001:db8::1")).toBe("format");
});

test("subnet rule", () => {
  expect(subnetProblem("10.99.1.0/24")).toBeNull();
  expect(subnetProblem("192.168.0.0/16")).toBeNull();
  expect(subnetProblem("10.0.0.0/29")).toBeNull();
  expect(subnetProblem("10.99.1.1/24")).toBe("host_bits");
  expect(subnetProblem("11.22.34.0/24")).toBe("public");
  for (const f of ["10.0.0.0/8", "10.0.0.0/30", "10.99.1.0", "10.99.1.0/024", "x/24", ""]) expect(subnetProblem(f)).toBe("format");
});

test("interfaces and sudoers", () => {
  expect(validIface("ens3") && validIface("wg0") && validIface("enp1s0f1")).toBe(true);
  for (const b of ["", "ENS3", "br-lan", "eth0;", "abcdefghijklmnop"]) expect(validIface(b)).toBe(false);
  expect(sshUser("kisavm@relay.example")).toBe("kisavm");
  expect(sshUser("relay")).toBe("kisavm");
  expect(sudoersLine("kisavm")).toBe("kisavm ALL=(root) NOPASSWD: /usr/local/sbin/kisavm-edge");
});

test("install commands carry the key, checksum and sudoers line", () => {
  const c = installCommands("relay", "ssh-ed25519 AAAA kisavm-edge-relay1", "ab".repeat(32));
  expect(c).toContain("echo 'ssh-ed25519 AAAA kisavm-edge-relay1' >> ~relay/.ssh/authorized_keys");
  expect(c).toContain("echo '" + "ab".repeat(32) + "  kisavm-edge' | sha256sum -c -");
  expect(c).toContain("echo 'relay ALL=(root) NOPASSWD: /usr/local/sbin/kisavm-edge' > /etc/sudoers.d/kisavm-edge");
  expect(c).toContain("visudo -cf /etc/sudoers.d/kisavm-edge");
  expect(installCommands("k", null, null)).not.toContain("sha256sum");
});

test("edge health and check ordering", () => {
  expect(edgeHealth({ active: 0, syncOk: null })).toBe("idle");
  expect(edgeHealth({ active: 1, syncOk: null })).toBe("run");
  expect(edgeHealth({ active: 1, syncOk: 1 })).toBe("run");
  expect(edgeHealth({ active: 1, syncOk: 0 })).toBe("fault");
  const s = sortChecks([
    { id: "a", level: "info", ok: false, detail: "" },
    { id: "b", level: "error", ok: true, detail: "" },
    { id: "c", level: "warn", ok: false, detail: "" },
    { id: "d", level: "error", ok: false, detail: "" },
  ]);
  expect(s.map((x) => x.id)).toEqual(["d", "c", "a", "b"]);
});

const ip = (address: string, edgeId: string, edgeName: string, vm: string | null = null): PublicIp => ({ address, edgeId, edgeName, label: "", notes: "", vm, vmName: vm, hv: vm ? "h2" : null, internal: null, mac: null, nicAdded: 0, dedicated: 0 });
const edge = (id: string, node: string, active = 1): Edge => ({ id, name: id, ssh: "k@h", host: "h", outIface: "ens3", wgIface: "wg0", node, subnet: "10.99.1.0/24", network: "pub-m", active, syncOk: null, syncAt: 0, syncError: "", publicKey: null, ips: 0, assigned: 0 });

test("sorting and filtering", () => {
  expect(compareIp("11.22.34.85", "11.22.35.9")).toBeLessThan(0);
  expect(compareIp("11.22.35.10", "11.22.35.9")).toBeGreaterThan(0);
  expect(sortIps([ip("11.22.35.9", "b", "b"), ip("11.22.34.85", "b", "b"), ip("8.8.8.8", "a", "a")]).map((x) => x.address)).toEqual(["8.8.8.8", "11.22.34.85", "11.22.35.9"]);
  const vms = [{ name: "b", publicIp: null }, { name: "a", publicIp: { address: "11.22.34.85", internal: "10.99.1.2" } }, { name: "c" }] as unknown as VM[];
  expect(assignableVms(vms).map((v) => v.name)).toEqual(["b", "c"]);
  const free = freeIpsForNode([ip("11.22.35.9", "e1", "e1"), ip("11.22.34.85", "e1", "e1", "u1"), ip("8.8.8.8", "e2", "e2"), ip("9.9.9.9", "e3", "e3")], [edge("e1", "h2"), edge("e2", "h3"), edge("e3", "h2", 0)], "h2");
  expect(free.map((x) => x.address)).toEqual(["11.22.35.9"]);
});

test("edge refusal detection", () => {
  expect(isEdgeRefusal(502, "the edge could not be updated, nothing was changed: …")).toBe(true);
  expect(isEdgeRefusal(500, "the edge could not be updated")).toBe(false);
  expect(isEdgeRefusal(502, "something else")).toBe(false);
});
