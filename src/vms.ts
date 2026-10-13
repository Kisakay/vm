// vms.ts: VMs domain (inventory, creation, pending).
import { bad } from "./respond.js";
import type { HV } from "./types.js";
import { curHV } from "./hv.js";
import { udb, vmDisp } from "./store.js";
import { getVmMeta, ownedVms, vmOwner, assignVm, vmQuota, getUserById, setVmQuota, setVmName, listPending } from "../users.js";
import { detectOS, parseGraphics, parseDomblklist } from "../lib.js";
import { pool, run, virshCmd } from "./exec.js";
import { sendAssigned } from "./mailer.js";
import { audit, notify } from "./audit.js";
import type { Role } from "./types.js";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { APP_URL, NAME_RE } from "./config.js";
import { resolvePool } from "./storage.js";
import { checkVmDescription, parseExpiryDate, stripGraphicsPasswd } from "../lib.js";
import { createPending, getUserByEmail, pendingDisplayExists, resolveVmId } from "../users.js";
import { pendingMail, sendMail, smtpConfigFromEnv } from "../smtp.js";

export async function ensureNoVncPasswd(name: string, xml: string, req?: Request): Promise<{ xml: string; g: NonNullable<ReturnType<typeof parseGraphics>> }> {
  const dname = vmDisp(name);
  const cur = parseGraphics(xml);
  if (!cur || !cur.passwd) return { xml, g: cur as NonNullable<ReturnType<typeof parseGraphics>> };
  const stripped = stripGraphicsPasswd(xml);
  const tmp = tmpdir() + "/vm-nopasswd-" + randomBytes(6).toString("hex") + ".xml";
  try {
    writeFileSync(tmp, stripped.xml);
    const def = await run(virshCmd(["define", tmp]));
    if (def.code !== 0) throw new Error(def.err || "define failed");
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
  const st = await run(virshCmd(["domstate", name]));
  const running = st.code === 0 && /^running/i.test(st.out.trim());
  if (running && cur.type === "vnc") {
    const hmp = await run(virshCmd(["qemu-monitor-command", name, "--hmp", 'change vnc password ""']));
    if (hmp.code !== 0) throw new Error("password removed from the XML, but restart the VM (live clear impossible: " + (hmp.err || "monitor unavailable") + ")");
  }
  audit("vnc-nopasswd", dname, `passwd removed (XML${running ? " + live" : ""})`, req);
  notify("vm.vnc-nopasswd", { vm: dname, live: running });
  const fresh = await run(virshCmd(["dumpxml", name]));
  if (fresh.code !== 0) throw new Error(fresh.err || "dumpxml failed");
  const g = parseGraphics(fresh.out);
  if (!g) throw new Error("no graphical console left after cleanup");
  return { xml: fresh.out, g };
}

// P3: the admin creates VMs for users -> optional owner (email or id) + backup quota
// at creation. checkOwner validates (error -> Response), applyOwner assigns.
export function checkOwner(
  b: any,
  out: { user: { id: string; email: string } | null; quota: number | null }
): Response | null {
  const o = String(b?.owner ?? "").trim().toLowerCase();
  out.user = null;
  out.quota = null;
  if (!o) return null;
  if (!udb()) return bad("accounts disabled", 503);
  const u = o.includes("@") ? getUserByEmail(o) : getUserById(o);
  if (!u || !u.active) return bad("recipient account not found or disabled", 400);
  out.user = { id: u.id, email: u.email };
  if (b?.backupQuota !== undefined) {
    const q = Number(b.backupQuota);
    if (!Number.isInteger(q) || q < 0 || q > 100) return bad("invalid quota (0-100)", 400);
    out.quota = q;
  }
  return null;
}

export function applyOwner(
  vm: string,
  out: { user: { id: string; email: string } | null; quota: number | null },
  note: string,
  req?: Request
): void {
  if (!out.user) return;
  assignVm(vm, out.user.id);
  if (out.quota !== null) setVmQuota(vm, out.quota);
  audit("assign", vm, `${note} -> ${out.user.email}${out.quota !== null ? ` quota=${out.quota}` : ""}`, req);
  // The recipient is notified by mail (best-effort, never blocking).
  const email = out.user.email;
  void sendAssigned(email, [vmDisp(vm)]).then((mailed) => {
    audit("assign", vm, `assignment mail ${mailed ? "sent" : "not sent (SMTP down)"} → ${email}`, req);
  });
}

/** Creates a "pending setup" reservation (POST /api/vms {pending:true}):
 *  identity + hardware + owner, WITHOUT a libvirt domain. The software will be
 *  configured later (by the owner via /pending/:id/setup). */
export async function createPendingVm(b: any, req: Request, hv: HV, T: string): Promise<Response> {
  if (!udb()) return bad("accounts disabled", 503);
  const display = String(b?.name ?? "").trim();
  if (!display || !NAME_RE.test(display)) return bad("invalid name (a-z, 0-9, _ - .)");
  try {
    if (resolveVmId(display) !== null) return bad(`name '${display}' already in use`, 409);
  } catch {}
  try {
    if (pendingDisplayExists(display)) return bad(`name '${display}' already reserved (pending setup)`, 409);
  } catch {}
  const clash = await run(virshCmd(["dominfo", display]));
  if (clash.code === 0) {
    try {
      setVmName(display, display);
    } catch {}
    return bad(`name '${display}' already in use`, 409);
  }
  const memMiB = parseMemToMiB(String(b?.memory ?? "4G"));
  const diskStr = parseDiskToG(String(b?.diskSize ?? "40G"));
  // parseDiskToG normalizes to a string ("20G"/"512M"): the pending stores numeric.
  const diskGB = (() => {
    const m = /^([\d.]+)([GMK])$/.exec(diskStr);
    if (!m) return 40;
    const n = parseFloat(m[1]);
    const g = m[2] === "G" ? n : m[2] === "M" ? n / 1024 : n / 1048576;
    return Math.max(1, Math.round(g));
  })();
  const vcpus = Number(b?.cpu ?? 2);
  if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 64) return bad("invalid cpu (1-64)");
  const poolReq = String(b?.pool ?? "").trim();
  if (poolReq && !NAME_RE.test(poolReq)) return bad("invalid pool (a-z, 0-9, _ - .)", 400);
  const rp = await resolvePool(poolReq || undefined);
  if (!rp.ok) return bad(rp.error ?? "pool unavailable", 400);
  const own: { user: { id: string; email: string } | null; quota: number | null } = { user: null, quota: null };
  const ownErr = checkOwner(b, own);
  if (ownErr) return ownErr;
  if (!own.user) return bad("pending setup requires an assigned account (who will configure the VM)", 400);
  let description = "";
  let expiresAt: string | null = null;
  try {
    description = checkVmDescription(b.description ?? "");
    expiresAt = parseExpiryDate(b.expiresAt ?? "");
  } catch (e: any) {
    return bad(e?.message ?? "invalid meta", 400);
  }
  const id = randomUUID();
  try {
    createPending({
      id,
      display,
      description,
      expiresAt,
      owner: own.user.id,
      cpu: vcpus,
      mem: memMiB,
      disk: diskGB,
      pool: rp.pool as string,
      quota: own.quota,
    });
  } catch {
    return bad(`name '${display}' already reserved (pending setup)`, 409);
  }
  audit("pending", T + display, `reserved for ${own.user.email} (${vcpus}c/${memMiB}M/${diskGB}G)`, req);
  notify("vm.pending", { hv: hv.name, vm: display, owner: own.user.email });
  // Closed loop on the user side: best-effort mail with a direct link to the setup.
  let mailed = false;
  const cfg = smtpConfigFromEnv();
  if (cfg) {
    try {
      const m = pendingMail(APP_URL, own.user.email, display, `${vcpus}c/${memMiB}M/${diskGB}G`, id);
      await sendMail(cfg, own.user.email, m.subject, m.text, m.html);
      mailed = true;
    } catch (e: any) {
      audit("pending", T + display, "mail de setup impossible: " + (e?.message ?? e), req);
    }
  }
  return Response.json({ ok: true, pending: true, id, mailed, setupUrl: `${APP_URL}/#/setup/${id}`, message: `VM '${display}' awaiting setup (${own.user.email} will configure the software${mailed ? "" : "; mail not sent, send them the link"})` });
}

export async function vmState(name: string, _hv: HV = curHV()): Promise<string> {
  const r = await run(virshCmd(["dominfo", name]));
  if (r.code !== 0) throw new Error(r.err || "unknown VM");
  return (parseDominfo(r.out)["State"] ?? "").toLowerCase();
}

export function parseDominfo(text: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i === -1) continue;
    m[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return m;
}

export function parseMemToMiB(s: string): number {
  s = s.trim().toUpperCase().replace(/\s+/g, "");
  const m = s.match(/^([\d.]+)(KIB|MIB|GIB|K|M|G|KB|MB|GB)?$/);
  if (!m) throw new Error(`invalid memory size: ${s} (e.g. 4G, 4096M)`);
  const n = parseFloat(m[1]);
  const u = m[2] ?? "M";
  if (u.startsWith("K")) return Math.round(n / 1024);
  if (u.startsWith("M")) return Math.round(n);
  return Math.round(n * 1024);
}

export function parseDiskToG(s: string): string {
  s = s.trim().toUpperCase().replace(/\s+/g, "");
  if (!/^[\d.]+[GMK]?$/.test(s)) throw new Error(`invalid disk size: ${s} (e.g. 140G)`);
  return s.endsWith("G") || s.endsWith("M") || s.endsWith("K") ? s : s + "G";
}

export async function listVMs() {
  const v = await run(virshCmd(["list", "--all", "--name"]));
  if (v.code === 127) throw new Error("virsh binary not found (even in remote mode, the virsh client is required locally)");
  if (v.code !== 0) throw new Error(v.err || "virsh list failed");
  const names = v.out.split("\n").map((s) => s.trim()).filter(Boolean);
  return pool(names, 4, async (libName) => {
    const [info, blk, xml] = await Promise.all([
      run(virshCmd(["dominfo", libName])),
      run(virshCmd(["domblklist", libName, "--details"])),
      run(virshCmd(["dumpxml", libName])),
    ]);
    const d = parseDominfo(info.out);
    // name = display (base, fallback = uuid), uuid = stable libvirt name.
    const name = vmDisp(libName);
    return {
      name,
      uuid: libName,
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
  });
}

/** VMs + pendings inventory (same filtering as GET /api/vms): HTTP and live channel. */
export async function vmsPayload(role: Role, userId?: string): Promise<{ vms: unknown[]; pending?: unknown[] }> {
  const all = await listVMs();
  const withMeta = (v: (typeof all)[number]) => {
    if (!udb()) return v;
    try {
      const m = getVmMeta(v.uuid);
      return { ...v, description: m.description, expiresAt: m.expiresAt };
    } catch {
      return v;
    }
  };
  const pendAll = udb() ? listPending() : [];
  if (role === "user") {
    if (!userId || !udb()) throw new Error("user session required");
    const mine = new Set(ownedVms(userId).map((id) => vmDisp(id)));
    return {
      vms: all.filter((v) => mine.has(v.name)).map(withMeta),
      pending: pendAll.filter((pd) => pd.owner === userId),
    };
  }
  // P4: the admin sees owner + quota per VM (best-effort).
  if (udb()) {
    const cache = new Map<string, string>();
    return {
      vms: all.map((v) => {
        const oid = vmOwner(v.uuid);
        let owner: string | null = null;
        if (oid) {
          if (!cache.has(oid)) cache.set(oid, getUserById(oid)?.email ?? "");
          owner = cache.get(oid) || null;
        }
        return { ...withMeta(v), owner, quota: vmQuota(v.uuid) };
      }),
      pending: pendAll,
    };
  }
  return { vms: all };
}
