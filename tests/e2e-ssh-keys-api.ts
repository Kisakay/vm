import { serverCmd } from "./server-cmd.js";
const VM_SRC = (process.env.VM_SRC ?? new URL("..", import.meta.url).pathname).replace(/\/+$/, "");
import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
const HTTP_PORT = 13562;
const USERS_DB = tmpdir() + "/e2e-sshkeys-" + process.pid + ".db";
try { unlinkSync(USERS_DB); } catch {}
{
  const { openUsersDb, createUser, setUserPassword } = await import(VM_SRC + "/tests/support/users.ts");
  openUsersDb(USERS_DB);
  const u = createUser("keys-api@example.com");
  setUserPassword(u.id, await Bun.password.hash("GoodPassword123"));
}
const srv = spawn(...serverCmd(VM_SRC), {
  env: { ...process.env, PORT: String(HTTP_PORT), HOST: "127.0.0.1", VM_API_KEY: "b".repeat(40), USERS_DB_FILE: USERS_DB, AUDIT_FILE: "" },
  stdio: ["ignore", "pipe", "pipe"],
});
process.on("exit", () => { try { srv.kill("SIGKILL"); } catch {} });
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
const login = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/auth/user-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "keys-api@example.com", password: "GoodPassword123" }) })).json();
ok(login.ok && login.session, "login user");
const S = login.session;
const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";
const add = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/auth/ssh-keys`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + S }, body: JSON.stringify({ key: PUB, label: "test" }) })).json();
ok(add.ok && add.key?.fingerprint?.startsWith("SHA256:"), "POST ssh-keys → fingerprint");
const dup = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/auth/ssh-keys`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + S }, body: JSON.stringify({ key: PUB }) })).json();
ok(dup.ok !== true, "duplicate add rejected");
const bad = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/auth/ssh-keys`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + S }, body: JSON.stringify({ key: "whatever" }) })).json();
ok(bad.ok !== true, "invalid key rejected");
const list = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/auth/ssh-keys`, { headers: { Authorization: "Bearer " + S } })).json();
ok(list.ok && list.keys?.length === 1, "GET ssh-keys → 1 key");
const del = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/auth/ssh-keys/${add.key.id}`, { method: "DELETE", headers: { Authorization: "Bearer " + S } })).json();
ok(del.ok, "DELETE ssh-keys");
const list2 = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/auth/ssh-keys`, { headers: { Authorization: "Bearer " + S } })).json();
ok(list2.ok && list2.keys?.length === 0, "GET after delete → 0 keys");
srv.kill();
for (const s of ["", "-wal", "-shm"]) try { unlinkSync(USERS_DB + s); } catch {}
if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e ssh-keys API OK");
