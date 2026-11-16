import { serverCmd } from "./server-cmd.js";
const VM_SRC = (process.env.VM_SRC ?? new URL("..", import.meta.url).pathname).replace(/\/+$/, "");
import { spawn, execSync } from "node:child_process";
const T = "/tmp/e2e-claim-" + process.pid;
const USERS_DB = T + "/users.db";
execSync(`rm -rf ${T}; mkdir -p ${T}`);
const srv = spawn(...serverCmd(VM_SRC), {
  env: {
    ...process.env, PORT: "13565", HOST: "127.0.0.1", VM_API_KEY: "e".repeat(40),
    USERS_DB_FILE: USERS_DB, AUDIT_FILE: "", AVATAR_DIR: T + "/avatars",
    SSH_KEY_FILE: T + "/id_hv", SSH_KNOWN_HOSTS_FILE: T + "/kh",
  },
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
        const r = await fetch("http://127.0.0.1:13565/api/onboarding");
        if (r.ok) { clearTimeout(to); resolve(); return; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
});
let fails = 0;
const ok = (c: boolean, l: string) => { console.log((c ? "ok  - " : "FAIL- ") + l); if (!c) fails++; };
const API = "http://127.0.0.1:13565";
const KEY = "e".repeat(40);
const J = (m: string, p: string, b?: unknown, k = KEY) =>
  fetch(API + p, { method: m, headers: { "Content-Type": "application/json", Authorization: "Bearer " + k }, body: b === undefined ? undefined : JSON.stringify(b) }).then((r) => r.json() as Promise<any>);

ok((await J("GET", "/api/auth/verify")).needAdminAccount === true, "verify key: needAdminAccount true");
ok((await J("POST", "/api/auth/claim-admin", { first_name: "A", last_name: "B", email: "not-an-email", password: "GoodPassword123" })).ok !== true, "claim invalid email rejected");
ok((await J("POST", "/api/auth/claim-admin", { first_name: "", last_name: "B", email: "a@ex.com", password: "GoodPassword123" })).ok !== true, "claim empty first name rejected");
ok((await J("POST", "/api/auth/claim-admin", { first_name: "A", last_name: "B", email: "a@ex.com", password: "short" })).ok !== true, "claim weak password rejected");
const cl = await J("POST", "/api/auth/claim-admin", { first_name: "Ada", last_name: "Min", email: "admin@ex.com", password: "GoodPassword123" });
ok(cl.ok && cl.role === "admin" && cl.session?.length >= 32 && cl.needAdminAccount === false, "claim ok + direct admin session");
const S = cl.session;
const v = await J("GET", "/api/auth/verify", undefined, S);
ok(v.ok && v.email === "admin@ex.com" && v.needAdminAccount === false, "verify session admin : email + flag false");
ok((await J("POST", "/api/auth/claim-admin", { first_name: "X", last_name: "Y", email: "x@ex.com", password: "GoodPassword123" })).ok !== true, "2nd claim rejected (409)");
// A non-admin account cannot claim.
const cu = await J("POST", "/api/users", { email: "u@ex.com" }, S);
const rst = await J("POST", `/api/users/${cu.user.id}/reset`, undefined, S);
const token = rst.inviteUrl.split("token=")[1];
await J("POST", "/api/auth/set-password", { token, password: "OtherPassword123" }, "");
const lu = await J("POST", "/api/auth/user-login", { email: "u@ex.com", password: "OtherPassword123" }, "");
ok((await J("POST", "/api/auth/claim-admin", { first_name: "Z", last_name: "Z", email: "z@ex.com", password: "GoodPassword123" }, lu.session)).ok !== true, "claim by user session rejected (403)");
srv.kill();
execSync(`rm -rf ${T}`);
if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e claim-admin OK");
