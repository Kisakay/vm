// isos.ts - /api/isos routes (+ cloud-images, uploads).
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { curHV } from "../hv.js";
import { FETCH_ALLOW, ISO_DIR, LOCAL_ISO_DIRS, REMOTE_ISO_DIRS } from "../config.js";
import { remoteWritableIsoDir, run, sq, sshBase, sshRun, virshCmd } from "../exec.js";
import { CLOUD_IMAGES, detectIsoDistro, parseLsL, sanitizeIsoName } from "../../lib.js";
import { fetches, runFetch } from "../jobs.js";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { audit, notify } from "../audit.js";
import { poolDirPath, refreshPool, resolvePool } from "../storage.js";
import { verifyCloudImage } from "../cloud.js";
import { dirname } from "node:path";

export async function handleIsoRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, url, p, role, hv, T } = ctx;

        if (p === "/api/isos" && req.method === "GET") {
          if (curHV().remote) {
            // ISOs live on the hypervisor: listing via SSH (virsh does not list files).
            const out: Array<{ path: string; size: number; distro: unknown }> = [];
            for (const d of REMOTE_ISO_DIRS) {
              const r = await sshRun(["ls", "-l", "--block-size=1", d]);
              if (r.code === 0 && r.out) {
                for (const f of parseLsL(r.out, d)) {
                  const base = f.path.split("/").pop() ?? f.path;
                  out.push({ ...f, distro: detectIsoDistro(base) });
                }
              }
            }
            return Response.json({ ok: true, isos: out });
          }
          const out: Array<{ path: string; size: number; distro: unknown }> = [];
          for (const d of LOCAL_ISO_DIRS) {
            const r = await run(["ls", "-l", "--block-size=1", d]);
            if (r.code === 0 && r.out) {
              for (const f of parseLsL(r.out, d)) {
                const base = f.path.split("/").pop() ?? f.path;
                out.push({ ...f, distro: detectIsoDistro(base) });
              }
            }
          }
          return Response.json({ ok: true, isos: out });
        }
        if (p === "/api/isos/downloads" && req.method === "GET") {
          const now = Date.now();
          for (const [id, f] of fetches) {
            if (f.done && now - f.started > 3600_000) fetches.delete(id);
          }
          return Response.json({
            ok: true,
            downloads: [...fetches.values()].map((f) => ({
              id: f.id, name: f.name, url: f.url, received: f.received, total: f.total,
              started: f.started, done: f.done, ok: f.ok, error: f.error,
            })).reverse(),
          });
        }

        if (p === "/api/isos/fetch" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          const b = (await req.json().catch(() => ({}))) as any;
          const targetUrl = String(b.url ?? "").trim();
          let fname: string;
          try {
            fname = sanitizeIsoName(String(b.filename ?? targetUrl.split("?")[0].split("/").pop() ?? ""));
          } catch (e: any) {
            return bad(e.message, 400);
          }
          let host = "";
          try {
            const u = new URL(targetUrl);
            if (u.protocol !== "https:") return bad("https only", 400);
            host = u.hostname.toLowerCase();
          } catch {
            return bad("invalid URL", 400);
          }
          if (!FETCH_ALLOW.includes(host)) return bad("mirror not allowed (see FETCH_ALLOW_HOSTS)", 403);
          let targetDir: string;
          if (curHV().remote) {
            const wd = await remoteWritableIsoDir();
            if (!wd.ok) return bad(wd.error ?? "no writable ISO folder", 500);
            targetDir = wd.dir as string;
          } else {
            targetDir = ISO_DIR;
          }
          if (!targetDir) return bad("no ISO directory configured", 500);
          const finalP = targetDir + "/" + fname;
          const ex = curHV().remote ? await sshRun(["test", "-e", finalP]) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
          if (ex.code === 0) return bad("this ISO already exists", 409);
          const id = randomBytes(8).toString("hex");
          fetches.set(id, { id, name: fname, url: targetUrl, received: 0, total: 0, started: Date.now(), done: false, ok: false, error: "" });
          audit("iso-fetch", T + fname, targetUrl, req);
          void runFetch(id, targetUrl, finalP);
          return Response.json({ ok: true, job: id, message: `download of '${fname}' started` });
        }

        if (p === "/api/cloud-images" && req.method === "GET") {
          if (role !== "admin") return bad("admin required", 403);
          const hv = curHV();
          const rp = await resolvePool(url.searchParams.get("pool") ?? undefined);
          const poolName = rp.ok ? (rp.pool as string) : hv.pool;
          const images = [];
          for (const img of Object.values(CLOUD_IMAGES)) {
            const chk = await run(virshCmd(["vol-info", "--pool", poolName, img.vol], hv));
            images.push({ id: img.id, label: img.label, vol: img.vol, url: img.url, pool: poolName, present: chk.code === 0 });
          }
          const downloads = [...fetches.values()]
            .filter((f) => Object.values(CLOUD_IMAGES).some((img) => img.vol === f.name))
            .map((f) => ({ id: f.id, name: f.name, url: f.url, received: f.received, total: f.total, started: f.started, done: f.done, ok: f.ok, error: f.error }))
            .reverse();
          return Response.json({ ok: true, pool: poolName, poolAuto: !!rp.auto, images, downloads });
        }

        if (p === "/api/cloud-images/fetch" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          const hv = curHV();
          const b = (await req.json().catch(() => ({}))) as any;
          const img = CLOUD_IMAGES[String(b.distro ?? "").trim()];
          if (!img) return bad(`unknown distro (choices: ${Object.keys(CLOUD_IMAGES).join(", ")})`, 400);
          let host = "";
          try {
            const u = new URL(img.url);
            if (u.protocol !== "https:") return bad("https only", 400);
            host = u.hostname.toLowerCase();
          } catch {
            return bad("invalid URL", 400);
          }
          if (!FETCH_ALLOW.includes(host)) return bad("mirror not allowed (see FETCH_ALLOW_HOSTS)", 403);
          const rp = await resolvePool(typeof b.pool === "string" && b.pool.trim() ? b.pool : undefined);
          if (!rp.ok) return bad(rp.error ?? "pool unavailable", 400);
          const poolName = rp.pool as string;
          const poolDir = await poolDirPath(poolName, hv);
          if (!poolDir) return bad(`pool '${poolName}' has no path (dir/fs type required for the cache)`, 400);
          const finalP = poolDir + "/" + img.vol;
          const ex = hv.remote ? await sshRun(["test", "-e", finalP], hv) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
          if (ex.code === 0) {
            // File already on disk but possibly invisible to libvirt
            // (downloaded before auto-refresh, manual copy): synchronous
            // rescan, and success if the volume is now visible.
            await refreshPool(poolName, hv);
            const re = await run(virshCmd(["vol-info", "--pool", poolName, img.vol], hv));
            if (re.code === 0) return Response.json({ ok: true, cached: true, message: `image '${img.label}' already cached (pool '${poolName}')` });
            return bad(`image '${img.label}' already cached (pool '${poolName}')`, 409);
          }
          const id = randomBytes(8).toString("hex");
          // Guard: check writability BEFORE downloading 300+ MB
          // (otherwise download → Permission denied at write time loop).
          if (hv.remote) {
            const mk = await sshRun(["mkdir", "-p", poolDir], hv);
            if (mk.code !== 0) return bad(`pool directory '${poolDir}' cannot be created on the hypervisor: ${mk.err || ("exit " + mk.code)}`, 500);
            const w = await sshRun(["test", "-w", poolDir], hv);
            if (w.code !== 0) {
              const user = (hv.ssh.split("@")[0] || "user").trim() || "user";
              return bad(`pool '${poolName}' not writable for '${hv.ssh}' (${poolDir}). On the hypervisor, as root: chown ${user}:libvirtd ${poolDir} && chmod 775 ${poolDir}`, 500);
            }
          } else {
            try {
              mkdirSync(poolDir, { recursive: true });
              const probe = poolDir + "/.wtest-" + randomBytes(4).toString("hex");
              writeFileSync(probe, "");
              unlinkSync(probe);
            } catch {
              return bad(`pool '${poolName}' not writable (${poolDir}): check directory owner/permissions on the host`, 500);
            }
          }
          fetches.set(id, { id, name: img.vol, url: img.url, received: 0, total: 0, started: Date.now(), done: false, ok: false, error: "" });
          audit("cloud-fetch", T + img.vol, img.url, req);
          void runFetch(id, img.url, finalP, hv).then(() => verifyCloudImage(id, img.id, finalP, hv)).then(() => {
            // The file was just dropped outside libvirt control: without a rescan,
            // `vol-info` (GET /api/cloud-images, creation) would stay blind.
            if (fetches.get(id)?.ok) void refreshPool(poolName, hv);
          });
          return Response.json({ ok: true, job: id, message: `download of '${img.label}' started (${img.sumsAlgo} checksum verified at the end)` });
        }

        if (p === "/api/isos/upload" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          // Raw upload (octet-stream + X-Filename header): streamed without buffering,
          // large ISOs never pass through RAM. Via reverse proxy, body
          // limit is proxy-side; direct (SSH tunnel) has no limit.
          const rawName = req.headers.get("x-filename") ?? "";
          let fname: string;
          try { fname = sanitizeIsoName(rawName); } catch (e: any) { return bad(e.message, 400); }
          if (!req.body) return bad("empty body", 400);
          let targetDir: string;
          if (curHV().remote) {
            const wd = await remoteWritableIsoDir();
            if (!wd.ok) return bad(wd.error ?? "no writable ISO folder", 500);
            targetDir = wd.dir as string;
          } else {
            targetDir = ISO_DIR;
          }
          if (!targetDir) return bad("no ISO directory configured", 500);
          const finalP = targetDir + "/" + fname;
          const partP = finalP + ".part";
          const ex = curHV().remote ? await sshRun(["test", "-e", finalP]) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
          if (ex.code === 0) return bad("this ISO already exists", 409);
          let received = 0;
          const pump = async (write: (c: Uint8Array) => unknown, done: () => unknown) => {
            for await (const chunk of req.body as any) {
              const u = chunk as Uint8Array;
              received += u.length;
              await write(u);
            }
            await done();
          };
          try {
            if (curHV().remote) {
              if (!curHV().ssh) return bad("curHV().ssh required", 500);
              const mk = await sshRun(["mkdir", "-p", dirname(finalP)]);
              if (mk.code !== 0) return bad("remote directory creation: " + (mk.err || ("exit " + mk.code)), 500);
              const proc = Bun.spawn([...sshBase(), curHV().ssh, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
              const stdin = (proc as any).stdin;
              if (!stdin) throw new Error("ssh stdin unavailable");
              await pump((c) => stdin.write(c), () => stdin.end());
              const [err, code] = await Promise.all([(new Response((proc as any).stderr).text()), (proc as any).exited]);
              if (code !== 0) { await sshRun(["rm", "-f", partP]); return bad("remote write: " + (err || ("exit " + code)), 500); }
              const mv = await sshRun(["mv", partP, finalP]);
              if (mv.code !== 0) { await sshRun(["rm", "-f", partP]); return bad("remote finalization: " + mv.err, 500); }
            } else {
              const w = Bun.file(partP).writer();
              try {
                await pump((c) => w.write(c), () => w.end());
                renameSync(partP, finalP);
              } catch (e: any) {
                try { w.end(); } catch {}
                try { unlinkSync(partP); } catch {}
                throw e;
              }
            }
          } catch (e: any) {
            return bad(e?.message ?? String(e), 500);
          }
          audit("upload", finalP, received + " o", req);
          notify("iso.uploaded", { hv: hv.name, path: finalP, size: received });
          return Response.json({ ok: true, path: finalP, size: received });
        }

  return null;
}
