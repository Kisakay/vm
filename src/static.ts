// static.ts - Static files + frontend transpile.
import { bad } from "./respond.js";

export let indexCache: string | null = null;
export async function indexHtmlTemplate(): Promise<string> {
  if (indexCache === null) {
    indexCache = await Bun.file(import.meta.dir + "/../public/index.html").text();
  }
  return indexCache;
}

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".png": "image/png", ".ico": "image/x-icon", ".svg": "image/svg+xml",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
};

// No browser cache on the frontend (otherwise invisible updates: stale JS + stale HTML).
export const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

// Static file under public/<dir> (shared anti-traversal guard).
export async function servePublicFile(rel: string, dir: string) {
  if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
    return bad("invalid path", 400);
  }
  const ext = rel.slice(rel.lastIndexOf("."));
  const f = Bun.file(import.meta.dir + "/../public/" + dir + "/" + rel);
  if (!(await f.exists())) return bad("not found", 404);
  return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", ...NO_STORE } });
}

// TypeScript → browser JS transpiler (no typecheck here: `bun run typecheck`).
export const tsTranspiler = new Bun.Transpiler({ loader: "ts" });
export const tsCache = new Map<string, string>();