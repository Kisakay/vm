import { serverCmd } from "./server-cmd.js";
// E2E SSH → serial proxy: real server + fake virsh + ssh2 client.
// Usage: bun tests/e2e-ssh-serial.ts (from the repo root)
import { spawn, execSync } from "node:child_process";
import { readFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";

const HTTP_PORT = 13561;
const SSH_PORT = 22261;
const VM_SRC = (process.env.VM_SRC ?? new URL("..", import.meta.url).pathname).replace(/\/+$/, "");
const VM = VM_SRC;
// Throwaway keys (ssh-keygen): no static fixture.
const TKEYS = tmpdir() + "/e2e-sshkeys-" + process.pid + "/";
execSync(`rm -rf ${TKEYS}; mkdir -p ${TKEYS}`);
execSync(`ssh-keygen -t ed25519 -N "" -f ${TKEYS}hostkey -C e2e-host >/dev/null 2>&1`);
execSync(`ssh-keygen -t ed25519 -N "" -f ${TKEYS}client -C e2e-client >/dev/null 2>&1`);
const HOSTKEY = TKEYS + "hostkey";
const CLIENT_KEY = TKEYS + "client";
const CLIENT_PUB = readFileSync(TKEYS + "client.pub", "utf8").trim();
const USERS_DB = tmpdir() + "/e2e-ssh-users-" + process.pid + ".db";
try { unlinkSync(USERS_DB); } catch {}

let fails = 0;
const ok = (c: boolean, label: string) => {
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

// Prepares users.db: active account + assigned VM + SSH key.
// The proxy login requires the uuidv4 (never the display).
const E2E_UUID = "123e4567-e89b-42d3-a456-426614174000";
const E2E_UUID_UNUSED = "123e4567-e89b-42d3-a456-426614174001";
{
  const { openUsersDb, createUser, setUserPassword, assignVm, addUserKey } = await import(VM + "/tests/support/users.ts");
  const { parseSshPubkey } = await import(VM + "/tests/support/lib.ts");
  openUsersDb(USERS_DB);
  const u = createUser("ssh-tester@example.com");
  setUserPassword(u.id, await Bun.password.hash("GoodPassword123"));
  assignVm(E2E_UUID, u.id);
  const parsed = parseSshPubkey(CLIENT_PUB);
  addUserKey(u.id, "e2e", parsed.type, parsed.b64, parsed.fingerprint);
  console.log("users.db ready (" + USERS_DB + ", user=" + u.id + ")");
}

// Starts src/server.ts with fake virsh + SSH proxy enabled.
const srv = spawn(...serverCmd(VM), {
  env: {
    ...process.env,
    PATH: VM_SRC + "/tests/fakebin-serial:" + process.env.PATH,
    PORT: String(HTTP_PORT),
    HOST: "127.0.0.1",
    VM_API_KEY: "a".repeat(40),
    USERS_DB_FILE: USERS_DB,
    AUDIT_FILE: "",
    SERIAL_SSH_PORT: String(SSH_PORT),
    SERIAL_SSH_HOST: "127.0.0.1",
    SERIAL_SSH_HOST_KEY_FILE: HOSTKEY,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
process.on("exit", () => { try { srv.kill("SIGKILL"); } catch {} });
let ready = false;
await new Promise<void>((resolve, reject) => {
  const to = setTimeout(() => reject(new Error("server startup timeout")), 15000);
  let errBuf = "";
  srv.stderr.on("data", (d: Buffer) => {
    const s = d.toString();
    errBuf += s;
    process.stderr.write("[srv] " + s);
    if (s.includes("[ssh-serial] serial proxy on")) { ready = true; clearTimeout(to); resolve(); }
  });
  srv.stdout.on("data", (d: Buffer) => process.stdout.write("[srv-out] " + d.toString()));
  srv.on("exit", (c) => { if (!ready) { clearTimeout(to); reject(new Error("server exit=" + c + "\n" + (typeof errBuf === "string" ? errBuf : ""))); } });
});
ok(ready, "server started with SSH proxy");

// ssh2 client from the vm repo (installed dep).
// ssh2 client: repo node_modules, otherwise prod mirror (/var/lib/…).
function ssh2ClientPath(): string {
  const cands = [VM_SRC + "/node_modules/ssh2/lib/client.js", "/var/lib/kisavm/app/node_modules/ssh2/lib/client.js"];
  for (const c of cands) if (existsSync(c)) return c;
  return cands[0];
}
const clientMod: any = await import(ssh2ClientPath());
const Client = clientMod.default ?? clientMod.Client ?? clientMod;
const priv = readFileSync(CLIENT_KEY, "utf8");

function shellAs(user: string, keyFile: string): Promise<{ banner: string; echoOk: boolean }> {
  return new Promise((resolve, reject) => {
    const conn: any = new (Client as any)();
    const to = setTimeout(() => { try { conn.end(); } catch {} reject(new Error("timeout shell")); }, 10000);
    conn.on("ready", () => {
      conn.shell((err: any, stream: any) => {
        if (err) { clearTimeout(to); reject(err); return; }
        let got = "";
        stream.on("data", (d: Buffer) => { got += d.toString(); });
        stream.on("close", () => { clearTimeout(to); conn.end(); resolve({ banner: got, echoOk: got.includes("ping-e2e-ssh") }); });
        setTimeout(() => stream.write("ping-e2e-ssh\n"), 300);
        setTimeout(() => { try { stream.close(); } catch {} }, 2500);
      });
    }).on("error", (e: any) => { clearTimeout(to); reject(e); })
      .connect({ host: "127.0.0.1", port: SSH_PORT, username: user, privateKey: readFileSync(keyFile, "utf8"), readyTimeout: 8000 });
  });
}

// 1. Local loop OK: SSH user = assigned uuid, account key.
try {
  const r = await shellAs(E2E_UUID, CLIENT_KEY);
  ok(r.banner.includes("VM-serial-proxy " + E2E_UUID), "serial proxy banner");
  ok(r.echoOk, "bidirectional SSH↔virsh console bridge (fake cat)");
} catch (e: any) {
  ok(false, "local loop OK (" + (e?.message ?? e) + ")");
}

// 2. Display name refused (uuid required, even if assigned).
try {
  await shellAs("testvm", CLIENT_KEY);
  ok(false, "display rejected");
} catch {
  ok(true, "display rejected (uuid required)");
}

// 2b. Unassigned UUID -> auth refused.
try {
  await shellAs(E2E_UUID_UNUSED, CLIENT_KEY);
  ok(false, "unassigned UUID rejected");
} catch {
  ok(true, "unassigned UUID rejected");
}

// 3. Wrong key → auth refusal (generates a throwaway key).
{
  const { execSync } = await import("node:child_process");
  execSync(`ssh-keygen -t ed25519 -N "" -f ${TKEYS}bad -C e2e-bad >/dev/null 2>&1`);
  try {
    await shellAs(E2E_UUID, `${TKEYS}bad`);
    ok(false, "wrong key rejected");
  } catch {
    ok(true, "wrong key rejected");
  }
}

// 4. exec cleanly refused (no shell, channel rejected).
try {
  await new Promise<void>((resolve, reject) => {
    const conn: any = new (Client as any)();
    const to = setTimeout(() => reject(new Error("timeout exec")), 8000);
    conn.on("ready", () => {
      conn.exec("id", (err: any) => {
        clearTimeout(to);
        conn.end();
        if (err) resolve(); // refused = OK
        else reject(new Error("exec accepted (expected: refusal)"));
      });
    }).on("error", (e: any) => { clearTimeout(to); reject(e); })
      .connect({ host: "127.0.0.1", port: SSH_PORT, username: E2E_UUID, privateKey: priv, readyTimeout: 8000 });
  });
  ok(true, "exec cleanly refused");
} catch (e: any) {
  ok(false, "exec cleanly refused (" + (e?.message ?? e) + ")");
}

srv.kill();
try { unlinkSync(USERS_DB); } catch {}
try { unlinkSync(USERS_DB + "-wal"); } catch {}
try { unlinkSync(USERS_DB + "-shm"); } catch {}
execSync(`rm -rf ${TKEYS}`);
if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e ssh-serial OK");
