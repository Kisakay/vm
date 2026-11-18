import { test, expect } from "bun:test";
import { stepsOf, newVmDraft, newCtDraft, nameProblem, quotaOk, validateVmGeneral, validateVmSystem, validateCtGeneral, cloudHostname, vmBody, ctBody, mergeKeys, keyLine, nodeCaps, sliderMax, over } from "./create-model.js";
import type { HostStats } from "../../core/types.js";

test("steps per path", () => {
  expect(stepsOf("vm", true)).toEqual(["kind", "general", "resources", "system"]);
  expect(stepsOf("vm", false)).toEqual(["general", "resources", "system"]);
  expect(stepsOf("ct", true)).toEqual(["kind", "general", "limits", "access"]);
});

test("names: rule, required, unique across machines", () => {
  expect(nameProblem("", [])).toBe("required");
  expect(nameProblem("web prod", [])).toBe("bad_name");
  expect(nameProblem("a".repeat(64), [])).toBe("bad_name");
  expect(nameProblem("Web", ["web"])).toBe("name_taken");
  expect(nameProblem(" web-2 ", ["web"])).toBeNull();
});

test("quota", () => {
  expect(quotaOk("")).toBe(true);
  expect(quotaOk("0")).toBe(true);
  expect(quotaOk("100")).toBe(true);
  expect(quotaOk("101")).toBe(false);
  expect(quotaOk("-1")).toBe(false);
  expect(quotaOk("2.5")).toBe(false);
});

test("VM general step: name, owner required, quota", () => {
  const d = newVmDraft();
  expect(validateVmGeneral(d, [], ["u1"])).toEqual({ name: "required", owner: "owner_required" });
  Object.assign(d, { name: "web", owner: "u1", quota: "500" });
  expect(validateVmGeneral(d, [], ["u1"])).toEqual({ quota: "bad_quota" });
  d.quota = "5";
  expect(validateVmGeneral(d, [], ["u1"])).toEqual({});
  // owner no longer in the account list
  expect(validateVmGeneral(d, [], ["u2"])).toEqual({ owner: "owner_required" });
});

test("VM system step: ISO", () => {
  const d = newVmDraft();
  expect(validateVmSystem(d)).toEqual({ iso: "need_iso" });
  d.isoManual = "/srv/iso/x.iso";
  expect(validateVmSystem(d)).toEqual({});
  d.isoManual = "";
  d.iso = "/var/lib/libvirt/iso/debian.iso";
  expect(validateVmSystem(d)).toEqual({});
  // delegated: nothing to check
  expect(validateVmSystem({ ...newVmDraft(), delegate: true })).toEqual({});
});

test("VM system step: cloud-init", () => {
  const d = { ...newVmDraft(), method: "cloud" as const, name: "Web-Prod" };
  expect(validateVmSystem(d)).toEqual({ username: "required", sshKeys: "need_access" });
  d.username = "root";
  expect(validateVmSystem(d).username).toBe("reserved_username");
  d.username = "Soren";
  expect(validateVmSystem(d).username).toBe("bad_username");
  d.username = "soren";
  d.password = "secret";
  d.password2 = "other";
  expect(validateVmSystem(d)).toEqual({ password2: "password_mismatch" });
  d.password2 = "secret";
  expect(validateVmSystem(d)).toEqual({});
  d.hostname = "-bad";
  expect(validateVmSystem(d)).toEqual({ hostname: "bad_hostname" });
  d.hostname = "";
  expect(cloudHostname(d)).toBe("web-prod");
  d.distro = "gentoo";
  expect(validateVmSystem(d)).toEqual({ distro: "bad_distro" });
});

test("container general step", () => {
  const d = newCtDraft();
  const imgs = [{ id: "debian/13", label: "Debian 13", os: "Debian", cloud: true }];
  expect(validateCtGeneral(d, [], imgs)).toEqual({ name: "required", image: "need_image" });
  Object.assign(d, { name: "ct1", image: "nixos/25.11" });
  expect(validateCtGeneral(d, [], imgs)).toEqual({ image: "need_image" });
  d.image = "debian/13";
  expect(validateCtGeneral(d, ["CT1"], imgs)).toEqual({ name: "name_taken" });
  expect(validateCtGeneral(d, [], imgs)).toEqual({});
});

test("VM bodies: ISO, cloud, delegated", () => {
  const d = { ...newVmDraft("/iso/a.iso"), name: " web ", owner: "u1", quota: "3", description: "  ", pool: "default" };
  expect(vmBody(d)).toEqual({ name: "web", diskSize: "40G", memory: "4G", cpu: 2, pool: "default", owner: "u1", backupQuota: 3, description: undefined, expiresAt: undefined, iso: "/iso/a.iso" });
  expect(vmBody({ ...d, isoManual: "/srv/b.iso" }).iso).toBe("/srv/b.iso");
  expect(vmBody({ ...d, network: "pub-m" }).network).toBe("pub-m");
  expect(vmBody({ ...d, network: "pub-m", method: "cloud" }).network).toBe("pub-m");
  expect("network" in vmBody({ ...d, network: "pub-m", delegate: true })).toBe(false);
  const p = vmBody({ ...d, delegate: true, quota: "" });
  expect(p.pending).toBe(true);
  expect(p.backupQuota).toBeUndefined();
  expect(p.iso).toBeUndefined();
  const c = vmBody({ ...d, method: "cloud", username: "soren", sshKeys: "ssh-ed25519 AAA a@b\n# c\n", sudo: false });
  expect(c.method).toBe("cloud");
  expect(c.cloud).toEqual({ distro: "debian-13", hostname: "web", username: "soren", sshKeys: ["ssh-ed25519 AAA a@b"], password: undefined, sudo: false });
});

test("container body drops keys for images without cloud-init", () => {
  const d = { ...newCtDraft(), name: "ct1", image: "nixos/25.11", sshKeys: "ssh-ed25519 AAA", expiresAt: "2027-01-01" };
  expect(ctBody(d, { id: "nixos/25.11", label: "NixOS", os: "NixOS", cloud: false })).toEqual({ name: "ct1", image: "nixos/25.11", cpu: 2, memory: "1G", disk: "10G", owner: undefined, description: undefined, expiresAt: "2027-01-01", sshKeys: undefined });
  expect(ctBody(d, { id: "debian/13", label: "Debian", os: "Debian", cloud: true }).sshKeys).toEqual(["ssh-ed25519 AAA"]);
});

test("ssh keys helpers", () => {
  expect(mergeKeys("a\nb", ["b", " c ", ""])).toBe("a\nb\nc");
  expect(keyLine({ key: "ssh-ed25519 AAA" })).toBe("ssh-ed25519 AAA");
  expect(keyLine({ key_type: "ssh-rsa", key_b64: "BBB" })).toBe("ssh-rsa BBB");
  expect(keyLine({})).toBe("");
});

test("node capacity hints", () => {
  const host = { info: { "CPU(s)": "8" }, mem: { total: 32 * 1048576, free: 8 * 1048576, buffers: 0, cached: 8 * 1048576 } } as unknown as HostStats;
  const caps = nodeCaps(host, { usage: { capacity: 0, allocation: 0, available: 100 * 1073741824 } });
  expect(caps).toEqual({ cores: 8, memGiB: 32, memFreeGiB: 16, diskFreeGiB: 100 });
  expect(nodeCaps(null, null)).toEqual({ cores: null, memGiB: null, memFreeGiB: null, diskFreeGiB: null });
  expect(sliderMax(16, 8)).toBe(16);
  expect(sliderMax(64, 125.7)).toBe(126);
  expect(sliderMax(500, 1234, 10)).toBe(1240);
  expect(sliderMax(16, null)).toBe(16);
  expect(over(9, 8)).toBe(true);
  expect(over(8, 8)).toBe(false);
  expect(over(99, null)).toBe(false);
});
