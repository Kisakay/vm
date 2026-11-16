import { serverCmd } from "./server-cmd.js";
const VM_SRC = (process.env.VM_SRC ?? new URL("..", import.meta.url).pathname).replace(/\/+$/, "");
import { spawn, execSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { unlinkSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
const HTTP_PORT = 13564;
const T = tmpdir() + "/e2e-acct-" + process.pid;
const USERS_DB = T + "/users.db";
const SSH_DIR = T + "/ssh";
const KH = T + "/known_hosts";
const STATE = T + "/hvstate";
execSync(`rm -rf ${T}; mkdir -p ${T} ${SSH_DIR} ${STATE}`);
// Throwaway host key for the fake keyscan (real key => real fingerprint).
execSync(`ssh-keygen -t ed25519 -N "" -f ${T}/fakehost -C fake >/dev/null 2>&1`);
const pub = (await (await import("node:fs")).readFileSync(`${T}/fakehost.pub`, "utf8")).trim().split(/\s+/);
writeFileSync(`${T}/publine`, `fakehv ${pub[0]} ${pub[1]}\n`);
const srv = spawn(...serverCmd(VM_SRC), {
  env: {
    ...process.env, PATH: VM_SRC + "/tests/fakebin-hv:" + process.env.PATH,
    PORT: String(HTTP_PORT), HOST: "127.0.0.1", VM_API_KEY: "d".repeat(40),
    USERS_DB_FILE: USERS_DB, AUDIT_FILE: "", AVATAR_DIR: T + "/avatars",
    SSH_KEY_FILE: SSH_DIR + "/id_hv", SSH_KNOWN_HOSTS_FILE: KH,
    FAKE_STATE: STATE, FAKE_PUBLINE: T + "/publine",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
process.on("exit", () => { try { srv.kill("SIGKILL"); } catch {} });
// Robust boot wait: the "[auth]" log is emitted ~200 ms BEFORE Bun.serve
// (module init under load), so we poll the port until an HTTP response.
await new Promise<void>((resolve, reject) => {
  const to = setTimeout(() => reject(new Error("timeout")), 30000);
  srv.stderr.on("data", () => {});
  srv.on("exit", (c) => reject(new Error("exit=" + c)));
  (async () => {
    for (let i = 0; i < 300; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${HTTP_PORT}/api/onboarding`);
        if (r.ok) { clearTimeout(to); resolve(); return; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
});
let fails = 0;
const ok = (c: boolean, l: string) => { console.log((c ? "ok  - " : "FAIL- ") + l); if (!c) fails++; };
const API = `http://127.0.0.1:${HTTP_PORT}`;
const KEY = "d".repeat(40);
const J = (m: string, p: string, b?: unknown, k = KEY) =>
  fetch(API + p, { method: m, headers: { "Content-Type": "application/json", Authorization: "Bearer " + k }, body: b === undefined ? undefined : JSON.stringify(b) }).then((r) => r.json() as Promise<any>);

// ---- Onboarding ----
ok((await J("GET", "/api/onboarding", undefined, "")).needed === true, "onboarding required on empty database");
ok((await J("POST", "/api/onboarding/admin", { first_name: "A", last_name: "Root", email: "root@ex.com", password: "x" }, "")).ok !== true, "onboarding weak password rejected");
const adm = await J("POST", "/api/onboarding/admin", { first_name: "Ada", last_name: "Root", email: "root@ex.com", password: "GoodPassword123" }, "");
ok(adm.ok && adm.setupToken?.length >= 32, "onboarding admin created + setupToken");
const ST = adm.setupToken;
ok((await J("POST", "/api/onboarding/admin", { first_name: "X", last_name: "Y", email: "x@ex.com", password: "GoodPassword123" }, "")).ok !== true, "2nd onboarding admin rejected (409)");
// Incident 2026-10-10: a dead hypervisor must never overwrite legacy.
const dead = await J("POST", "/api/onboarding/hypervisor", { setupToken: ST, name: "default", uri: "qemu+ssh://root@dead.invalid/system", ssh: "root@dead.invalid", pool: "default" }, "");
ok(dead.ok !== true, "onboarding dead hv rejected (no write)");
{
  const { openUsersDb: openDb2, getHypervisor: getHv2 } = await import(VM_SRC + "/tests/support/users.ts");
  openDb2(USERS_DB);
  ok(getHv2("legacy")?.uri === "", "legacy intact after rejection (still local)");
}
ok((await J("POST", "/api/onboarding/hypervisor", { setupToken: "nope" }, "")).ok !== true, "invalid setupToken rejected");
const oh = await J("POST", "/api/onboarding/hypervisor", { setupToken: ST, name: "default", uri: "", ssh: "", pool: "default" }, "");
ok(oh.ok && oh.test?.virshOk === true, "onboarding local hv tested");
ok((await J("POST", "/api/onboarding/finish", { setupToken: "nope" }, "")).ok !== true, "finish with bad token rejected");
ok((await J("POST", "/api/onboarding/finish", { setupToken: ST }, "")).ok === true, "onboarding finished");
ok((await J("GET", "/api/onboarding", undefined, "")).needed === false, "onboarding not required afterwards");

// ---- Admin login + profile ----
const login = await J("POST", "/api/auth/user-login", { email: "root@ex.com", password: "GoodPassword123" }, "");
ok(login.ok && login.role === "admin" && login.first_name === "Ada", "admin login (role + profile)");
const S = login.session;
ok((await J("PUT", "/api/auth/profile", { first_name: "", last_name: "X" }, S)).ok !== true, "empty profile rejected");
ok((await J("PUT", "/api/auth/profile", { first_name: "Ada", last_name: "Lovelace" }, S)).ok === true, "profile updated");
ok((await J("GET", "/api/auth/verify", undefined, S)).last_name === "Lovelace", "verify returns the profile");
ok((await J("GET", "/api/auth/verify", undefined, S)).user_id?.length === 16, "verify returns user_id");

// ---- Avatar ----
const badAv = new FormData();
badAv.append("avatar", new File(["<svg></svg>"], "x.svg", { type: "image/svg+xml" }));
const badR = await (await fetch(API + "/api/auth/avatar", { method: "POST", headers: { Authorization: "Bearer " + S }, body: badAv })).json() as any;
ok(badR.ok !== true, "svg avatar rejected");
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const goodAv = new FormData();
goodAv.append("avatar", new File([png as unknown as BlobPart], "a.png", { type: "image/png" }));
const goodR = await (await fetch(API + "/api/auth/avatar", { method: "POST", headers: { Authorization: "Bearer " + S }, body: goodAv })).json() as any;
ok(goodR.ok === true, "png avatar accepted");
const avId = (await J("GET", "/api/auth/verify", undefined, S)).user_id;
ok((await fetch(API + "/api/avatar/me", { headers: { Authorization: "Bearer " + S } })).status === 200, "GET avatar/me 200");
ok(avId && (await fetch(API + "/api/avatar/" + avId)).status === 200, "GET public avatar by id (img without auth)");
ok((await fetch(API + "/api/avatar/zzz")).status === 401, "GET avatar without auth rejected");
ok((await fetch(API + "/api/avatar/0000000000000000", { headers: { Authorization: "Bearer " + S } })).status === 404, "GET avatar unknown id 404");
ok((await J("DELETE", "/api/auth/avatar", undefined, S)).ok === true, "avatar deleted");
ok((await fetch(API + "/api/avatar/me", { headers: { Authorization: "Bearer " + S } })).status === 404, "avatar 404 after deletion");

// ---- Sessions ----
const s1 = await J("GET", "/api/auth/sessions", undefined, S);
ok(s1.ok && s1.sessions?.length === 1 && s1.sessions[0].current === true, "sessions: 1 current");
const login2 = await J("POST", "/api/auth/user-login", { email: "root@ex.com", password: "GoodPassword123" }, "");
const S2 = login2.session;
const other = ((await J("GET", "/api/auth/sessions", undefined, S)).sessions as any[]).find((x) => !x.current);
ok(other?.id?.length === 16, "sessions: 2nd listed with id");
ok((await J("DELETE", `/api/auth/sessions/${other.id}`, undefined, S)).ok === true, "other session revoked");
ok((await J("GET", "/api/auth/verify", undefined, S2)).ok !== true, "revoked session → 401");
ok((await J("DELETE", "/api/auth/sessions/" + ((await J("GET", "/api/auth/sessions", undefined, S)).sessions as any[])[0].id, undefined, S)).ok !== true, "current session not revocable (400)");
// ---- Sessions: rename ----
const rn1: any = await J("PUT", `/api/auth/sessions/${(await J("GET", "/api/auth/sessions", undefined, S)).sessions[0].id}`, { label: "MacBook living room" }, S);
ok(rn1.ok === true && rn1.label === "MacBook living room", "rename session");
const rnList: any = await J("GET", "/api/auth/sessions", undefined, S);
ok(rnList.sessions?.[0]?.label === "MacBook living room", "label read back in list");
ok((await J("PUT", `/api/auth/sessions/${rnList.sessions[0].id}`, { label: "x".repeat(70) }, S)).label?.length === 64, "long label truncated to 64");
ok((await J("PUT", "/api/auth/sessions/ffffffffffffffff", { label: "nope" }, S)).ok !== true, "rename unknown session → 404");
// ---- Sessions: client (browser/OS/device/language from the headers) ----
const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const lgChrome: any = await (
  await fetch(API + "/api/auth/user-login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": CHROME_UA, "Accept-Language": "fr-FR,fr;q=0.9" },
    body: JSON.stringify({ email: "root@ex.com", password: "GoodPassword123" }),
  })
).json();
ok(lgChrome.ok === true && !!lgChrome.session, "login with custom UA");
const mine = ((await J("GET", "/api/auth/sessions", undefined, lgChrome.session)).sessions as any[]).find((x) => x.current);
ok(mine?.client?.browser === "Chrome 131" && mine?.client?.os === "Windows" && mine?.client?.device === "desktop" && mine?.client?.lang === "fr-FR", "session exposes the parsed client");

// ---- Admin management ----
const cu = await J("POST", "/api/users", { email: "u2@ex.com", first_name: "U", last_name: "Two", role: "user" });
ok(cu.ok && cu.user?.role === "user", "user creation with profile");
const U2 = cu.user.id;
ok((await J("POST", "/api/users", { email: "u2@ex.com" })).ok !== true, "duplicate email rejected");
ok((await J("PUT", `/api/users/${U2}`, { role: "super" })).ok !== true, "invalid role rejected");
ok((await J("PUT", `/api/users/${U2}`, { role: "admin" })).ok === true, "promotion admin");
ok((await J("PUT", `/api/users/${U2}`, { email: "root@ex.com" })).ok !== true, "duplicate email rejected");
// self-demotion forbidden (root admin session)
const meId = (login as any).session ? (await J("GET", "/api/users")).users.find((u: any) => u.email === "root@ex.com").id : "";
ok((await J("PUT", `/api/users/${meId}`, { role: "user" }, S)).ok !== true, "self-demotion rejected");
// last admin: demote U2 (2 admins) ok, then root becomes last -> rejected
ok((await J("PUT", `/api/users/${U2}`, { role: "user" })).ok === true, "demotion of 2nd admin ok");
ok((await J("PUT", `/api/users/${meId}`, { role: "user" }, S)).ok !== true, "last admin protected");
// reset + login user2
const rst = await J("POST", `/api/users/${U2}/reset`);
ok(rst.ok && rst.inviteUrl?.includes("#/set-password?token="), "admin reset → link");
const token = rst.inviteUrl.split("token=")[1];
ok((await J("POST", "/api/auth/set-password", { token, password: "OtherPassword123" }, "")).ok === true, "set-password via reset");
// Short mail link (/r/<token>) → redirect to the SPA page.
const shortR = await fetch(`${API}/r/${token}`, { redirect: "manual" });
ok(shortR.status === 302 && (shortR.headers.get("location") ?? "") === `/#/set-password?token=${token}`, "short link /r/<token> → redirect");
// A link already served must not stay valid; the code lets the UI
// offer "resend a link" instead of a dead end.
const reused: any = await J("POST", "/api/auth/set-password", { token, password: "OtherPassword123" }, "");
ok(reused.ok !== true && reused.code === "invalid", "token already used → code invalid");
const lu2 = await J("POST", "/api/auth/user-login", { email: "u2@ex.com", password: "OtherPassword123" }, "");
ok(lu2.ok && lu2.role === "user", "user2 login after reset");
// assignment + hard delete with transfer
ok((await J("PUT", `/api/users/${U2}/vms`, { vms: [{ vm: "testvm" }] })).ok === true, "vm assignment to user2");
ok((await J("DELETE", `/api/users/${U2}?hard=true`)).ok !== true, "hard delete without transfer rejected");
ok((await J("DELETE", `/api/users/${U2}?hard=true&transfer=${meId}`)).ok === true, "hard delete with transfer");
const usersAfter = await J("GET", "/api/users");
ok(!usersAfter.users?.some((u: any) => u.id === U2), "user2 deleted");
ok(usersAfter.users?.find((u: any) => u.id === meId)?.vms?.includes("testvm") === true, "vm transferred to root");
ok((await J("GET", "/api/auth/verify", undefined, lu2.session)).ok !== true, "deleted user's sessions revoked");

// ---- Hypervisors ----
const hvs0 = await J("GET", "/api/hypervisors");
ok(hvs0.ok && hvs0.hypervisors?.some((h: any) => h.id === "legacy"), "legacy imported from Nix/env");
ok((await J("POST", "/api/hypervisors", { name: "bad name!", uri: "", ssh: "", pool: "default" })).ok !== true, "invalid node name rejected");
const hc = await J("POST", "/api/hypervisors", { name: "hv2", uri: "qemu+ssh://root@fakehv/system", ssh: "root@fakehv", pool: "default" });
ok(hc.ok && hc.hypervisor?.id, "node creation (inactive)");
const HID = hc.hypervisor.id;
ok(existsSync(`${SSH_DIR}/hv-${HID}`) && existsSync(`${SSH_DIR}/hv-${HID}.pub`), "dedicated key generated");
const ht = await J("POST", `/api/hypervisors/${HID}/test`);
ok(ht.ok && ht.test?.fingerprint?.startsWith("SHA256:") && ht.test?.virshOk && ht.test?.sshOk && ht.test?.trusted === false, "node test (fingerprint + reachable, not trusted)");
ok((await J("POST", `/api/hypervisors/${HID}/trust`, { fingerprint: "SHA256:FAKE" })).ok !== true, "trust with wrong fingerprint rejected");
ok((await J("POST", `/api/hypervisors/${HID}/trust`, { fingerprint: ht.test.fingerprint })).ok === true, "trust correct fingerprint");
const hvs1 = await J("GET", "/api/hypervisors");
ok(hvs1.hypervisors?.find((h: any) => h.id === HID)?.active === 1, "node activated after trust");
// Nix fallback: disabling a node never cuts the panel.
ok((await J("PUT", `/api/hypervisors/${HID}`, { active: false })).ok === true, "toggle off");
const hvsOff = await J("GET", "/api/hypervisors");
ok(hvsOff.hypervisors?.some((h: any) => h.id === HID && h.active === 0), "inactive node listed");
ok(hvsOff.hypervisors?.some((h: any) => h.id === "legacy"), "fallback: legacy still served");
ok((await J("POST", "/api/hypervisors/reload")).ok === true, "reload with inactive");
ok((await J("PUT", `/api/hypervisors/${HID}`, { active: true })).ok === true, "toggle on");
// Regression: the "legacy" id (non-hex) must match the :id routes (404 "unknown route" otherwise).
ok((await J("PUT", "/api/hypervisors/legacy", { active: true })).ok === true, "toggle on legacy (id non-hex)");
const hvsLeg = await J("GET", "/api/hypervisors");
ok(hvsLeg.hypervisors?.find((h: any) => h.id === "legacy")?.active === 1, "legacy active listed");
ok((await J("PUT", `/api/hypervisors/${HID}`, { name: "hv2b", uri: "qemu+ssh://root@fakehv/system", ssh: "root@fakehv", pool: "default" })).ok === true, "node rename");
ok((await J("POST", "/api/hypervisors/reload")).ok === true, "reload HV");
writeFileSync(`${STATE}/vms`, "somevm\n");
ok((await J("DELETE", `/api/hypervisors/${HID}`)).ok !== true, "deletion of node with VMs rejected");
execSync(`rm -f ${STATE}/vms`);
ok((await J("DELETE", `/api/hypervisors/${HID}`)).ok === true, "deletion of empty node");
ok(!existsSync(`${SSH_DIR}/hv-${HID}`), "node key deleted");
ok((await J("GET", "/api/hypervisors")).hypervisors?.every((h: any) => h.id !== HID) === true, "node gone from the list");

// ---- TOTP: setup alone enables nothing (lockout non-regression) ----
function b32dec(s: string): Buffer {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of s.replace(/=+$/, "").toUpperCase()) {
    const v = abc.indexOf(c);
    if (v < 0) throw new Error("base32");
    bits += v.toString(2).padStart(5, "0");
  }
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totpNow(secret: string): string {
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac("sha1", b32dec(secret)).update(ctr).digest();
  const o = h[h.length - 1] & 0xf;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1000000)).padStart(6, "0");
}
const ts0: any = await J("GET", "/api/auth/totp-setup", undefined, S);
ok(ts0.ok && !!ts0.secret && ts0.url?.startsWith("otpauth://"), "totp setup → secret + url");
const lplain: any = await J("POST", "/api/auth/user-login", { email: "root@ex.com", password: "GoodPassword123" }, "");
ok(lplain.ok === true && !!lplain.session, "setup only: login without code OK");
ok((await J("POST", "/api/auth/totp-enable", { code: "000000" }, S)).ok !== true, "enable with wrong code rejected");
const lplain2: any = await J("POST", "/api/auth/user-login", { email: "root@ex.com", password: "GoodPassword123" }, "");
ok(lplain2.ok === true, "after failure: still without code");
const ts1: any = await J("GET", "/api/auth/totp-setup", undefined, S);
ok((await J("POST", "/api/auth/totp-enable", { code: totpNow(ts1.secret) }, S)).ok === true, "enable bon code");
const lnototp: any = await J("POST", "/api/auth/user-login", { email: "root@ex.com", password: "GoodPassword123" }, "");
ok(lnototp.ok !== true, "TOTP active: login without code rejected");
const ltotp: any = await J("POST", "/api/auth/user-login", { email: "root@ex.com", password: "GoodPassword123", totp: totpNow(ts1.secret) }, S);
ok(ltotp.ok === true && !!ltotp.session, "login with code OK");
ok((await J("POST", "/api/auth/totp-disable", { password: "wrong-pass" }, S)).ok !== true, "disable with wrong password rejected");
ok((await J("POST", "/api/auth/totp-disable", { password: "GoodPassword123" }, S)).ok === true, "TOTP disabled");
const lplain3: any = await J("POST", "/api/auth/user-login", { email: "root@ex.com", password: "GoodPassword123" }, "");
ok(lplain3.ok === true, "after disable: without code OK");

// ---- Email: change with a code sent to the new email (SMTP off → code in the response) ----
ok((await J("POST", "/api/auth/email-request", { email: "root@ex.com" }, S)).ok !== true, "identical email rejected");
ok((await J("POST", "/api/auth/email-request", { email: "not-an-email" }, S)).ok !== true, "invalid email rejected");
const erq: any = await J("POST", "/api/auth/email-request", { email: "newroot@ex.com" }, S);
ok(erq.ok === true && erq.mailed === false && /^\d{6}$/.test(erq.code ?? ""), "code generated (SMTP off)");
ok((await J("POST", "/api/auth/email-confirm", { code: "000000" }, S)).ok !== true, "wrong code rejected");
const ecf: any = await J("POST", "/api/auth/email-confirm", { code: erq.code }, S);
ok(ecf.ok === true && ecf.email === "newroot@ex.com", "email changed");
ok((await J("POST", "/api/auth/email-confirm", { code: erq.code }, S)).ok !== true, "single-use code");
ok((await J("GET", "/api/auth/verify", undefined, S)).email === "newroot@ex.com", "verify returns the new email");
const lnew: any = await J("POST", "/api/auth/user-login", { email: "newroot@ex.com", password: "GoodPassword123" }, "");
ok(lnew.ok === true, "login with new email");
srv.kill();
execSync(`rm -rf ${T}`);
if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e accounts OK");
