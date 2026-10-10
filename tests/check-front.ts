// Checks the modular frontend without a browser:
// 1. resolves the import closure from app.js via the server (real transpile)
// 2. checks that every getElementById/querySelector(#id) exists in the shell or the templates
import { readFileSync, readdirSync } from "node:fs";

const BASE = "http://127.0.0.1:" + (process.env.PORT ?? "13513");
let fails = 0;
const fail = (m: string) => {
  console.log("FAIL- " + m);
  fails++;
};

// 1. closure
const seen = new Set<string>(["/js/app.js"]);
const queue = ["/js/app.js"];
while (queue.length) {
  const p = queue.pop()!;
  const r = await fetch(BASE + p);
  if (!r.ok) {
    fail(`GET ${p} → ${r.status}`);
    continue;
  }
  const code = await r.text();
  for (const m of code.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
    const dep = m[1];
    if (!dep.endsWith(".js")) continue;
    // resolve relative to the current module's folder
    const dir = p.slice(0, p.lastIndexOf("/") + 1);
    const norm = (dir + dep).replace(/\/\.\//g, "/");
    if (!seen.has(norm)) {
      seen.add(norm);
      queue.push(norm);
    }
  }
}
console.log(`${seen.size} modules resolved via server transpile`);
for (const p of [...seen].sort()) console.log("  " + p);

// 2. ids: collect shell + templates
const shell = await (await fetch(BASE + "/")).text();
const shellIds = new Set([...shell.matchAll(/id="([a-z0-9-]+)"/gi)].map((m) => m[1]));
const files: string[] = [];
const walk = (d: string) => {
  for (const f of readdirSync(d, { withFileTypes: true })) {
    const p = d + "/" + f.name;
    if (f.isDirectory()) walk(p);
    else if (f.name.endsWith(".ts")) files.push(p);
  }
};
const TS_ROOT = process.env.VM_SRC
  ? process.env.VM_SRC + "/public/ts"
  : new URL("../public/ts", import.meta.url).pathname;
walk(TS_ROOT);
const tplIds = new Set<string>();
const usedIds = new Set<string>();
for (const f of files) {
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(/id="([a-zA-Z0-9-]+)"/g)) tplIds.add(m[1]);
  for (const m of src.matchAll(/\.id = "([a-zA-Z0-9-]+)"/g)) tplIds.add(m[1]);
  for (const m of src.matchAll(/getElementById\("([a-zA-Z0-9-]+)"\)/g)) usedIds.add(m[1]);
  for (const m of src.matchAll(/querySelector\("(#[a-zA-Z0-9-]+)"/g)) usedIds.add(m[1].slice(1));
}
const have = new Set([...shellIds, ...tplIds]);
for (const id of [...usedIds].sort()) {
  if (id.startsWith("#")) continue;
  if (!have.has(id)) fail(`id not found: #${id}`);
}
console.log(`ids: shell=${shellIds.size} templates=${tplIds.size} used=${usedIds.size}`);
console.log(fails ? fails + " failure(s)" : "modular frontend OK");
process.exit(fails ? 1 : 0);
