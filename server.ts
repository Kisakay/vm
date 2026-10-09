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

import { timingSafeEqual, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const PORT = Number(process.env.PORT ?? 13501);
const HOST = process.env.HOST ?? "127.0.0.1";
const IMAGE_DIR = process.env.IMAGE_DIR ?? "/var/lib/libvirt/images";
const ISO_DIR = process.env.ISO_DIR ?? "/var/lib/libvirt/isos";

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
  const v = await run(["virsh", "list", "--all", "--name"]);
  if (v.code === 127) throw new Error("virsh not found; enable virtualisation.libvirtd on the NixOS side");
  if (v.code !== 0) throw new Error(v.err || "virsh list failed");
  const names = v.out.split("\n").map((s) => s.trim()).filter(Boolean);
  return Promise.all(
    names.map(async (name) => {
      const [info, blk] = await Promise.all([
        run(["virsh", "dominfo", name]),
        run(["virsh", "domblklist", name, "--details"]),
      ]);
      const d = parseDominfo(info.out);
      return {
        name,
        state: d["State"] ?? "unknown",
        autostart: (d["Autostart"] ?? "").toLowerCase().includes("en"),
        cpu: Number(d["CPU(s)"] ?? 0) || 0,
        maxMemKiB: Number(d["Max memory"]?.split(" ")[0] ?? 0) || 0,
        usedMemKiB: Number(d["Used memory"]?.split(" ")[0] ?? 0) || 0,
        disks: blk.out,
        id: d["Id"] ?? "-",
      };
    }),
  );
}

// ---------- server ----------
const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === "/" || p === "/index.html") return new Response(Bun.file(import.meta.dir + "/public/index.html"));
    if (p === "/health") return Response.json({ ok: true });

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
          const dirs = [ISO_DIR, IMAGE_DIR, "/srv/isos"];
          const out: string[] = [];
          for (const d of dirs) {
            const r = await run(["sh", "-c", `ls -1 "${d}" 2>/dev/null | grep -i '\\.iso$' | sed 's|^|${d}/|'`]);
            if (r.out) out.push(...r.out.split("\n").filter(Boolean));
          }
          return Response.json({ ok: true, isos: [...new Set(out)] });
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

          const exists = await run(["virsh", "dominfo", name]);
          if (exists.code === 0) return bad(`VM '${name}' already exists`, 409);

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
            "--graphics", "spice",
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
              start: ["virsh", "start", name],
              shutdown: ["virsh", "shutdown", name],
              reboot: ["virsh", "reboot", name],
              destroy: ["virsh", "destroy", name],
              suspend: ["virsh", "suspend", name],
              resume: ["virsh", "resume", name],
              autostart: ["virsh", "autostart", name],
              noautostart: ["virsh", "autostart", "--disable", name],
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
              const r = await run(["virsh", "setvcpus", name, "--config", "--count", String(n)]);
              if (r.code !== 0) errs.push(`cpu: ${r.err}`);
              else applied.push(`${n} CPU`);
            }
            if (b.memory !== undefined) {
              const mib = parseMemToMiB(String(b.memory));
              const kib = mib * 1024;
              const r1 = await run(["virsh", "setmaxmem", name, "--config", String(kib)]);
              const r2 = r1.code === 0 ? await run(["virsh", "setmem", name, "--config", String(kib)]) : r1;
              if (r2.code !== 0) errs.push(`mem: ${r2.err}`);
              else applied.push(`${mib} MiB`);
            }
            if (!applied.length && errs.length) return bad(errs.join("; "), 500);
            return Response.json({ ok: errs.length === 0, message: applied.join(", ") || "nothing to change", warnings: errs });
          }

          if (rest === "" && req.method === "DELETE") {
            const delStorage = url.searchParams.get("deleteStorage") !== "false";
            await run(["virsh", "destroy", name]);
            const args = ["virsh", "undefine", name];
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
});

console.log(`vm-manager on http://${HOST}:${server.port}`);
