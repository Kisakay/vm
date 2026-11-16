import { serverCmd } from "./server-cmd.js";
// E2E cloud-init : validation, mkisofs seed, overlay backing, --import, migration guard, cleanup.
// Usage: bun tests/e2e-cloud.ts (from the repo root, local mode + fakebin-cloud)
import { spawn, execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";

const VM_SRC = (process.env.VM_SRC ?? new URL("..", import.meta.url).pathname).replace(/\/+$/, "");
const HTTP_PORT = 13566;
const T = tmpdir() + "/e2e-cloud-" + process.pid;
const USERS_DB = T + "/users.db";
const IMG = T + "/img";
const ISO = T + "/iso";
const STATE = T + "/hvstate";
execSync(`rm -rf ${T}; mkdir -p ${T} ${IMG} ${ISO} ${STATE}`);
// Simulated Debian base (the real fetch is covered manually: 600 MB).
writeFileSync(ISO + "/base-debian13.qcow2", "FAKE-QCOW2-BASE");

let fails = 0;
const ok = (c: boolean, label: string) => {
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

const srv = spawn(...serverCmd(VM_SRC), {
  env: {
    ...process.env,
    PATH: VM_SRC + "/tests/fakebin-cloud:" + process.env.PATH,
    FAKE_STATE: STATE,
    PORT: String(HTTP_PORT),
    HOST: "127.0.0.1",
    VM_API_KEY: "d".repeat(40),
    USERS_DB_FILE: USERS_DB,
    AUDIT_FILE: "",
    IMAGE_DIR: IMG,
    ISO_DIR: ISO,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
process.on("exit", () => { try { srv.kill("SIGKILL"); } catch {} });
await new Promise<void>((resolve, reject) => {
  const to = setTimeout(() => reject(new Error("startup timeout")), 15000);
  let out = "";
  const done = () => { clearTimeout(to); resolve(); };
  srv.stderr.on("data", (d: Buffer) => { out += d.toString(); if (/KisaVM on|KisaVM \S+ on http/.test(out)) done(); });
  srv.stdout.on("data", (d: Buffer) => { out += d.toString(); if (/KisaVM on|KisaVM \S+ on http/.test(out)) done(); });
  srv.on("exit", (c) => reject(new Error("server exit=" + c)));
});
ok(true, "server started (local + fakebin-cloud)");

// Accounts for the pending setup (separate connection, as in prod).
const { openUsersDb: openUdb, createUser: mkUser, setUserPassword: setPw } = await import(VM_SRC + "/tests/support/users.ts");
openUdb(USERS_DB);
const U1 = mkUser("owner@ex.com");
await setPw(U1.id, await Bun.password.hash("GoodPassword123"));
const U2 = mkUser("other2@ex.com");
await setPw(U2.id, await Bun.password.hash("GoodPassword123"));

const API = `http://127.0.0.1:${HTTP_PORT}`;
const KEY = "d".repeat(40);
const post = async (path: string, body: unknown, key = KEY) =>
  (await fetch(API + path, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: JSON.stringify(body) })).json() as any;
const get = async (path: string, key = KEY) =>
  (await fetch(API + path, { headers: { Authorization: "Bearer " + key } })).json() as any;
const KEY1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";
const cloud = (over: Record<string, unknown> = {}) => ({
  distro: "debian-13", hostname: "web-prod", username: "soren", sshKeys: [KEY1], sudo: true, ...over,
});
const vols = () => {
  try {
    return execSync(`ls ${STATE}/vols 2>/dev/null`).toString().trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

// 1. Validations: nothing is written.
for (const [label, body] of [
  ["invalid method", { name: "x1", method: "cdrom", iso: "a.iso" }],
  ["unknown distro", { name: "x1", method: "cloud", cloud: cloud({ distro: "archlinux" }) }],
  ["uppercase hostname", { name: "x1", method: "cloud", cloud: cloud({ hostname: "Web" }) }],
  ["username root", { name: "x1", method: "cloud", cloud: cloud({ username: "root" }) }],
  ["username image (debian)", { name: "x1", method: "cloud", cloud: cloud({ username: "debian" }) }],
  ["zero keys", { name: "x1", method: "cloud", cloud: cloud({ sshKeys: [] }) }],
  ["zero keys + password too long", { name: "x1", method: "cloud", cloud: cloud({ sshKeys: [], password: "a".repeat(73) }) }],
  ["injection key", { name: "x1", method: "cloud", cloud: cloud({ sshKeys: [KEY1, "$(reboot)"] }) }],
] as Array<[string, unknown]>) {
  const r: any = await post("/api/vms", body);
  ok(r.ok !== true, "400 " + label);
}
ok(vols().length === 0, "no volume after rejections");

// 2. Base absent (ubuntu) → actionable 400.
const nobase: any = await post("/api/vms", { name: "ub", method: "cloud", cloud: cloud({ distro: "ubuntu-24.04", hostname: "ub", username: "soren" }) });
ok(nobase.ok !== true && String(nobase.error ?? "").includes("cloud-images/fetch"), "missing base → 400 with instructions");

// 2b. Catalog + fetch: validation without downloading.
execSync(`mkdir -p ${STATE}/vols && touch ${STATE}/vols/base-debian13.qcow2`);
const ci: any = await get("/api/cloud-images");
ok(ci.ok === true && ci.images?.find((i: any) => i.id === "debian-13")?.present === true, "GET cloud-images (base present)");
ok(ci.images?.find((i: any) => i.id === "ubuntu-24.04")?.present !== true, "GET cloud-images (ubuntu absent)");
const cif: any = await post("/api/cloud-images/fetch", { distro: "whatever" });
ok(cif.ok !== true, "fetch unknown distro → 400");

// 2c. File on disk but invisible to libvirt (no rescan): the wizard
// stayed stuck on "base image missing" even after a successful download.
execSync(`mkdir -p ${STATE}/pool && rm -f ${STATE}/vols/base-ubuntu24.04.qcow2`);
writeFileSync(`${STATE}/pool/base-ubuntu24.04.qcow2`, "FAKE-QCOW2-BASE");
const ci2: any = await get("/api/cloud-images");
ok(ci2.images?.find((i: any) => i.id === "ubuntu-24.04")?.present !== true, "without rescan: base on disk stays absent (bug repro)");
const cfetch: any = await post("/api/cloud-images/fetch", { distro: "ubuntu-24.04" });
ok(cfetch.ok === true && cfetch.cached === true, "fetch on base already on disk → cached + rescan");
const ci3: any = await get("/api/cloud-images");
ok(ci3.images?.find((i: any) => i.id === "ubuntu-24.04")?.present === true, "after rescan: base visible");

// 2d. Non-writable pool → actionable 500 BEFORE any download
// (e.g. Permission denied on the hv: no more 300 MB loop → failure).
const dlBefore: any = await get("/api/cloud-images");
execSync(`chmod 555 ${STATE}/pool`);
const noperm: any = await post("/api/cloud-images/fetch", { distro: "debian-13" });
execSync(`chmod 755 ${STATE}/pool`);
ok(noperm.ok !== true && String(noperm.error ?? "").includes("writable"), "pool not writable → actionable 500");
const dlAfter: any = await get("/api/cloud-images");
ok((dlAfter.downloads?.length ?? 0) === (dlBefore.downloads?.length ?? 0), "no job started when writable");

// 3. Cloud creation OK.
const created: any = await post("/api/vms", { name: "web-prod", method: "cloud", diskSize: "20G", memory: "2G", cpu: 1, cloud: cloud() });
ok(created.ok === true && created.method === "cloud" && /^[0-9a-f-]{36}$/.test(created.id ?? ""), "cloud creation → uuid");
const vmId = created.id as string;

// 4. mkisofs seed: cidata + grafts + safe user-data content.
const mkLines = readFileSync(`${STATE}/mkisofs.args`, "utf8").split("\n");
ok(mkLines.includes("-volid") && mkLines[mkLines.indexOf("-volid") + 1] === "cidata", "seed volid cidata");
const ud = readFileSync(`${STATE}/user-data`, "utf8");
ok(ud.includes('hostname: "web-prod"') && ud.includes('- name: "soren"'), "user-data hostname + user");
ok(ud.includes(KEY1) && ud.includes("ssh_pwauth: false"), "user-data key intact + SSH-only");
ok(ud.includes('passwd: "!"'), "user-data password locked");
ok(ud.includes("99-panel-serial.cfg") && ud.includes("[update-grub]"), "user-data serial grub + update-grub");
ok(!ud.includes("password"), "user-data without password");
ok(ud.includes("serial-getty@ttyS0"), "user-data serial getty (SSH proxy)");
const md = readFileSync(`${STATE}/meta-data`, "utf8");
ok(md.includes(`instance-id: "${vmId}"`) && md.includes('local-hostname: "web-prod"'), "meta-data uuid + hostname");

// 3b. Console password (zero keys): bcrypt hash in seed, never in clear,
// SSH still keys-only.
const pwc: any = await post("/api/vms", { name: "web-pw", method: "cloud", diskSize: "20G", memory: "2G", cpu: 1, cloud: cloud({ hostname: "web-pw", sshKeys: [], password: "zk9" }) });
ok(pwc.ok === true, "cloud creation simple password without key");
const udPw = readFileSync(`${STATE}/user-data`, "utf8");
ok(udPw.includes("$2b$") && !udPw.includes("zk9"), "seed: bcrypt hash, never in clear");
ok(udPw.includes("ssh_pwauth: false"), "SSH stays keys-only with password");

// 5. virt-install: --import, cdrom seed, serial, no --cdrom ISO.
const viArgs = readFileSync(`${STATE}/virt-install-${vmId}.args`, "utf8").split("\n");
const has = (a: string) => viArgs.includes(a);
ok(has("--import") && !has("--cdrom"), "--import without --cdrom ISO");
ok(viArgs.some((a) => a.startsWith("path=") && a.includes("-seed.iso") && a.includes("device=cdrom")), "seed attached as cdrom");
ok(has("--serial") && has("--console"), "serial kept");
ok(viArgs.some((a) => a.startsWith("path=") && a.endsWith(".qcow2,format=qcow2")), "overlay disk");

// 6. Overlay: backing to the base (qemu-img -b locally, --backing-vol remotely).
const qemuLog = readFileSync(`${STATE}/qemu-img.log`, "utf8").split("\n");
ok(qemuLog.includes("-b") && qemuLog.some((a) => a.includes("base-debian13.qcow2")), "overlay backing to the base");
ok(existsSync(`${ISO}/${vmId}-seed.iso`), "seed persisted (repeatable boot)");

// 7. Migration cleanly refused (backing store).
// (Locally the volume is not a libvirt vol: we simulate the backing,
//  as vol-dumpxml would report it on a remote hv.)
execSync(`mkdir -p ${STATE}/vols && echo "backing=base-debian13.qcow2" > ${STATE}/vols/${vmId}.qcow2.meta`);
const mg: any = await post(`/api/vms/${vmId}/migrate`, { dest: "qemu+ssh://x/y" });
ok(mg.ok !== true && String(mg.error ?? "").includes("overlay"), "migrate overlay → explicit 400");

// 8. virt-install failure → full rollback.
execSync(`touch ${STATE}/virt-install-fail`);
const volsBefore = vols().sort().join(",");
const isoBefore = execSync(`ls ${ISO}`).toString().trim().split("\n").sort().join(",");
const ko: any = await post("/api/vms", { name: "web-ko", method: "cloud", cloud: cloud({ hostname: "web-ko" }) });
ok(ko.ok !== true, "virt-install KO → 500");
ok(vols().sort().join(",") === volsBefore, "no leftover volume after rollback");
ok(execSync(`ls ${ISO}`).toString().trim().split("\n").sort().join(",") === isoBefore, "seed rolled back");
execSync(`rm -f ${STATE}/virt-install-fail`);
const re: any = await post("/api/vms", { name: "web-ko", method: "cloud", cloud: cloud({ hostname: "web-ko" }) });
ok(re.ok === true, "display released after rollback");

// 9. ISO non-regression.
const iso: any = await post("/api/vms", { name: "iso-vm", iso: "/srv/isos/debian.iso", diskSize: "20G", memory: "2G", cpu: 1 });
ok(iso.ok === true && iso.method !== "cloud", "ISO creation unchanged");
const viIso = readFileSync(`${STATE}/virt-install-${iso.id}.args`, "utf8").split("\n");
ok(!viIso.includes("--import") && viIso.includes("--cdrom"), "ISO: --cdrom without --import");

// 10. DELETE cloud: overlay + seed cleaned up.
const del: any = await (await fetch(API + `/api/vms/${vmId}?deleteStorage=true`, { method: "DELETE", headers: { Authorization: "Bearer " + KEY } })).json();
ok(del.ok === true, "DELETE cloud ok");
ok(!existsSync(`${ISO}/${vmId}-seed.iso`), "seed deleted on DELETE");
ok(!vols().includes(`${vmId}.qcow2`), "overlay deleted on DELETE");

// 11. Delegated pending setup: reservation without domain, finalization by the owner.
const nopend: any = await post("/api/vms", { name: "web-pend", pending: true, diskSize: "20G", memory: "2G", cpu: 1 });
ok(nopend.ok !== true, "pending without owner rejected");
const badown: any = await post("/api/vms", { name: "web-pend", pending: true, owner: "unknown@ex.com" });
ok(badown.ok !== true, "pending with unknown owner rejected");
const pend: any = await post("/api/vms", {
  name: "web-pend", pending: true, diskSize: "20G", memory: "2G", cpu: 1,
  owner: "owner@ex.com", description: "srv de test", expiresAt: "2099-01-01",
});
ok(pend.ok === true && pend.pending === true && !!pend.id, "pending created");
const duppend: any = await post("/api/vms", { name: "web-pend", iso: "/srv/isos/x.iso" });
ok(duppend.ok !== true, "display reserved in pending → 409");
const li: any = await get("/api/vms");
ok(li.pending?.some((p: any) => p.display === "web-pend" && p.description === "test srv"), "pending listed (admin)");
const lgu1: any = await post("/api/auth/user-login", { email: "owner@ex.com", password: "GoodPassword123" }, "");
ok(lgu1.ok === true && !!lgu1.session, "login owner");
const S1 = lgu1.session as string;
const lgu2: any = await post("/api/auth/user-login", { email: "other2@ex.com", password: "GoodPassword123" }, "");
const S2 = lgu2.session as string;
const li1: any = await get("/api/vms", S1);
ok(li1.pending?.length === 1 && li1.pending[0].display === "web-pend", "pending visible to the owner");
ok(li1.vms?.length === 0, "no VM for the owner");
const li2: any = await get("/api/vms", S2);
ok((li2.pending?.length ?? 0) === 0, "pending invisible to others");
const setupOther: any = await post(`/api/vms/pending/${pend.id}/setup`, { method: "cloud", cloud: cloud({ hostname: "x" }) }, S2);
ok(setupOther.ok !== true, "setup by a third party rejected");
const setupBad: any = await post(`/api/vms/pending/${pend.id}/setup`, { method: "cloud", cloud: cloud({ hostname: "Web!" }) }, S1);
ok(setupBad.ok !== true, "invalid setup rejected (pending kept)");
const li1b: any = await get("/api/vms", S1);
ok(li1b.pending?.length === 1, "pending kept after failure");
const setupOk: any = await post(`/api/vms/pending/${pend.id}/setup`, { name: "ignore-moi", method: "iso", iso: "/srv/isos/debian.iso" }, S1);
ok(setupOk.ok === true && setupOk.method === "iso", "ISO setup by the owner (name ignored)");
const li1c: any = await get("/api/vms", S1);
ok((li1c.pending?.length ?? 0) === 0, "pending consumed");
ok(li1c.vms?.some((v: any) => v.name === "web-pend" && v.description === "test srv" && v.expiresAt === "2099-01-01"), "VM created with meta");
execSync(`mkdir -p ${STATE}/running && touch ${STATE}/running/${setupOk.id}`);
// 12. Expiration: stale pending cancelled, expired VM shut down (30 s loop).
const { createPending: mkPend } = await import(VM_SRC + "/tests/support/users.ts");
mkPend({ id: "pend-exp", display: "web-exp", description: "", expiresAt: "2000-01-01", owner: U1.id, cpu: 1, mem: 2, disk: 20, pool: "default", quota: null });
let gone = false;
for (let i = 0; i < 20 && !gone; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  const chk: any = await get("/api/vms");
  gone = !(chk.pending ?? []).some((p: any) => p.display === "web-exp");
}
ok(gone, "stale pending auto-cancelled");
const { setVmMeta: setMeta } = await import(VM_SRC + "/tests/support/users.ts");
setMeta(setupOk.id, { expiresAt: "2000-01-01" });
let off = false;
for (let i = 0; i < 20 && !off; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  off = !existsSync(`${STATE}/running/${setupOk.id}`);
}
ok(off, "expired VM auto-shut down");

srv.kill();

// 11. Remote mode (prod): virsh overlay, seed uploaded, same migrate refusal.
const RPORT = 13567;
const RISO = T + "/remoteiso";
const RDB = T + "/users-r.db";
execSync(`mkdir -p ${RISO} && touch ${T}/ssh-id_hv ${T}/kh`);
const srv2 = spawn(...serverCmd(VM_SRC), {
  env: {
    ...process.env,
    PATH: VM_SRC + "/tests/fakebin-cloud:" + process.env.PATH,
    FAKE_STATE: STATE,
    PORT: String(RPORT),
    HOST: "127.0.0.1",
    VM_API_KEY: "d".repeat(40),
    USERS_DB_FILE: RDB,
    AUDIT_FILE: "",
    IMAGE_DIR: IMG,
    ISO_DIR: ISO,
    LIBVIRT_URI: "qemu+ssh://u@fakehv/system",
    REMOTE_SSH: "u@fakehv",
    REMOTE_ISO_DIRS: RISO,
    SSH_KEY_FILE: `${T}/ssh-id_hv`,
    SSH_KNOWN_HOSTS_FILE: `${T}/kh`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
process.on("exit", () => { try { srv2.kill("SIGKILL"); } catch {} });
await new Promise<void>((resolve, reject) => {
  const to = setTimeout(() => reject(new Error("remote startup timeout")), 15000);
  let out = "";
  const done = () => { clearTimeout(to); resolve(); };
  srv2.stderr.on("data", (d: Buffer) => { out += d.toString(); if (/KisaVM on|KisaVM \S+ on http/.test(out)) done(); });
  srv2.stdout.on("data", (d: Buffer) => { out += d.toString(); if (/KisaVM on|KisaVM \S+ on http/.test(out)) done(); });
  srv2.on("exit", (c) => reject(new Error("remote server exit=" + c)));
});
ok(true, "remote server started");
const API2 = `http://127.0.0.1:${RPORT}`;
const post2 = async (path: string, body: unknown) =>
  (await fetch(API2 + path, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY }, body: JSON.stringify(body) })).json() as any;
const rc: any = await post2("/api/vms", { name: "web-remote", method: "cloud", diskSize: "20G", memory: "2G", cpu: 1, cloud: cloud({ hostname: "web-remote" }) });
ok(rc.ok === true && rc.method === "cloud", "remote cloud creation");
const rid = rc.id as string;
const rvolArgs = readFileSync(`${STATE}/args-vol-create-${rid}.qcow2`, "utf8");
ok(rvolArgs.includes("--backing-vol base-debian13.qcow2") && rvolArgs.includes("--backing-vol-format qcow2"), "remote overlay backing-vol");
ok(existsSync(`${RISO}/${rid}-seed.iso`), "seed uploaded to hv");
const rvi = readFileSync(`${STATE}/virt-install-${rid}.args`, "utf8").split("\n");
ok(rvi.includes("--import") && rvi.some((a) => a.includes(`${rid}-seed.iso`) && a.includes("device=cdrom")), "remote virt-install : seed cdrom + import");
execSync(`echo "backing=base-debian13.qcow2" > ${STATE}/vols/${rid}.qcow2.meta`);
const rmg: any = await post2(`/api/vms/${rid}/migrate`, { dest: "qemu+ssh://x/y" });
ok(rmg.ok !== true && String(rmg.error ?? "").includes("overlay"), "migrate remote overlay → 400");
const rdel: any = await (await fetch(API2 + `/api/vms/${rid}?deleteStorage=true`, { method: "DELETE", headers: { Authorization: "Bearer " + KEY } })).json();
ok(rdel.ok === true, "DELETE remote ok");
ok(!existsSync(`${RISO}/${rid}-seed.iso`), "remote seed deleted");
srv2.kill();

execSync(`rm -rf ${T} ${USERS_DB} ${USERS_DB}-wal ${USERS_DB}-shm ${USERS_DB}-journal`);
if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e cloud OK");
