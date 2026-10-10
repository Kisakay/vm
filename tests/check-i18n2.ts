// i18n coverage on the modular codebase: t('k') in ts/** vs fr.ts/en.ts.
import { readFileSync, readdirSync } from "node:fs";
import { fr } from "../public/ts/i18n/fr.js";
import { en } from "../public/ts/i18n/en.js";

const ROOT = process.env.VM_SRC ?? new URL("..", import.meta.url).pathname.replace(/\/$/, "");

const used = new Set<string>();
const walk = (d: string): void => {
  for (const f of readdirSync(d, { withFileTypes: true })) {
    const p = d + "/" + f.name;
    if (f.isDirectory()) {
      walk(p);
      continue;
    }
    if (!f.name.endsWith(".ts")) continue;
    const src = readFileSync(p, "utf8");
    for (const m of src.matchAll(/[^a-zA-Z]t\(["']([a-z_]+)["']\)/g)) used.add(m[1]);
    for (const m of src.matchAll(/data-t="([a-z_]+)"/g)) used.add(m[1]);
  }
};
walk(ROOT + "/public/ts");
let bad = 0;
for (const k of [...used].sort()) {
  const f = (fr as Record<string, string>)[k] !== undefined;
  const e = (en as Record<string, string>)[k] !== undefined;
  if (!f || !e) {
    console.log(`MISSING ${k} (fr:${f} en:${e})`);
    bad++;
  }
}
// static data-t of the shell
const shell = readFileSync(ROOT + "/public/index.html", "utf8");
for (const m of shell.matchAll(/data-t="([a-z_]+)"/g)) {
  if ((fr as Record<string, string>)[m[1]] === undefined) {
    console.log(`MISSING shell ${m[1]}`);
    bad++;
  }
}
console.log(`keys used: ${used.size}, fr: ${Object.keys(fr).length}, en: ${Object.keys(en).length}`);
console.log(bad ? bad + " missing" : "i18n OK");
process.exit(bad ? 1 : 0);
