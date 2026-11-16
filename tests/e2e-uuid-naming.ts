import { serverCmd } from "./server-cmd.js";
// E2E uuid naming: display in the API, uuid on the libvirt side.
// Usage: bun tests/e2e-uuid-naming.ts (from the repo root)
import { spawn, execSync } from "node:child_process";
import { readFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";

const VM_SRC = (process.env.VM_SRC ?? new URL("..", import.meta.url).pathname).replace(/\/+$/, "");
const VM = VM_SRC;
// Throwaway keys (ssh-keygen): no static fixture.
const TKEYS = tmpdir() + "/e2e-uuidkeys-" + process.pid + "/";
execSync(`rm -rf ${TKEYS}; mkdir -p ${TKEYS}`);
execSync(`ssh-keygen -t ed25519 -N "" -f ${TKEYS}hostkey -C e2e-host >/dev/null 2>&1`);
execSync(`ssh-keygen -t ed25519 -N "" -f ${TKEYS}client -C e2e-client >/dev/null 2>&1`);
const HOSTKEY = TKEYS + "hostkey";
const CLIENT_KEY = TKEYS + "client";
const CLIENT_PUB = readFileSync(TKEYS + "client.pub", "utf8").trim();
const HTTP_PORT = 13563;
const SSH_PORT = 22263;
const USERS_DB = tmpdir() + "/e2e-uuid-" + process.pid + ".db";
const STATE = tmpdir() + "/e2e-uuid-state-" + process.pid;
for (const s of ["", "-wal", "-shm"]) try { unlinkSync(USERS_DB + s); } catch {}
execSync(`rm -rf ${STATE}; mkdir -p ${STATE} ${TKEYS}`);

let fails = 0;
const ok = (c: boolean, label: string) => {
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// User account + panel SSH key.
let userId = "";
{
  const { openUsersDb, createUser, setUserPassword, addUserKey } = await import(VM + "/tests/support/users.ts");
  const { parseSshPubkey } = await import(VM + "/tests/support/lib.ts");
  openUsersDb(USERS_DB);
  const u = createUser("uuid-tester@example.com");
  setUserPassword(u.id, await Bun.password.hash("GoodPassword123"));
  userId = u.id;
  const parsed = parseSshPubkey(CLIENT_PUB);
  addUserKey(u.id, "e2e", parsed.type, parsed.b64, parsed.fingerprint);
}

const srv = spawn(...serverCmd(VM), {
  env: {
    ...process.env,
    PATH: VM_SRC + "/tests/fakebin-uuid:" + process.env.PATH,
    FAKE_STATE: STATE,
    PORT: String(HTTP_PORT),
    HOST: "127.0.0.1",
    VM_API_KEY: "c".repeat(40),
    USERS_DB_FILE: USERS_DB,
    AUDIT_FILE: "",
    SERIAL_SSH_PORT: String(SSH_PORT),
    SERIAL_SSH_HOST: "127.0.0.1",
    SERIAL_SSH_HOST_KEY_FILE: HOSTKEY,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
process.on("exit", () => { try { srv.kill("SIGKILL"); } catch {} });
await new Promise<void>((resolve, reject) => {
  const to = setTimeout(() => reject(new Error("startup timeout")), 15000);
  let errBuf = "";
  srv.stderr.on("data", (d: Buffer) => {
    const s = d.toString();
    errBuf += s;
    if (s.includes("[ssh-serial] serial proxy on")) { clearTimeout(to); resolve(); }
  });
  srv.on("exit", (c) => reject(new Error("server exit=" + c + "\n" + (typeof errBuf === "string" ? errBuf : ""))));
});
ok(true, "server started");

const API = `http://127.0.0.1:${HTTP_PORT}`;
const KEY = "c".repeat(40);
const post = async (path: string, body: unknown, key = KEY) =>
  (await fetch(API + path, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: JSON.stringify(body) })).json() as any;
const get = async (path: string, key = KEY) =>
  (await fetch(API + path, { headers: { Authorization: "Bearer " + key } })).json() as any;

// 1. Creation: libvirt name = uuid, display kept.
const created: any = await post("/api/vms", { name: "web-prod", iso: "/srv/isos/debian.iso", diskSize: "20G", memory: "2G", cpu: 1 });
ok(created.ok === true && UUID_RE.test(created.id ?? ""), `creation → uuidv4 id (${created.id})`);
const vmId = created.id;

// 2. List: name = display, uuid exposed.
const list: any = await get("/api/vms");
const item = (list.vms ?? []).find((v: any) => v.uuid === vmId);
ok(item?.name === "web-prod", "list → display as name + uuid");

// 3. Duplicate display → 409.
const dup: any = await post("/api/vms", { name: "web-prod", iso: "/srv/isos/debian.iso" });
ok(dup.ok !== true, "duplicate display rejected");

// 4. Assignment by display -> stored, read back as display.
const login: any = await post("/api/auth/user-login", { email: "uuid-tester@example.com", password: "GoodPassword123" }, "");
void login;
const put: any = await (await fetch(API + `/api/users/${userId}/vms`, { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY }, body: JSON.stringify({ vms: [{ vm: "web-prod" }] }) })).json();
ok(put.ok === true && JSON.stringify(put.vms) === JSON.stringify(["web-prod"]), "display assignment → read back as display");
const users: any = await get("/api/users");
ok(users.users?.find((u: any) => u.id === userId)?.vms?.includes("web-prod") === true, "GET users → display");

// 5. SSH proxy with the uuid: uuid banner, console OK. Display refused.
function ssh2ClientPath(): string {
  const cands = [VM_SRC + "/node_modules/ssh2/lib/client.js", "/var/lib/kisavm/app/node_modules/ssh2/lib/client.js"];
  for (const c of cands) if (existsSync(c)) return c;
  return cands[0];
}
const clientMod: any = await import(ssh2ClientPath());
const Client = clientMod.default ?? clientMod.Client ?? clientMod;
const shellOut: string = await new Promise((resolve, reject) => {
  const conn: any = new Client();
  const to = setTimeout(() => reject(new Error("timeout ssh")), 10000);
  conn.on("ready", () => {
    conn.shell((err: any, stream: any) => {
      if (err) { clearTimeout(to); reject(err); return; }
      let got = "";
      stream.on("data", (d: Buffer) => { got += d.toString(); });
      stream.on("close", () => { clearTimeout(to); conn.end(); resolve(got); });
      setTimeout(() => stream.write("ping-uuid\n"), 300);
      setTimeout(() => { try { stream.close(); } catch {} }, 2500);
    });
  }).on("error", (e: any) => { clearTimeout(to); reject(e); })
    .connect({ host: "127.0.0.1", port: SSH_PORT, username: vmId, privateKey: readFileSync(CLIENT_KEY, "utf8"), readyTimeout: 8000 });
});
ok(shellOut.includes("VM-serial-proxy " + vmId), "SSH banner = uuid");
ok(shellOut.includes("ping-uuid"), "SSH console bridge via uuid");
const displayRefused: boolean = await new Promise((resolve) => {
  const conn: any = new Client();
  const to = setTimeout(() => { try { conn.end(); } catch {} resolve(false); }, 8000);
  conn.on("ready", () => { clearTimeout(to); try { conn.end(); } catch {} resolve(false); });
  conn.on("error", () => { clearTimeout(to); resolve(true); });
  conn.connect({ host: "127.0.0.1", port: SSH_PORT, username: "web-prod", privateKey: readFileSync(CLIENT_KEY, "utf8"), readyTimeout: 5000 });
});
ok(displayRefused, "SSH display rejected (uuid required)");

// 6. Serial ticket via display, WS working.
const tick: any = await post(`/api/vms/web-prod/serial-ticket`, {});
ok(tick.ok === true && typeof tick.path === "string", "serial ticket via display");
await new Promise<void>((resolve) => {
  const ws = new WebSocket(API.replace(/^http/, "ws") + tick.path);
  let got = "";
  const done = (c: boolean) => { ok(c, "serial WS bridge"); try { ws.close(); } catch {} resolve(); };
  const to = setTimeout(() => done(false), 5000);
  ws.onopen = () => ws.send("hello-ws-uuid\n");
  ws.onmessage = (e) => {
    got += typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString();
    if (got.includes("hello-ws-uuid")) { clearTimeout(to); done(true); }
  };
  ws.onerror = () => { clearTimeout(to); done(false); };
});

// 7. DELETE by uuid -> mapping released, display reusable.
const del: any = await (await fetch(API + `/api/vms/${vmId}`, { method: "DELETE", headers: { Authorization: "Bearer " + KEY } })).json();
ok(del.ok === true, "DELETE by uuid");
const list2: any = await get("/api/vms");
ok((list2.vms ?? []).length === 0, "empty list after delete");
const recreated: any = await post("/api/vms", { name: "web-prod", iso: "/srv/isos/debian.iso" });
ok(recreated.ok === true && UUID_RE.test(recreated.id ?? "") && recreated.id !== vmId, "display reusable after delete (new uuid)");

// 8. Define: uuid = XML domain, display = optional `name`.
const define: any = await post("/api/vms/define", { xml: "<domain type='kvm'><name>ext-hv-vm</name><os/></domain>", name: "legacy-ext" });
ok(define.ok === true && define.id === "ext-hv-vm", "define → id = XML domain");
const list3: any = await get("/api/vms");
const ext = (list3.vms ?? []).find((v: any) => v.uuid === "ext-hv-vm");
ok(ext?.name === "legacy-ext", "define → optional display");

srv.kill();
for (const s of ["", "-wal", "-shm"]) try { unlinkSync(USERS_DB + s); } catch {}
execSync(`rm -rf ${STATE} ${TKEYS}`);
if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e uuid-naming OK");
