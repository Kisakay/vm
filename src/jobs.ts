// jobs.ts - Async jobs + downloads.
import type { HV } from "./types.js";
import { curHV } from "./hv.js";
import { run, sshRun, sshBase, sq } from "./exec.js";
import { unlinkSync, renameSync, readdirSync, statSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { tmpdir } from "node:os";
import { sanitizeIsoName } from "../lib.js";
import { audit, notify } from "./audit.js";
import { randomBytes } from "node:crypto";

export interface Job { label: string; started: number; done: boolean; ok: boolean; error: string; result?: unknown }

export const jobs = new Map<string, Job>();
export function newJob(label: string): string {
  const id = randomBytes(8).toString("hex");
  jobs.set(id, { label, started: Date.now(), done: false, ok: false, error: "" });
  if (jobs.size > 50) {
    const first = jobs.keys().next().value;
    if (first) jobs.delete(first);
  }
  return id;
}

// ---------- remote ISO downloads (streamed, in-memory progress) ----------
export interface FetchJob { id: string; name: string; url: string; received: number; total: number; started: number; done: boolean; ok: boolean; error: string }
export const fetches = new Map<string, FetchJob>();

export async function contentLength(targetUrl: string, extraArgs: string[] = []): Promise<number> {
  try {
    const r = await run(["curl", "-sSLf", "-I", "--max-time", "20", ...extraArgs, targetUrl]);
    if (r.code !== 0) return 0;
    const m = r.out.match(/^content-length:\s*(\d+)/im);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

export async function runFetch(id: string, targetUrl: string, finalP: string, hv: HV = curHV(), extraCurlArgs: string[] = []): Promise<void> {
  const f = fetches.get(id);
  const fail = (error: string) => {
    const cur = fetches.get(id);
    if (cur) {
      cur.done = true;
      cur.error = error;
    }
    audit("iso-fetch", f?.name ?? id, "failed: " + error);
    notify("iso.fetched", { file: f?.name, ok: false, error });
  };
  if (!f) return;
  const partP = finalP + ".part";
  try {
    f.total = await contentLength(targetUrl, extraCurlArgs);
    if (hv.remote) {
      const mk = await sshRun(["mkdir", "-p", dirname(finalP)], hv);
      if (mk.code !== 0) return fail("remote directory creation failed: " + (mk.err || ("exit " + mk.code)));
      const dl = Bun.spawn(["curl", "-sSLf", "--max-time", "0", ...extraCurlArgs, targetUrl], { stdout: "pipe", stderr: "ignore" });
      const up = Bun.spawn([...sshBase(hv), hv.ssh, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
      const w = (up as any).stdin;
      if (!w) throw new Error("ssh stdin unavailable");
      for await (const chunk of (dl.stdout as any)) {
        const u = chunk as Uint8Array;
        f.received += u.length;
        await w.write(u);
      }
      w.end();
      const [codeDl, codeUp, errUp] = await Promise.all([(dl as any).exited, (up as any).exited, new Response((up as any).stderr).text()]);
      if (codeDl !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("download: curl exit " + codeDl);
      }
      if (codeUp !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("remote write failed: " + (errUp || ("exit " + codeUp)));
      }
      const mv = await sshRun(["mv", partP, finalP]);
      if (mv.code !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("finalize failed: " + mv.err);
      }
    } else {
      const dl = Bun.spawn(["curl", "-sSLf", "--max-time", "0", ...extraCurlArgs, targetUrl], { stdout: "pipe", stderr: "ignore" });
      const w = Bun.file(partP).writer();
      try {
        for await (const chunk of (dl.stdout as any)) {
          const u = chunk as Uint8Array;
          f.received += u.length;
          await w.write(u);
        }
        w.end();
        const codeDl = await (dl as any).exited;
        if (codeDl !== 0) {
          try { unlinkSync(partP); } catch {}
          return fail("download: curl exit " + codeDl);
        }
        renameSync(partP, finalP);
      } catch (e: any) {
        try { w.end(); } catch {}
        try { unlinkSync(partP); } catch {}
        throw e;
      }
    }
    f.done = true;
    f.ok = true;
    audit("iso-fetch", f.name, `${f.received} bytes ok`);
    notify("iso.fetched", { file: f.name, ok: true, size: f.received });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

// ---------- torrent/magnet downloads (admin, aria2c on the panel host) ----------
function dirBytes(dir: string): number {
  let total = 0;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e);
    try {
      const st = statSync(p);
      if (st.isDirectory()) total += dirBytes(p);
      else total += st.size;
    } catch {
      /* vanishing file */
    }
  }
  return total;
}

function largestIso(dir: string): string | null {
  let best: string | null = null;
  let bestSize = -1;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const e of entries) {
    const p = join(dir, e);
    try {
      const st = statSync(p);
      if (st.isDirectory()) {
        const sub = largestIso(p);
        if (sub) {
          const s = statSync(sub).size;
          if (s > bestSize) {
            best = sub;
            bestSize = s;
          }
        }
      } else if (/\.iso$/i.test(e) && st.size > bestSize) {
        best = p;
        bestSize = st.size;
      }
    } catch {
      /* vanishing file */
    }
  }
  return best;
}

/** Torrent or magnet download via aria2c (panel host), then library move
 *  (local rename, remote SSH stream). Progress = bytes on disk (total unknown). */
export async function runTorrentFetch(id: string, source: string, targetDir: string, fnameOpt?: string, hv: HV = curHV()): Promise<void> {
  const f = fetches.get(id);
  const fail = (error: string) => {
    const cur = fetches.get(id);
    if (cur) {
      cur.done = true;
      cur.error = error;
    }
    audit("iso-torrent", f?.name ?? id, "failed: " + error);
    notify("iso.fetched", { file: f?.name, ok: false, error });
  };
  if (!f) return;
  const chk = await run(["sh", "-c", "command -v aria2c"]);
  if (chk.code !== 0) return fail("torrent/magnet requires 'aria2c' on the panel host (not installed)");
  const tmp = join(tmpdir(), "kisavm-torrent-" + id);
  try {
    mkdirSync(tmp, { recursive: true });
  } catch (e: any) {
    return fail("temp dir: " + (e?.message ?? e));
  }
  const cleanup = () => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {}
  };
  try {
    const dl = Bun.spawn(["aria2c", "--seed-time=0", "--summary-interval=0", "--console-log-level=warn", "--dir=" + tmp, "--allow-overwrite=true", source], {
      stdout: "ignore",
      stderr: "pipe",
    });
    // Progress = bytes on disk (total unknown until done).
    const exited = (dl as any).exited as Promise<number>;
    const ticker = setInterval(() => {
      const cur = fetches.get(id);
      if (cur && !cur.done) {
        try {
          cur.received = dirBytes(tmp);
        } catch {}
      }
    }, 2000);
    let code = 1;
    let errText = "";
    try {
      [code, errText] = await Promise.all([exited, new Response((dl as any).stderr).text()]);
    } finally {
      clearInterval(ticker);
    }
    if (code !== 0) return fail("aria2c exit " + code + (errText.trim() ? ": " + errText.trim().split("\n").slice(-3).join(" | ") : ""));
    const produced = largestIso(tmp);
    if (!produced) return fail("torrent finished but produced no .iso file");
    let fname: string;
    try {
      const base = fnameOpt ?? basename(produced);
      fname = sanitizeIsoName(/\.iso$/i.test(base) ? base : base + ".iso");
    } catch (e: any) {
      return fail("unusable torrent file name (" + (e?.message ?? e) + ") - set an explicit 'filename'");
    }
    const finalP = targetDir + "/" + fname;
    const partP = finalP + ".part";
    const ex = hv.remote ? await sshRun(["test", "-e", finalP], hv) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
    if (ex.code === 0) return fail("this ISO already exists");
    if (hv.remote) {
      if (!hv.ssh) return fail("hv.ssh required");
      const mk = await sshRun(["mkdir", "-p", targetDir], hv);
      if (mk.code !== 0) return fail("remote directory creation: " + (mk.err || ("exit " + mk.code)));
      const cat = Bun.spawn(["cat", produced], { stdout: "pipe", stderr: "ignore" });
      const up = Bun.spawn([...sshBase(hv), hv.ssh, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
      const w = (up as any).stdin;
      if (!w) throw new Error("ssh stdin unavailable");
      for await (const chunk of (cat.stdout as any)) {
        const u = chunk as Uint8Array;
        f.received += u.length;
        await w.write(u);
      }
      w.end();
      const [codeCat, codeUp, errUp] = await Promise.all([(cat as any).exited, (up as any).exited, new Response((up as any).stderr).text()]);
      if (codeCat !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("local read failed: exit " + codeCat);
      }
      if (codeUp !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("remote write failed: " + (errUp || ("exit " + codeUp)));
      }
      const mv = await sshRun(["mv", partP, finalP]);
      if (mv.code !== 0) {
        await sshRun(["rm", "-f", partP]);
        return fail("remote finalize: " + mv.err);
      }
    } else {
      try {
        mkdirSync(targetDir, { recursive: true });
        renameSync(produced, finalP);
      } catch (e: any) {
        return fail(e?.message ?? String(e));
      }
    }
    try {
      f.received = statSync(finalP).size;
    } catch {
      if (hv.remote) {
        /* size unknown remotely, keep streamed bytes */
      }
    }
    f.done = true;
    f.ok = true;
    audit("iso-torrent", fname, `${f.received} bytes ok`);
    notify("iso.fetched", { file: fname, ok: true, size: f.received });
  } catch (e: any) {
    fail(e?.message ?? String(e));
  } finally {
    cleanup();
  }
}

// ---------- persisted metrics (local sqlite, zero deps) ----------