// jobs.ts - Async jobs + downloads.
import type { HV } from "./types.js";
import { curHV } from "./hv.js";
import { run, sshRun, sshBase, sq } from "./exec.js";
import { unlinkSync, renameSync } from "node:fs";
import { dirname } from "node:path";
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

export async function contentLength(targetUrl: string): Promise<number> {
  try {
    const r = await run(["curl", "-sSLf", "-I", "--max-time", "20", targetUrl]);
    if (r.code !== 0) return 0;
    const m = r.out.match(/^content-length:\s*(\d+)/im);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

export async function runFetch(id: string, targetUrl: string, finalP: string, hv: HV = curHV()): Promise<void> {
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
    f.total = await contentLength(targetUrl);
    if (hv.remote) {
      const mk = await sshRun(["mkdir", "-p", dirname(finalP)], hv);
      if (mk.code !== 0) return fail("remote directory creation failed: " + (mk.err || ("exit " + mk.code)));
      const dl = Bun.spawn(["curl", "-sSLf", "--max-time", "0", targetUrl], { stdout: "pipe", stderr: "ignore" });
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
      const dl = Bun.spawn(["curl", "-sSLf", "--max-time", "0", targetUrl], { stdout: "pipe", stderr: "ignore" });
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

// ---------- persisted metrics (local sqlite, zero deps) ----------