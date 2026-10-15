// isos.ts - /api/isos routes (+ cloud-images, uploads).
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { curHV } from "../hv.js";
import { FETCH_ALLOW, ISO_DIR, LOCAL_ISO_DIRS, REMOTE_ISO_DIRS } from "../config.js";
import { remoteWritableIsoDir, run, sq, sshBase, sshRun, virshCmd } from "../exec.js";
import { CLOUD_IMAGES, detectIsoDistro, isSeedIso, parseLsL, sanitizeIsoName } from "../../lib.js";
import { fetches, runFetch, runTorrentFetch } from "../jobs.js";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { audit, notify } from "../audit.js";
import { poolDirPath, refreshPool, resolvePool } from "../storage.js";
import { verifyCloudImage } from "../cloud.js";
import { dirname } from "node:path";

/** First hextet that is not empty (handles "::" compression). */
function firstHextet(ip: string): string {
  const g = ip.toLowerCase().split(":").find((x) => x.length > 0) ?? "";
  return g.padStart(4, "0").slice(0, 4);
}

/** True only for globally routable addresses (SSRF guard for admin-pasted URLs). */
function ipIsGlobal(ip: string): boolean {
  const v4mapped = ip.includes(".") ? ip.split(":").pop() ?? "" : "";
  if (v4mapped && isIP(v4mapped) === 4) return ipIsGlobal(v4mapped);
  if (isIP(ip) === 4) {
    const p = ip.split(".").map(Number);
    if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    if (p[0] === 10 || p[0] === 127 || p[0] === 0 || p[0] >= 224) return false;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
    if (p[0] === 192 && p[1] === 168) return false;
    if (p[0] === 169 && p[1] === 254) return false;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false; // CGNAT
    if (p[0] === 192 && (p[1] === 0 || p[1] === 2)) return false; // docs/test
    return true;
  }
  if (isIP(ip) === 6) {
    const h = firstHextet(ip);
    if (h === "0000") return false; // :: (unspecified)
    if (ip.toLowerCase() === "::1") return false;
    if (h[0] === "f" && (h[1] === "c" || h[1] === "d")) return false; // fc00::/7 unique-local
    if (h.startsWith("fe80") || h.startsWith("fe90") || h.startsWith("fea0") || h.startsWith("feb0")) return false; // fe80::/10
    if (h[0] === "f" && h[1] === "f") return false; // ff00::/8 multicast
    if (h === "2001" && ip.toLowerCase().startsWith("2001:db8")) return false; // documentation
    return true;
  }
  return false;
}

/** First globally routable IP of a hostname (null = unresolvable or internal).
 *  Used to pin curl (--resolve) and close the DNS-rebinding gap. */
async function pickGlobalIp(host: string): Promise<string | null> {
  try {
    const all = await lookup(host, { all: true });
    return all.find((a) => ipIsGlobal(a.address))?.address ?? all.find((a) => a.family === 4 && ipIsGlobal(a.address))?.address ?? null;
  } catch {
    return null;
  }
}

/** Display name of a magnet link (dn param, never trusted for the filesystem). */
function magnetDisplay(source: string): string {
  try {
    const dn = new URL(source).searchParams.get("dn")?.trim() ?? "";
    if (dn) return dn.slice(0, 80);
  } catch {}
  return "magnet-download";
}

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
                  if (isSeedIso(f.path)) continue; // cloud-init internal, not a library ISO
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
                if (isSeedIso(f.path)) continue; // cloud-init internal, not a library ISO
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
          if (!targetUrl || targetUrl.length > 2048) return bad("invalid URL", 400);
          const isMagnet = /^magnet:\?/i.test(targetUrl);
          let parsed: URL | null = null;
          let torrent = isMagnet;
          if (!isMagnet) {
            try {
              parsed = new URL(targetUrl);
            } catch {
              return bad("invalid URL", 400);
            }
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return bad("http(s) or magnet: only", 400);
            if (/\.torrent([?#]|$)/i.test(parsed.pathname)) torrent = true;
          }
          // Optional explicit filename (required when the torrent name is unusable).
          let fnameOpt = "";
          const rawFname = String(b.filename ?? "").trim();
          if (rawFname && !isMagnet) {
            try {
              fnameOpt = sanitizeIsoName(rawFname);
            } catch (e: any) {
              return bad(e.message, 400);
            }
          } else if (rawFname) {
            try {
              fnameOpt = sanitizeIsoName(/\.iso$/i.test(rawFname) ? rawFname : rawFname + ".iso");
            } catch (e: any) {
              return bad(e.message, 400);
            }
          }
          let targetDir: string;
          if (curHV().remote) {
            const wd = await remoteWritableIsoDir();
            if (!wd.ok) return bad(wd.error ?? "no writable ISO directory", 500);
            targetDir = wd.dir as string;
          } else {
            targetDir = ISO_DIR;
          }
          if (!targetDir) return bad("no ISO directory configured", 500);
          if (torrent) {
            const disp = fnameOpt || (isMagnet ? magnetDisplay(targetUrl) : parsed!.pathname.split("/").pop() || "torrent-download");
            const id = randomBytes(8).toString("hex");
            fetches.set(id, { id, name: disp, url: targetUrl, received: 0, total: 0, started: Date.now(), done: false, ok: false, error: "" });
            audit("iso-torrent", T + disp, targetUrl, req);
            void runTorrentFetch(id, targetUrl, targetDir, fnameOpt || undefined);
            return Response.json({ ok: true, job: id, message: `torrent download '${disp}' started (aria2c, no seeding)` });
          }
          let fname: string;
          if (fnameOpt) {
            fname = fnameOpt;
          } else {
            try {
              fname = sanitizeIsoName(String(parsed!.pathname.split("/").pop() ?? ""));
            } catch (e: any) {
              return bad(e.message, 400);
            }
          }
          const host = parsed!.hostname.toLowerCase();
          // SSRF guard: allowlist bypasses the check, anything else must
          // resolve to a public IP (pinned via --resolve against rebinding).
          let resolveArgs: string[] = [];
          if (!FETCH_ALLOW.includes(host)) {
            const pin = await pickGlobalIp(parsed!.hostname);
            if (!pin) return bad("URL host does not resolve to a public IP (SSRF guard - allowlist: FETCH_ALLOW_HOSTS)", 403);
            const port = parsed!.port || (parsed!.protocol === "https:" ? "443" : "80");
            resolveArgs = ["--resolve", `${parsed!.hostname}:${port}:${pin}`];
          }
          const finalP = targetDir + "/" + fname;
          const ex = curHV().remote ? await sshRun(["test", "-e", finalP]) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
          if (ex.code === 0) return bad("this ISO already exists", 409);
          const id = randomBytes(8).toString("hex");
          fetches.set(id, { id, name: fname, url: targetUrl, received: 0, total: 0, started: Date.now(), done: false, ok: false, error: "" });
          audit("iso-fetch", T + fname, targetUrl, req);
          void runFetch(id, targetUrl, finalP, curHV(), resolveArgs);
          return Response.json({ ok: true, job: id, message: `downloading '${fname}' started` });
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
          if (!poolDir) return bad(`pool '${poolName}' has no path (dir/fs type required for cache)`, 400);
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
            if (mk.code !== 0) return bad(`pool directory '${poolDir}' cannot be created on hypervisor: ${mk.err || ("exit " + mk.code)}`, 500);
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
              return bad(`pool '${poolName}' not writable (${poolDir}): check host directory owner/permissions`, 500);
            }
          }
          fetches.set(id, { id, name: img.vol, url: img.url, received: 0, total: 0, started: Date.now(), done: false, ok: false, error: "" });
          audit("cloud-fetch", T + img.vol, img.url, req);
          void runFetch(id, img.url, finalP, hv).then(() => verifyCloudImage(id, img.id, finalP, hv)).then(() => {
            // The file was just dropped outside libvirt control: without a rescan,
            // `vol-info` (GET /api/cloud-images, creation) would stay blind.
            if (fetches.get(id)?.ok) void refreshPool(poolName, hv);
          });
          return Response.json({ ok: true, job: id, message: `downloading '${img.label}' started (${img.sumsAlgo} checksum verified at the end)` });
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
            if (!wd.ok) return bad(wd.error ?? "no writable ISO directory", 500);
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
              if (mv.code !== 0) { await sshRun(["rm", "-f", partP]); return bad("remote finalize: " + mv.err, 500); }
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
          audit("upload", finalP, received + " B", req);
          notify("iso.uploaded", { hv: hv.name, path: finalP, size: received });
          return Response.json({ ok: true, path: finalP, size: received });
        }

  return null;
}
