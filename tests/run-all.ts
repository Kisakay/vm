// h24 aggregator: unit + typecheck + i18n + front (vs prod) + smoke + e2e.
// Usage: VM_SRC=… PROD=http://127.0.0.1:13501 STATUS_FILE=… TESTS_MAIL_TO=… bun tests/run-all.ts
// Output: JSON in STATUS_FILE, mail on failure, exit 1 on failure.
import { appendFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { smtpConfigFromEnv, sendMail } from "./support/smtp.js";

const VM_SRC = (process.env.VM_SRC ?? new URL("..", import.meta.url).pathname).replace(/\/+$/, "");
const PROD = (process.env.PROD ?? "http://127.0.0.1:13501").replace(/\/+$/, "");
const STATUS_FILE = process.env.STATUS_FILE ?? "/var/lib/kisavm/test-status.json";
const BUN_BIN = process.env.BUN_BIN ?? process.execPath;
const TSC_BIN = process.env.TSC_BIN ?? "tsc";
const CARGO_BIN = process.env.CARGO_BIN ?? "cargo";
const MAIL_TO = process.env.TESTS_MAIL_TO ?? "";
const AUDIT_FILE = process.env.AUDIT_FILE ?? "/var/lib/kisavm/audit.log";
const SUITE_TIMEOUT_MS = Number(process.env.SUITE_TIMEOUT_MS ?? 300_000);

interface SuiteResult {
  name: string;
  ok: boolean;
  ms: number;
  tail: string;
}

async function runSuite(name: string, cmd: string[], env: Record<string, string | undefined>, cwd: string): Promise<SuiteResult> {
  const t0 = Date.now();
  let out = "";
  try {
    // Hermetic suites: prod SMTP must never leak into children (an e2e server
    // with SMTP set would really send mails and hide invite/reset codes).
    const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
    for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM", "SMTP_TLS"]) delete childEnv[k];
    const proc = Bun.spawn(cmd, {
      cwd,
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const killer = setTimeout(() => {
      try { proc.kill(); } catch {}
    }, SUITE_TIMEOUT_MS);
    const [o, e, code] = await Promise.all([
      new Response(proc.stdout).text().catch(() => ""),
      new Response(proc.stderr).text().catch(() => ""),
      proc.exited,
    ]);
    clearTimeout(killer);
    out = (o + "\n" + e).trim().slice(-2000);
    return { name, ok: code === 0, ms: Date.now() - t0, tail: out };
  } catch (err: any) {
    return { name, ok: false, ms: Date.now() - t0, tail: String(err?.message ?? err).slice(-2000) };
  }
}

async function smokeOnboarding(): Promise<SuiteResult> {
  const t0 = Date.now();
  try {
    const r = await fetch(PROD + "/api/onboarding");
    const j = (await r.json().catch(() => null)) as { needed?: boolean } | null;
    const ok = r.ok && j && typeof j.needed === "boolean";
    return { name: "smoke-onboarding", ok: !!ok, ms: Date.now() - t0, tail: ok ? `needed=${j!.needed}` : `HTTP ${r.status}` };
  } catch (e: any) {
    return { name: "smoke-onboarding", ok: false, ms: Date.now() - t0, tail: String(e?.message ?? e).slice(-2000) };
  }
}

function prodPort(): string {
  try {
    const u = new URL(PROD);
    return u.port || (u.protocol === "https:" ? "443" : "80");
  } catch {
    return "13501";
  }
}

const results: SuiteResult[] = [];
/** Typecheck needs node_modules/bun-types, absent from store checkouts
 *  (flake input): materialize a writable copy + frozen install, else tsc
 *  fails with TS2688. Dev checkouts (node_modules present) run in place. */
async function typecheckSuite(envBase: Record<string, string | undefined>): Promise<SuiteResult> {
  if (existsSync(VM_SRC + "/node_modules/bun-types/package.json")) {
    return runSuite("typecheck", [TSC_BIN, "--noEmit", "-p", VM_SRC + "/tsconfig.json"], envBase, VM_SRC);
  }
  const t0 = Date.now();
  const fail = (tail: string): SuiteResult => ({ name: "typecheck", ok: false, ms: Date.now() - t0, tail });
  const dir = tmpdir() + "/vm-tscheck-" + process.pid;
  try {
    execSync(`rm -rf ${dir} && mkdir -p ${dir} && cp -a ${VM_SRC}/. ${dir}/ && rm -rf ${dir}/node_modules ${dir}/.git ${dir}/data`);
    const inst = Bun.spawnSync([BUN_BIN, "install", "--frozen-lockfile", "--no-progress"], { cwd: dir, env: process.env });
    if (inst.exitCode !== 0) return fail("bun install --frozen-lockfile failed in " + dir);
    const r = await runSuite("typecheck", [TSC_BIN, "--noEmit", "-p", dir + "/tsconfig.json"], envBase, dir);
    try { execSync(`rm -rf ${dir}`); } catch {}
    return r;
  } catch (e: any) {
    try { execSync(`rm -rf ${dir}`); } catch {}
    return fail("typecheck setup: " + String(e?.message ?? e));
  }
}
async function main(): Promise<number> {
  const envBase = { VM_SRC };
  // Rust server unit tests (+ the front helpers' unit tests).
  results.push(await runSuite("unit:server", [CARGO_BIN, "test", "--quiet", "--manifest-path", VM_SRC + "/server/Cargo.toml"], envBase, VM_SRC));
  results.push(await runSuite("unit:front", [BUN_BIN, "run", "test:front"], envBase, VM_SRC));
  results.push(await typecheckSuite(envBase));
  results.push(await runSuite("i18n", [BUN_BIN, "tests/check-i18n2.ts"], envBase, VM_SRC));
  results.push(await runSuite("front", [BUN_BIN, "tests/check-front.ts"], { ...envBase, PORT: prodPort() }, VM_SRC));
  results.push(await smokeOnboarding());
  for (const f of ["tests/e2e-accounts.ts", "tests/e2e-claim-admin.ts", "tests/e2e-ssh-keys-api.ts", "tests/e2e-ssh-serial.ts", "tests/e2e-uuid-naming.ts", "tests/e2e-cloud.ts"]) {
    results.push(await runSuite("e2e:" + f.split("/").pop()!.replace(/\.ts$/, ""), [BUN_BIN, f], envBase, VM_SRC));
  }
  const failed = results.filter((r) => !r.ok);
  const status = {
    t: new Date().toISOString(),
    host: hostname(),
    vm_src: VM_SRC,
    prod: PROD,
    ok: failed.length === 0,
    suites: results,
  };
  try {
    await Bun.write(STATUS_FILE, JSON.stringify(status, null, 2) + "\n");
  } catch (e: any) {
    console.error("cannot write status: " + (e?.message ?? e));
  }
  for (const r of results) console.log((r.ok ? "ok  - " : "FAIL- ") + `${r.name} (${r.ms}ms)`);
  if (!failed.length) {
    console.log("all h24 tests pass");
    return 0;
  }
  const detail = failed.map((r) => `- ${r.name} (${r.ms}ms)\n${r.tail}`).join("\n");
  try {
    appendFileSync(AUDIT_FILE, JSON.stringify({ t: status.t, action: "tests", target: "h24", detail: failed.length + " suite(s) failed: " + failed.map((r) => r.name).join(", ") }) + "\n");
  } catch {}
  if (MAIL_TO) {
    const cfg = smtpConfigFromEnv();
    if (cfg) {
      try {
        await sendMail(cfg, MAIL_TO, `[kisavm] h24 tests failed (${failed.length})`, `Failed on ${status.t} on ${status.host}:\n\n${detail}\n`);
        console.log("alert mail sent to " + MAIL_TO);
      } catch (e: any) {
        console.error("mail impossible: " + (e?.message ?? e));
      }
    } else {
      console.error("TESTS_MAIL_TO set but SMTP not configured, no mail");
    }
  }
  console.log(failed.length + " suite(s) failed");
  return 1;
}

process.exit(await main());
