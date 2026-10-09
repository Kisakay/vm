// vm-manager - minimal Bun backend that wraps virsh / qemu-img / virt-install.
// No npm dependency. Run with: bun run server.ts
//
// Env:
//   PORT=13501 HOST=127.0.0.1
//   VM_API_KEY=<key>              : API key (recommended in prod via file)
//   VM_API_KEY_FILE=./data/api.key : file containing the key (chmod 600)
//   IMAGE_DIR=/var/lib/libvirt/images ISO_DIR=/var/lib/libvirt/isos
//
// Auth: all /api/* routes require `Authorization: Bearer <key>`.
// Generate a key: bun run genkey

import { timingSafeEqual, createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { parseDomstats, parseDommemstat, detectOS, parseGraphics, parseDomblklist, parseLsL, parseSnapshotList, sanitizeIsoName, parsePoolInfo, parseProcNetDev } from "./lib.ts";

const PORT = Number(process.env.PORT ?? 13501);
const HOST = process.env.HOST ?? "127.0.0.1";
const IMAGE_DIR = process.env.IMAGE_DIR ?? "/var/lib/libvirt/images";
const ISO_DIR = process.env.ISO_DIR ?? "/var/lib/libvirt/isos";
// Remote mode: the virsh daemon lives on another host (e.g. 192.168.50.10).
//   LIBVIRT_URI=qemu+ssh://root@192.168.50.10/system
//   REMOTE_SSH=root@192.168.50.10  (host where disks + ISOs live)
// Empty = local daemon.
const LIBVIRT_URI = process.env.LIBVIRT_URI ?? "";
const REMOTE_SSH = process.env.REMOTE_SSH ?? "";
const LIBVIRT_POOL = process.env.LIBVIRT_POOL ?? "default";
const SSH_KEY_FILE = process.env.SSH_KEY_FILE ?? "";
const SSH_KNOWN_HOSTS_FILE = process.env.SSH_KNOWN_HOSTS_FILE ?? "";
const SSH_STRICT = process.env.SSH_STRICT_HOST_CHECK ?? "accept-new";
const REMOTE_ISO_DIRS = (process.env.REMOTE_ISO_DIRS ?? "/var/lib/libvirt/isos,/var/lib/libvirt/images,/srv/isos").split(",").map((s) => s.trim()).filter(Boolean);
const LOCAL_ISO_DIRS = [ISO_DIR, IMAGE_DIR, "/srv/isos"];
const REMOTE = LIBVIRT_URI !== "";
// Host key verification on the libvirt side: normal (default, safe) or ignore (TOFU, discouraged).
const LIBVIRT_KNOWN_HOSTS_VERIFY = process.env.LIBVIRT_KNOWN_HOSTS_VERIFY ?? "normal";
// noVNC console: static files + built-in WebSocket->VNC bridge (no external websockify).
const NOVNC_DIR = process.env.NOVNC_DIR ?? ""; // e.g. ${pkgs.novnc}/share/webapps/novnc (empty = console disabled)
const CONSOLE_URL_BASE = process.env.CONSOLE_URL_BASE ?? ""; // e.g. https://vm.example.com (default: http://HOST:PORT)
const VNC_LISTEN = process.env.VNC_LISTEN ?? (REMOTE ? "0.0.0.0" : "127.0.0.1");
const CONSOLE_TOKEN_TTL_MS = 90_000;

// Effective URI: the base + the SSH options (key, known_hosts) passed to libvirt.
// Without it, virsh's internal ssh would use neither your key nor your known_hosts.
function buildUri(): string {
  if (!REMOTE) return "";
  const params: string[] = [];
  if (SSH_KEY_FILE) params.push(`keyfile=${SSH_KEY_FILE}`);
  if (SSH_KNOWN_HOSTS_FILE) params.push(`known_hosts=${SSH_KNOWN_HOSTS_FILE}`);
  if (LIBVIRT_KNOWN_HOSTS_VERIFY === "ignore") params.push("known_hosts_verify=ignore");
  if (!params.length) return LIBVIRT_URI;
  return LIBVIRT_URI + (LIBVIRT_URI.includes("?") ? "&" : "?") + params.join("&");
}
const EFFECTIVE_URI = buildUri();

function remoteHost(): string | null {
  if (!REMOTE) return null;
  const m = LIBVIRT_URI.match(/@([^/:]+)/) ?? LIBVIRT_URI.match(/:\/\/([^/:]+)/);
  return m ? m[1] : LIBVIRT_URI;
}

const NAME_RE = /^[a-zA-Z0-9._-]+$/;
const ACTIONS = new Set(["start", "shutdown", "reboot", "destroy", "suspend", "resume", "autostart", "noautostart"]);

// ---------- API key ----------
function loadApiKey(): string {
  const fromEnv = (process.env.VM_API_KEY ?? "").trim();
  if (fromEnv) return fromEnv;
  const file = process.env.VM_API_KEY_FILE ?? "./data/api.key";
  if (existsSync(file)) {
    const k = readFileSync(file, "utf8").trim().split("\n")[0]?.trim() ?? "";
    if (k) return k;
  }
  console.error(
    "ERROR: no API key configured.\n" +
    "  Generate one:  bun run genkey\n" +
    "  Then export VM_API_KEY or VM_API_KEY_FILE and restart.",
  );
  process.exit(1);
}
const API_KEY: string = loadApiKey();
const API_KEY_SOURCE = (process.env.VM_API_KEY ?? "").trim() ? "env" : "file";
console.error(`[auth] API key loaded (${API_KEY_SOURCE}, ${API_KEY.length} chars)`);
if (API_KEY.length < 32) {
  console.error("ERROR: VM_API_KEY too short (min 32 characters).");
  process.exit(1);
}
const API_KEY_HASH = createHash("sha256").update(API_KEY).digest();

// ---------- anti brute-force rate limit (memory) ----------
const fails = new Map<string, { n: number; resetAt: number; banUntil: number }>();
function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || (req as any).socket?.remoteAddress
    || "unknown";
}
function isAuthorized(req: Request): boolean {
  const ip = clientIp(req);
  const now = Date.now();
  const st = fails.get(ip);
  if (st && st.banUntil > now) return false; // banned: even a valid key is rejected (anti-enumeration)
  const auth = req.headers.get("authorization") ?? "";
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  let ok = false;
  if (m) {
    const h = createHash("sha256").update(m[1]).digest();
    ok = h.length === API_KEY_HASH.length && timingSafeEqual(h, API_KEY_HASH);
  }
  if (ok) {
    fails.delete(ip);
    return true;
  }
  const s = st && st.resetAt > now ? st : { n: 0, resetAt: now + 60_000, banUntil: 0 };
  s.n++;
  if (s.n >= 10) s.banUntil = now + 5 * 60_000; // 10 failures/min -> 5 min ban
  fails.set(ip, s);
  return false;
}

// ---------- helpers virsh ----------
async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: out.trim(), err: err.trim() };
  } catch (e: any) {
    return { code: 127, out: "", err: e?.message ?? String(e) };
  }
}

function bad(msg: string, status = 400) {
  return Response.json({ ok: false, error: msg }, { status });
}

// All virsh calls go through the URI (local or qemu+ssh://…).
function virshCmd(args: string[]): string[] {
  return REMOTE ? ["virsh", "-c", EFFECTIVE_URI, ...args] : ["virsh", ...args];
}

function sshBase(): string[] {
  const a = ["ssh", "-o", "BatchMode=yes", "-o", `StrictHostKeyChecking=${SSH_STRICT}`, "-o", "ConnectTimeout=10"];
  if (SSH_KEY_FILE) a.push("-i", SSH_KEY_FILE);
  if (SSH_KNOWN_HOSTS_FILE) a.push("-o", `UserKnownHostsFile=${SSH_KNOWN_HOSTS_FILE}`);
  return a;
}

// Command run ON the remote hypervisor (ISO listing, debug...).
// Disk/VM operations go through libvirt (vol-create-as, virt-install --connect).
// Each argument is quoted for the remote shell (names with spaces OK).
const sq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
async function sshRun(remoteCmd: string[]) {
  if (!REMOTE_SSH) throw new Error("REMOTE_SSH not configured (required in remote mode)");
  return run([...sshBase(), REMOTE_SSH, "--", ...remoteCmd.map(sq)]);
}
// Shell string run as is (redirections...). Only use with paths already quoted via sq().
async function sshRaw(shell: string) {
  if (!REMOTE_SSH) throw new Error("REMOTE_SSH not configured (required in remote mode)");
  return run([...sshBase(), REMOTE_SSH, shell]);
}

// Hypervisor network counters (local: direct /proc, remote: SSH).
async function readNet(): Promise<Array<{ name: string; rx: number; tx: number }>> {
  if (REMOTE) {
    const r = await sshRun(["cat", "/proc/net/dev"]);
    return r.code === 0 ? parseProcNetDev(r.out) : [];
  }
  try {
    return parseProcNetDev(readFileSync("/proc/net/dev", "utf8"));
  } catch {
    return [];
  }
}

async function readUptime(): Promise<{ sec: number; kernel: string }> {
  if (REMOTE) {
    const [u, k] = await Promise.all([sshRun(["cat", "/proc/uptime"]), sshRun(["uname", "-r"])]);
    return { sec: Math.floor(Number(u.out.split(/\s+/)[0]) || 0), kernel: (k.out.split("\n")[0] || "").trim() };
  }
  let sec = 0;
  try {
    sec = Math.floor(Number(readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]));
  } catch {}
  const kr = await run(["uname", "-r"]);
  return { sec, kernel: kr.code === 0 ? kr.out.split("\n")[0].trim() : "" };
}

function parseDominfo(text: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i === -1) continue;
    m[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return m;
}

function parseMemToMiB(s: string): number {
  s = s.trim().toUpperCase().replace(/\s+/g, "");
  const m = s.match(/^([\d.]+)(KIB|MIB|GIB|K|M|G|KB|MB|GB)?$/);
  if (!m) throw new Error(`invalid memory size: ${s} (e.g. 4G, 4096M)`);
  const n = parseFloat(m[1]);
  const u = m[2] ?? "M";
  if (u.startsWith("K")) return Math.round(n / 1024);
  if (u.startsWith("M")) return Math.round(n);
  return Math.round(n * 1024);
}

function parseDiskToG(s: string): string {
  s = s.trim().toUpperCase().replace(/\s+/g, "");
  if (!/^[\d.]+[GMK]?$/.test(s)) throw new Error(`invalid disk size: ${s} (e.g. 140G)`);
  return s.endsWith("G") || s.endsWith("M") || s.endsWith("K") ? s : s + "G";
}

async function listVMs() {
  const v = await run(virshCmd(["list", "--all", "--name"]));
  if (v.code === 127) throw new Error("virsh binary not found (even in remote mode, the virsh client is required locally)");
  if (v.code !== 0) throw new Error(v.err || "virsh list failed");
  const names = v.out.split("\n").map((s) => s.trim()).filter(Boolean);
  return Promise.all(
    names.map(async (name) => {
      const [info, blk, xml] = await Promise.all([
        run(virshCmd(["dominfo", name])),
        run(virshCmd(["domblklist", name, "--details"])),
        run(virshCmd(["dumpxml", name])),
      ]);
      const d = parseDominfo(info.out);
      return {
        name,
        state: d["State"] ?? "unknown",
        autostart: (d["Autostart"] ?? "").toLowerCase().includes("en"),
        cpu: Number(d["CPU(s)"] ?? 0) || 0,
        maxMemKiB: Number(d["Max memory"]?.split(" ")[0] ?? 0) || 0,
        usedMemKiB: Number(d["Used memory"]?.split(" ")[0] ?? 0) || 0,
        disks: parseDomblklist(blk.out),
        id: d["Id"] ?? "-",
        os: detectOS(xml.out, name),
        graphics: parseGraphics(xml.out),
      };
    }),
  );
}

// ---------- console (ephemeral tokens, TTL; no more single use: noVNC reconnects) ----------
const consoleTokens = new Map<string, { host: string; port: number; expires: number }>();
const statTickets = new Map<string, { name: string; expires: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of consoleTokens) if (s.expires < now) consoleTokens.delete(t);
  for (const [t, s] of statTickets) if (s.expires < now) statTickets.delete(t);
}, 60_000);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".png": "image/png", ".ico": "image/x-icon", ".svg": "image/svg+xml",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
};

// Static file under public/<dir> (shared anti-traversal guard).
async function servePublicFile(rel: string, dir: string) {
  if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
    return bad("invalid path", 400);
  }
  const ext = rel.slice(rel.lastIndexOf("."));
  const f = Bun.file(import.meta.dir + "/public/" + dir + "/" + rel);
  if (!(await f.exists())) return bad("not found", 404);
  return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", "Cache-Control": "public, max-age=3600" } });
}

// TypeScript → browser JS transpiler (no typecheck here: `bun run typecheck`).
const tsTranspiler = new Bun.Transpiler({ loader: "ts" });
const tsCache = new Map<string, string>();

// ---------- server ----------
const server = Bun.serve<{ target?: { host: string; port: number }; sock?: any; statName?: string; stopStat?: () => void }>({
  port: PORT,
  hostname: HOST,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === "/" || p === "/index.html") return new Response(Bun.file(import.meta.dir + "/public/index.html"));
    if (p === "/health") {
      return Response.json({ ok: true, mode: REMOTE ? "remote" : "local", host: remoteHost(), console: NOVNC_DIR !== "" });
    }

    // Static noVNC files (vnc.html + core/vendor/app): public, no secret.
    if (p === "/console/" || p.startsWith("/console/")) {
      if (!NOVNC_DIR) return bad("console disabled (NOVNC_DIR empty)", 404);
      const rel = decodeURIComponent(p.slice("/console/".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return bad("invalid path", 400);
      // noVNC >= 1.5 requests these files if they exist, warning otherwise:
      // we reply {} to avoid 404 noise (no forced setting).
      if (rel === "defaults.json" || rel === "mandatory.json") {
        return new Response("{}", { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" } });
      }
      const ext = rel.slice(rel.lastIndexOf("."));
      const f = Bun.file(NOVNC_DIR + "/" + rel);
      if (!(await f.exists())) return bad("not found", 404);
      return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", "Cache-Control": "public, max-age=3600" } });
    }

    // Vendored SPICE client (spice-html5) + custom console.html page: public, no secret.
    if (p === "/spice/" || p.startsWith("/spice/")) {
      const rel = decodeURIComponent(p.slice("/spice/".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return bad("invalid path", 400);
      const ext = rel.slice(rel.lastIndexOf("."));
      const f = Bun.file(import.meta.dir + "/public/spice/" + rel);
      if (!(await f.exists())) return bad("not found", 404);
      return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", "Cache-Control": "public, max-age=3600" } });
    }

    // Front-end assets: CSS as is + TypeScript transpiled on the fly
    // (zero build step, 100% local). /js/x.js <- public/ts/x.ts
    if (p === "/css/" || p.startsWith("/css/")) {
      return servePublicFile(p.slice("/css/".length), "css");
    }
    if (p.startsWith("/js/") && p.endsWith(".js")) {
      const rel = decodeURIComponent(p.slice("/js/".length, -".js".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
        return bad("invalid path", 400);
      }
      try {
        const src = readFileSync(import.meta.dir + "/public/ts/" + rel + ".ts", "utf8");
        let js = tsCache.get(rel);
        if (js === undefined) {
          js = tsTranspiler.transformSync(src);
          tsCache.set(rel, js);
        }
        return new Response(js, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
      } catch {
        return bad("not found", 404);
      }
    }

    // WebSocket → TCP bridge (VNC or SPICE, pure byte relay). Auth = token
    // ephemeral in query (the browser cannot set a header in WS).
    // TTL only, not single use: clients reconnect (reconnect=true).
    if (p === "/websockify" || p === "/websockify/") {
      if (!NOVNC_DIR) return new Response("console disabled", { status: 404 });
      const token = url.searchParams.get("token") ?? "";
      const sess = token ? consoleTokens.get(token) : undefined;
      if (!sess || sess.expires < Date.now()) return new Response("forbidden", { status: 403 });
      const upgraded = srv.upgrade(req, {
        data: { target: { host: sess.host, port: sess.port } },
        headers: { "Sec-WebSocket-Protocol": "binary" },
      });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }

    // Live stats per socket: ephemeral ticket (POST /api/vms/:name/stats-ticket),
    // then wss://.../ws/stats?name=X&ticket=Y. Push every 2 s, no polling.
    if (p === "/ws/stats") {
      const token = url.searchParams.get("ticket") ?? "";
      const qn = url.searchParams.get("name") ?? "";
      const sess = token ? statTickets.get(token) : undefined;
      if (!sess || sess.expires < Date.now() || sess.name !== qn || !NAME_RE.test(qn)) {
        return new Response("forbidden", { status: 403 });
      }
      statTickets.delete(token);
      const upgraded = srv.upgrade(req, { data: { statName: qn } });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }

    if (p.startsWith("/api/")) {
      if (!isAuthorized(req)) {
        const st = fails.get(clientIp(req));
        if (st && st.banUntil > Date.now()) return bad("too many attempts, try again later", 429);
        return bad("unauthorized", 401);
      }

      try {
        if (p === "/api/auth/verify" && req.method === "GET") return Response.json({ ok: true });

        if (p === "/api/vms" && req.method === "GET") {
          return Response.json({ ok: true, vms: await listVMs() });
        }

        if (p === "/api/isos" && req.method === "GET") {
          if (REMOTE) {
            // ISOs live on the hypervisor: listing via SSH (virsh does not list files).
            const out: Array<{ path: string; size: number }> = [];
            for (const d of REMOTE_ISO_DIRS) {
              const r = await sshRun(["ls", "-l", "--block-size=1", d]);
              if (r.code === 0 && r.out) out.push(...parseLsL(r.out, d));
            }
            return Response.json({ ok: true, isos: out });
          }
          const out: Array<{ path: string; size: number }> = [];
          for (const d of LOCAL_ISO_DIRS) {
            const r = await run(["ls", "-l", "--block-size=1", d]);
            if (r.code === 0 && r.out) out.push(...parseLsL(r.out, d));
          }
          return Response.json({ ok: true, isos: out });
        }

        if (p === "/api/host/stats" && req.method === "GET") {
          const [info, mem, c1, pool] = await Promise.all([
            run(virshCmd(["nodeinfo"])),
            run(virshCmd(["nodememstats"])),
            run(virshCmd(["nodecpustats"])),
            run(virshCmd(["pool-info", LIBVIRT_POOL])),
          ]);
          if (info.code !== 0) return bad(info.err || "nodeinfo failed", 500);
          const t1 = Date.now();
          const [net1, up] = await Promise.all([readNet(), readUptime()]);
          await new Promise((r) => setTimeout(r, 600));
          const [c2, net2] = await Promise.all([run(virshCmd(["nodecpustats"])), readNet()]);
          const dt = Math.max(0.2, (Date.now() - t1) / 1000);
          const kv = (t: string) => {
            const m: Record<string, string> = {};
            for (const l of t.split("\n")) {
              const mm = l.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(\S+)/);
              if (mm) m[mm[1]] = mm[2];
            }
            return m;
          };
          const a = kv(c1.out), b = kv(c2.out);
          const tot = (o: Record<string, string>) => ["user", "system", "idle", "iowait"].reduce((s, k) => s + (Number(o[k]) || 0), 0);
          const dtot = tot(b) - tot(a), didle = (Number(b.idle) || 0) - (Number(a.idle) || 0);
          const cpuPct = dtot > 0 ? Math.max(0, Math.min(100, (1 - didle / dtot) * 100)) : 0;
          const m2: Record<string, { rx: number; tx: number }> = {};
          for (const n of net2) m2[n.name] = { rx: n.rx, tx: n.tx };
          const ifaces = net1.filter((n) => m2[n.name]).map((n) => ({
            name: n.name,
            rxRate: Math.max(0, (m2[n.name].rx - n.rx) / dt),
            txRate: Math.max(0, (m2[n.name].tx - n.tx) / dt),
          }));
          const virt = /^(lo|vnet\d*|virbr\d*|docker\d*|br-[0-9a-f]+|veth[0-9a-f]+|tap\d*)$/;
          const primary = ifaces.find((i) => !virt.test(i.name) && i.rxRate + i.txRate > 0)
            ?? ifaces.find((i) => !virt.test(i.name)) ?? ifaces[0] ?? null;
          const rxRate = ifaces.reduce((s, i) => s + i.rxRate, 0);
          const txRate = ifaces.reduce((s, i) => s + i.txRate, 0);
          return Response.json({
            ok: true, info: parseDominfo(info.out), mem: parseDommemstat(mem.out),
            cpuPct: Math.round(cpuPct * 10) / 10,
            pool: pool.code === 0 ? parsePoolInfo(pool.out) : null,
            net: { primary: primary?.name ?? null, rxRate, txRate, ifaces },
            uptime: up,
          });
        }

        if (p === "/api/isos/upload" && req.method === "POST") {
          // Raw upload (octet-stream + X-Filename header): streamed without buffering,
          // large ISOs never go through RAM. Behind a reverse proxy, limit
          // is the proxy's body limit; direct (SSH tunnel) there is no limit.
          const rawName = req.headers.get("x-filename") ?? "";
          let fname: string;
          try { fname = sanitizeIsoName(rawName); } catch (e: any) { return bad(e.message, 400); }
          if (!req.body) return bad("empty body", 400);
          const targetDir = REMOTE ? REMOTE_ISO_DIRS[0] : ISO_DIR;
          if (!targetDir) return bad("no ISO directory configured", 500);
          const finalP = targetDir + "/" + fname;
          const partP = finalP + ".part";
          const ex = REMOTE ? await sshRun(["test", "-e", finalP]) : { code: existsSync(finalP) ? 0 : 1, out: "", err: "" };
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
            if (REMOTE) {
              if (!REMOTE_SSH) return bad("REMOTE_SSH required", 500);
              const proc = Bun.spawn([...sshBase(), REMOTE_SSH, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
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
          return Response.json({ ok: true, path: finalP, size: received });
        }

        if (p === "/api/vms" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          const { name, iso, diskSize = "40G", memory = "4G", cpu = 2 } = b;
          if (!name || !NAME_RE.test(name)) return bad("invalid name (a-z, 0-9, _ - .)");
          if (!iso || String(iso).includes(";") || String(iso).includes("|") || String(iso).includes("$")) return bad("invalid ISO path");
          const memMiB = parseMemToMiB(String(memory));
          const disk = parseDiskToG(String(diskSize));
          const vcpus = Number(cpu);
          if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 64) return bad("invalid cpu (1-64)");

          const exists = await run(virshCmd(["dominfo", name]));
          if (exists.code === 0) return bad(`VM '${name}' already exists`, 409);

          if (REMOTE) {
            // Remote mode: the volume is created via libvirt on the hypervisor's pool,
            // then virt-install drives the creation remotely (--connect). The ISO must
            // already exist on the hypervisor (remote path).
            if (!REMOTE_SSH) return bad("REMOTE_SSH not configured (required in remote mode)", 500);
            const volName = `${name}.qcow2`;
            const mkvol = await run(virshCmd(["vol-create-as", LIBVIRT_POOL, volName, disk, "--format", "qcow2"]));
            if (mkvol.code !== 0) return bad(`vol-create-as (${LIBVIRT_POOL}): ${mkvol.err}`, 500);
            const inst = await run([
              "virt-install",
              "--connect", EFFECTIVE_URI,
              "--name", name,
              "--memory", String(memMiB),
              "--vcpus", String(vcpus),
              "--disk", `vol=${LIBVIRT_POOL}/${volName}`,
              "--cdrom", String(iso),
              "--os-variant", "detect=on,require=off",
              "--graphics", `vnc,listen=${VNC_LISTEN}`,
              "--video", "qxl",
              "--network", "network=default",
              "--boot", "uefi",
              "--noautoconsole",
            ]);
            if (inst.code !== 0) {
              await run(virshCmd(["vol-delete", volName, "--pool", LIBVIRT_POOL]));
              return bad(`virt-install: ${inst.err}`, 500);
            }
            return Response.json({ ok: true, message: `VM '${name}' created on ${remoteHost()} (${vcpus} CPU, ${memMiB} MiB, ${disk} pool ${LIBVIRT_POOL})` });
          }

          const diskPath = `${IMAGE_DIR}/${name}.qcow2`;
          const mkimg = await run(["qemu-img", "create", "-f", "qcow2", diskPath, disk]);
          if (mkimg.code !== 0) return bad(`qemu-img: ${mkimg.err}`, 500);

          const inst = await run([
            "virt-install",
            "--name", name,
            "--memory", String(memMiB),
            "--vcpus", String(vcpus),
            "--disk", `path=${diskPath},format=qcow2`,
            "--cdrom", String(iso),
            "--os-variant", "detect=on,require=off",
            "--graphics", `vnc,listen=${VNC_LISTEN}`,
            "--video", "qxl",
            "--network", "network=default",
            "--boot", "uefi",
            "--noautoconsole",
          ]);
          if (inst.code !== 0) {
            await run(["rm", "-f", diskPath]);
            return bad(`virt-install: ${inst.err}`, 500);
          }
          return Response.json({ ok: true, message: `VM '${name}' created (${vcpus} CPU, ${memMiB} MiB, ${disk})` });
        }

        const m = p.match(/^\/api\/vms\/([^/]+)(\/.*)?$/);
        if (m) {
          const name = decodeURIComponent(m[1]);
          const rest = m[2] ?? "";
          if (!NAME_RE.test(name)) return bad("invalid VM name");

          if (rest === "/action" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const action = String(b.action ?? "");
            if (!ACTIONS.has(action)) return bad("unknown action (start, shutdown, reboot, destroy, suspend, resume, autostart, noautostart)");
            const map: Record<string, string[]> = {
              start: virshCmd(["start", name]),
              shutdown: virshCmd(["shutdown", name]),
              reboot: virshCmd(["reboot", name]),
              destroy: virshCmd(["destroy", name]),
              suspend: virshCmd(["suspend", name]),
              resume: virshCmd(["resume", name]),
              autostart: virshCmd(["autostart", name]),
              noautostart: virshCmd(["autostart", "--disable", name]),
            };
            const r = await run(map[action]);
            if (r.code !== 0) return bad(r.err || `${action} failed`, 500);
            return Response.json({ ok: true, message: `${action} -> ${name}` });
          }

          if (rest === "/config" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const errs: string[] = [];
            const applied: string[] = [];
            if (b.cpu !== undefined) {
              const n = Number(b.cpu);
              if (!Number.isInteger(n) || n < 1 || n > 64) return bad("invalid cpu (1-64)");
              const r = await run(virshCmd(["setvcpus", name, "--config", "--count", String(n)]));
              if (r.code !== 0) errs.push(`cpu: ${r.err}`);
              else applied.push(`${n} CPU`);
            }
            if (b.memory !== undefined) {
              const mib = parseMemToMiB(String(b.memory));
              const kib = mib * 1024;
              const r1 = await run(virshCmd(["setmaxmem", name, "--config", String(kib)]));
              const r2 = r1.code === 0 ? await run(virshCmd(["setmem", name, "--config", String(kib)])) : r1;
              if (r2.code !== 0) errs.push(`mem: ${r2.err}`);
              else applied.push(`${mib} MiB`);
            }
            if (!applied.length && errs.length) return bad(errs.join("; "), 500);
            return Response.json({ ok: errs.length === 0, message: applied.join(", ") || "nothing to change", warnings: errs });
          }

          if (rest === "/stats" && req.method === "GET") {
            const [ds, mm] = await Promise.all([
              run(virshCmd(["domstats", name, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"])),
              run(virshCmd(["dommemstat", name])),
            ]);
            if (ds.code !== 0) return bad(ds.err || "domstats failed", 500);
            return Response.json({ ok: true, t: Date.now(), stats: parseDomstats(ds.out), mem: parseDommemstat(mm.out) });
          }

          if (rest === "/console" && req.method === "POST") {
            if (!NOVNC_DIR) return bad("console disabled (NOVNC_DIR empty)", 404);
            const xml = await run(virshCmd(["dumpxml", name]));
            if (xml.code !== 0) return bad(xml.err || "dumpxml failed", 500);
            const g = parseGraphics(xml.out);
            if (!g) return bad("no graphical console on this VM", 400);
            if (g.type !== "vnc" && g.type !== "spice") return bad(`console ${g.type} not supported`, 400);
            if (!g.port) return bad("start the VM first (port not allocated)", 400);
            let host = g.listen;
            if (!host || host === "0.0.0.0" || host === "::" || host === "[::]") {
              host = REMOTE ? (remoteHost() ?? "") : "127.0.0.1";
            }
            if (!host) return bad("console host undetermined", 500);
            const token = randomBytes(16).toString("hex");
            consoleTokens.set(token, { host, port: g.port, expires: Date.now() + CONSOLE_TOKEN_TTL_MS });
            const base = (CONSOLE_URL_BASE || `http://${HOST}:${PORT}`).replace(/\/$/, "");
            const u = new URL(base);
            const port = u.port || (u.protocol === "https:" ? "443" : "80");
            const enc = u.protocol === "https:" ? "true" : "false";
            // noVNC does NOT pass the page's query to the WS handshake: the token
            // travels INSIDE the `path` param (standard URL resolution → /websockify?token=…).
            // The custom SPICE console.html reads its own separate ?token=.
            const page = g.type === "vnc" ? "/console/vnc.html" : "/spice/console.html";
            const pathQ = g.type === "vnc" ? `websockify?token=${token}` : "websockify";
            const tokQ = g.type === "vnc" ? "" : `&token=${token}`;
            const urlOut = `${base}${page}?host=${encodeURIComponent(u.hostname)}&port=${port}&path=${pathQ}${tokQ}&encrypt=${enc}&autoconnect=true&reconnect=true`;
            return Response.json({ ok: true, url: urlOut, client: g.type, expiresIn: Math.round(CONSOLE_TOKEN_TTL_MS / 1000) });
          }

          if (rest === "/stats-ticket" && req.method === "POST") {
            const ticket = randomBytes(16).toString("hex");
            statTickets.set(ticket, { name, expires: Date.now() + 60_000 });
            return Response.json({ ok: true, ticket, path: "/ws/stats?name=" + encodeURIComponent(name) + "&ticket=" + ticket });
          }

          if (rest === "/snapshots" && req.method === "GET") {
            const r = await run(virshCmd(["snapshot-list", name]));
            if (r.code !== 0) return bad(r.err || "snapshot-list failed", 500);
            return Response.json({ ok: true, snapshots: parseSnapshotList(r.out) });
          }

          if (rest === "/snapshots" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const snap = String(b.name ?? "");
            if (!snap || !NAME_RE.test(snap)) return bad("invalid snapshot name (a-z, 0-9, _ - .)", 400);
            const desc = String(b.description ?? "");
            const args = virshCmd(["snapshot-create-as", name, snap]);
            if (desc) args.push("--description", desc);
            if (b.diskOnly !== false) args.push("--disk-only");
            const r = await run(args);
            if (r.code !== 0) return bad(r.err || "snapshot creation failed", 500);
            return Response.json({ ok: true, message: `snapshot '${snap}' created` });
          }

          if (rest.startsWith("/snapshots/")) {
            const parts = rest.slice("/snapshots/".length).split("/");
            const snap = decodeURIComponent(parts[0] ?? "");
            if (!snap || !NAME_RE.test(snap)) return bad("invalid snapshot name", 400);
            if (parts[1] === "revert" && req.method === "POST") {
              const r = await run(virshCmd(["snapshot-revert", name, snap]));
              if (r.code !== 0) return bad(r.err || "restore failed", 500);
              return Response.json({ ok: true, message: `VM restored to '${snap}'` });
            }
            if (!parts[1] && req.method === "DELETE") {
              const r = await run(virshCmd(["snapshot-delete", name, snap]));
              if (r.code !== 0) return bad(r.err || "deletion failed", 500);
              return Response.json({ ok: true, message: `snapshot '${snap}' deleted` });
            }
          }

          if (rest === "" && req.method === "DELETE") {
            const delStorage = url.searchParams.get("deleteStorage") !== "false";
            await run(virshCmd(["destroy", name]));
            const args = virshCmd(["undefine", name]);
            if (delStorage) args.push("--remove-all-storage", "--delete-snapshots");
            const r = await run(args);
            if (r.code !== 0) return bad(r.err || "undefine failed", 500);
            return Response.json({ ok: true, message: `VM '${name}' deleted` });
          }
        }

        return bad("unknown route", 404);
      } catch (e: any) {
        return bad(e?.message ?? String(e), 500);
      }
    }

    return bad("not found", 404);
  },

  websocket: {
    async open(ws) {
      const d = ws.data as any;
      if (d.statName) { startStatLoop(ws as any); return; }
      const t = d.target;
      if (!t) { try { ws.close(1008, "no target"); } catch {} return; }
      try {
        const sock = await Bun.connect({
          hostname: t.host, port: t.port,
          socket: {
            data(_s, buf) { try { ws.sendBinary(buf); } catch {} },
            close() { try { ws.close(); } catch {} },
            error() { try { ws.close(); } catch {} },
          },
        });
        ws.data.sock = sock;
      } catch {
        try { ws.close(1011, "tcp failed"); } catch {}
      }
    },
    message(ws, msg) {
      const sock = ws.data.sock;
      if (!sock) return;
      try {
        if (typeof msg === "string") sock.write(msg);
        else sock.write(msg instanceof Uint8Array ? msg : new Uint8Array(msg as ArrayBuffer));
      } catch {}
    },
    close(ws) { try { (ws.data as any).stopStat?.(); } catch {} try { (ws.data as any).sock?.end(); } catch {} },
  },
});

// Stats push loop (2 s) for a /ws/stats client. Stops on close.
async function startStatLoop(ws: any) {
  const name: string = ws.data.statName;
  let alive = true;
  ws.data.stopStat = () => { alive = false; };
  while (alive) {
    try {
      const [ds, mm] = await Promise.all([
        run(virshCmd(["domstats", name, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"])),
        run(virshCmd(["dommemstat", name])),
      ]);
      if (!alive) break;
      try {
        if (ds.code === 0) ws.send(JSON.stringify({ ok: true, t: Date.now(), stats: parseDomstats(ds.out), mem: parseDommemstat(mm.out) }));
        else ws.send(JSON.stringify({ ok: false, error: ds.err || "domstats failed" }));
      } catch { break; }
    } catch { break; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  try { ws.close(); } catch {}
}

console.log(`vm-manager on http://${HOST}:${server.port} (${REMOTE ? "remote: " + remoteHost() : "local daemon"})`);
if (REMOTE && LIBVIRT_KNOWN_HOSTS_VERIFY === "ignore") {
  console.error("[warn] LIBVIRT_KNOWN_HOSTS_VERIFY=ignore: the hypervisor host key is NOT verified (MITM possible). Prefer known_hosts + verify=normal.");
}
