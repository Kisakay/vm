// Compiles the frontend: public/ts/**/*.ts → dist/js/**/*.js (excluding *.test.ts).
// No bundling: each module is transpiled on its own, the `./x.js` imports
// stay as they are (the browser resolves ES modules itself).
// Same transpiler as the old Bun server (Bun.Transpiler, loader "ts"),
// so the output is identical to what /js/<rel>.js used to serve on the fly.
//
// Usage : bun run build:front            (build unique, nettoie dist/js)
//         bun run watch:front            (incremental rebuild on every change)
//         OUT_DIR=/other/path bun run build:front
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, watch, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "public/ts");
const OUT = process.env.OUT_DIR ?? join(ROOT, "dist/js");

const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });

/** Source file to compile? (TS, not a test, not a declaration). */
export function isFrontSource(rel: string): boolean {
  return rel.endsWith(".ts") && !rel.endsWith(".test.ts") && !rel.endsWith(".d.ts");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (isFrontSource(e.name)) out.push(p);
  }
  return out;
}

function outPath(src: string): string {
  return join(OUT, relative(SRC, src).replace(/\.ts$/, ".js"));
}

function compile(src: string): void {
  const js = transpiler.transformSync(readFileSync(src, "utf8"));
  const dst = outPath(src);
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, js);
}

function buildAll(): number {
  rmSync(OUT, { recursive: true, force: true });
  const files = walk(SRC);
  let failed = 0;
  for (const f of files) {
    try {
      compile(f);
    } catch (e) {
      failed++;
      console.error(`ERROR ${relative(ROOT, f)}: ${(e as Error).message}`);
    }
  }
  console.log(`build:front - ${files.length - failed}/${files.length} modules → ${relative(ROOT, OUT) || OUT}`);
  return failed;
}

const failed = buildAll();

if (process.argv.includes("--watch")) {
  console.log("watch:front: waiting for changes (Ctrl+C to quit)");
  watch(SRC, { recursive: true }, (_ev, name) => {
    if (!name || !isFrontSource(name)) return;
    const src = join(SRC, name);
    try {
      if (existsSync(src)) {
        compile(src);
        console.log(`  ↻ ${name}`);
      } else {
        rmSync(outPath(src), { force: true });
        console.log(`  ✕ ${name}`);
      }
    } catch (e) {
      console.error(`ERROR ${name}: ${(e as Error).message}`);
    }
  });
} else if (failed) {
  process.exit(1);
}
