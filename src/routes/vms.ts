// vms.ts - Routes /api/vms (+ pending, define).
import type { HV, RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { applyOwner, checkOwner, createPendingVm, ensureNoVncPasswd, parseDiskToG, parseMemToMiB, vmsPayload } from "../vms.js";
import { randomBytes, randomUUID } from "node:crypto";
import { consoleTokens, liveTickets, serialTickets, statTickets } from "../ws.js";
import { ACTIONS, BACKUP_DIR, CONSOLE_TOKEN_TTL_MS, CONSOLE_URL_BASE, HOST, IMAGE_DIR, ISO_DIR, MIGRATE_DEST, NAME_RE, NOVNC_DIR, PORT, VNC_LISTEN } from "../config.js";
import { CLOUD_IMAGES, ScheduleEntry, buildCloudMetaData, buildCloudUserData, checkVmDescription, extractXmlName, parseDommemstat, parseDomstats, parseExpiryDate, parseGraphics, parseNetList, parsePoolInfo, parsePoolList, parseSnapshotList, stripGraphicsPasswd } from "../../lib.js";
import { udb, vmDisp, vmIdOf } from "../store.js";
import { deletePending, deleteVmName, getPending, getPendingByDisplay, getUserById, listPending, resolveVmId, setVmMeta, setVmName, setVmPool, setVmQuota, unassignVm, vmOwner, vmPool, vmQuota } from "../../users.js";
import { effectiveUri, pool, remoteHost, remoteWritableIsoDir, run, sshRun, virshCmd } from "../exec.js";
import { listBackups, refreshPool, resolvePool, runBackup, runRestore, volHasBacking } from "../storage.js";
import { CloudCreateOpts, buildAndUploadSeed, checkCloud } from "../cloud.js";
import { curHV } from "../hv.js";
import { audit, notify } from "../audit.js";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { metricsDb } from "../metrics.js";
import { readSchedules, writeSchedules } from "../scheduler.js";
import { jobs, newJob } from "../jobs.js";

export async function handleVmRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, url, p, role, me, isUserSession, hv, T } = ctx;

        if (p === "/api/vms" && req.method === "GET") {
          return Response.json({ ok: true, ...(await vmsPayload(role, me?.userId)) });
        }

        // Global live channel (inventory + host stats): ephemeral ticket then
        // wss://…/ws/live?ticket=Y. Replaces list polling (15 s) and
        // host polling (5 s); automatic HTTP fallback on the client if the WS drops.
        if (p === "/api/live-ticket" && req.method === "POST") {
          const ticket = randomBytes(24).toString("hex");
          liveTickets.set(ticket, { role, userId: me?.userId, hv: hv.name, expires: Date.now() + 60_000 });
          return Response.json({ ok: true, ticket, path: "/ws/live?ticket=" + ticket });
        }

        if (p === "/api/vms" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          if (b.pending === true) return createPendingVm(b, req, hv, T);
          return doCreateVm(b, req, hv, T);
        }

        // Creation body (shared: direct creation + finalization of a pending).
        // ignorePendingId = finalization: the reservation in progress does not block.
        async function doCreateVm(b: any, req: Request, hv: HV, T: string, ignorePendingId?: string | null): Promise<Response> {
          const { name, iso, diskSize = "40G", memory = "4G", cpu = 2, method } = b;
          const isCloud = (method ?? "iso") === "cloud";
          if (method !== undefined && method !== "iso" && method !== "cloud") {
            return bad("invalid method (iso|cloud)", 400);
          }
          // `name` = display (unique, charset unchanged); the libvirt name is a uuidv4.
          const display = String(name ?? "").trim();
          if (!display || !NAME_RE.test(display)) return bad("invalid name (a-z, 0-9, _ - .)");
          let description = "";
          let expiresAt: string | null = null;
          try {
            description = checkVmDescription(b.description ?? "");
            expiresAt = parseExpiryDate(b.expiresAt ?? "");
          } catch (e: any) {
            return bad(e?.message ?? "invalid meta", 400);
          }
          if (!isCloud) {
            if (!iso || String(iso).includes(";") || String(iso).includes("|") || String(iso).includes("$")) return bad("invalid ISO path");
          }
          const memMiB = parseMemToMiB(String(memory));
          const disk = parseDiskToG(String(diskSize));
          const vcpus = Number(cpu);
          if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 64) return bad("invalid cpu (1-64)");
          try {
            if (udb() && resolveVmId(display) !== null) return bad(`name '${display}' already in use`, 409);
          } catch {}
          try {
            if (udb()) {
              const clash = getPendingByDisplay(display);
              if (clash && clash.id !== ignorePendingId) return bad(`name '${display}' already reserved (pending setup)`, 409);
            }
          } catch {}
          // Safety net: unmapped libvirt domain with the same name (created outside the panel).
          const clash = await run(virshCmd(["dominfo", display]));
          if (clash.code === 0) {
            try { if (udb()) setVmName(display, display); } catch {}
            return bad(`name '${display}' already in use`, 409);
          }
          const vmId = randomUUID();

          // Storage pool: must exist AND be active on the hypervisor
          // (otherwise libvirt refuses with "failed to get pool", e.g. no
          // 'default' pool on the host). If the user imposed nothing and
          // the default does not exist, take the first active pool and
          // report it, rather than failing stupidly. Otherwise 400 + list.
          const poolReq = String(b.pool ?? "").trim();
          if (poolReq && !NAME_RE.test(poolReq)) return bad("invalid pool (a-z, 0-9, _ - .)", 400);
          const rp = await resolvePool(poolReq || undefined);
          if (!rp.ok) return bad(rp.error ?? "pool unavailable", 400);
          const poolName = rp.pool as string;

          // P3: immediate assignment to the recipient account (the admin creates for users).
          const own: { user: { id: string; email: string } | null; quota: number | null } = { user: null, quota: null };
          const ownErr = checkOwner(b, own);
          if (ownErr) return ownErr;

          // Cloud-init: strict validation before any write (never injected YAML).
          const cloudOut: { opts: CloudCreateOpts | null } = { opts: null };
          if (isCloud) {
            const cloudErr = checkCloud(b, display, cloudOut);
            if (cloudErr) return cloudErr;
          }
          // Console password: hashed server-side (explicit bcrypt,
          // Bun hashes to argon2 by default, not verifiable by pam_unix),
          // never in clear text in the seed or logs. SSH stays keys-only.
          let cloudHash: string | null = null;
          if (isCloud) {
            const pw = (cloudOut.opts as CloudCreateOpts).password;
            if (pw) {
              try {
                cloudHash = await Bun.password.hash(pw, { algorithm: "bcrypt", cost: 10 });
              } catch {
                return bad("password hashing failed", 500);
              }
            }
          }

          if (curHV().remote) {
            // Remote mode: the volume is created via libvirt on the hypervisor's pool,
            // then virt-install drives the creation remotely (--connect). The ISO must
            // already exist on the hypervisor (remote path).
            if (!curHV().ssh) return bad("curHV().ssh not configured (required in remote mode)", 500);
            // Volume and libvirt domain in uuid; display registered (409 if taken in the meantime).
            const volName = `${vmId}.qcow2`;
            if (isCloud) {
              const img = CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro];
              // The file may have arrived outside libvirt's control: rescan before
              // concluding it is absent (auto-repairs downloads
              // prior to the auto refresh).
              await refreshPool(poolName, curHV());
              const bv = await run(virshCmd(["vol-info", "--pool", poolName, img.vol]));
              if (bv.code !== 0) {
                return bad(`base image '${img.label}' missing from pool '${poolName}': POST /api/cloud-images/fetch {"distro":"${img.id}"} first`, 400);
              }
              const mkvol = await run(virshCmd(["vol-create-as", poolName, volName, disk, "--format", "qcow2", "--backing-vol", img.vol, "--backing-vol-format", "qcow2"]));
              if (mkvol.code !== 0) return bad(`vol-create-as (${poolName}): ${mkvol.err}`, 500);
            } else {
              const mkvol = await run(virshCmd(["vol-create-as", poolName, volName, disk, "--format", "qcow2"]));
              if (mkvol.code !== 0) return bad(`vol-create-as (${poolName}): ${mkvol.err}`, 500);
            }
            try {
              if (udb()) setVmName(vmId, display);
            } catch {
              await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
              return bad(`name '${display}' already in use`, 409);
            }
            // Cloud-init: NoCloud seed generated locally (mkisofs, deterministic),
            // uploaded to the hv and attached as a persistent cdrom (see buildAndUploadSeed).
            let seedPath = "";
            if (isCloud) {
              const co = cloudOut.opts as CloudCreateOpts;
              let userData = "";
              let metaData = "";
              try {
                userData = buildCloudUserData({ hostname: co.hostname, username: co.username, sshKeys: co.sshKeys, sudo: co.sudo, passwordHash: cloudHash });
                metaData = buildCloudMetaData(vmId, co.hostname);
              } catch (e: any) {
                await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
                try { if (udb()) deleteVmName(vmId); } catch {}
                return bad("invalid user-data: " + (e?.message ?? e), 400);
              }
              const seed = await buildAndUploadSeed(curHV(), vmId, userData, metaData);
              if (!seed.ok || !seed.seedPath) {
                await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
                try { if (udb()) deleteVmName(vmId); } catch {}
                return bad("cloud-init seed: " + (seed.error ?? "failed"), 500);
              }
              seedPath = seed.seedPath;
            }
            const instArgs = [
              "virt-install",
              "--connect", effectiveUri(),
              "--name", vmId,
              "--memory", String(memMiB),
              "--vcpus", String(vcpus),
              "--disk", `vol=${poolName}/${volName}`,
              ...(isCloud
                ? ["--import", "--disk", `path=${seedPath},device=cdrom`]
                : ["--cdrom", String(iso)]),
              "--os-variant", "detect=on,require=off",
              "--graphics", `vnc,listen=${VNC_LISTEN}`,
              "--video", "qxl",
              "--serial", "pty",
              "--console", "pty,target.type=serial",
              "--network", "network=default",
              "--boot", "uefi",
              "--noautoconsole",
            ];
            const inst = await run(instArgs);
            if (inst.code !== 0) {
              await run(virshCmd(["vol-delete", volName, "--pool", poolName]));
              if (seedPath) await sshRun(["rm", "-f", seedPath], curHV());
              try { if (udb()) deleteVmName(vmId); } catch {}
              return bad(`virt-install: ${inst.err}`, 500);
            }
            const img2 = isCloud ? CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro] : null;
            audit("create", T + display, `${vcpus}c/${memMiB}M/${disk} pool=${poolName} @${remoteHost()}${img2 ? " cloud:" + img2.id : ""}`, req);
            notify("vm.created", { hv: hv.name, vm: display, cpu: vcpus, memory: memMiB, disk });
            try {
              if (udb()) setVmPool(vmId, poolName);
            } catch {}
            try {
              if (udb()) setVmMeta(vmId, { description, expiresAt });
            } catch {}
            applyOwner(vmId, own, "created", req);
            return Response.json({ ok: true, id: vmId, method: isCloud ? "cloud" : "iso", message: `VM '${display}' created on ${remoteHost()} (${vcpus} CPU, ${memMiB} MiB, ${disk} pool ${poolName}${rp.auto ? " auto" : ""}${img2 ? " cloud " + img2.label + " (seed kept)" : ""})`, pool: poolName, poolAuto: !!rp.auto });
          }

          const diskPath = `${IMAGE_DIR}/${vmId}.qcow2`;
          let seedPathLocal = "";
          if (isCloud) {
            const img = CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro];
            const basePath = ISO_DIR + "/" + img.vol;
            if (!existsSync(basePath)) {
              return bad(`base image '${img.label}' missing (${basePath}), POST /api/cloud-images/fetch {"distro":"${img.id}"} first`, 400);
            }
            const mkimg = await run(["qemu-img", "create", "-b", basePath, "-F", "qcow2", "-f", "qcow2", diskPath]);
            if (mkimg.code !== 0) return bad(`qemu-img: ${mkimg.err}`, 500);
          } else {
            const mkimg = await run(["qemu-img", "create", "-f", "qcow2", diskPath, disk]);
            if (mkimg.code !== 0) return bad(`qemu-img: ${mkimg.err}`, 500);
          }
          try {
            if (udb()) setVmName(vmId, display);
          } catch {
            await run(["rm", "-f", diskPath]);
            return bad(`name '${display}' already in use`, 409);
          }

          const inst = isCloud
            ? await (async () => {
              const co = cloudOut.opts as CloudCreateOpts;
              let userData = "";
              let metaData = "";
              try {
                userData = buildCloudUserData({ hostname: co.hostname, username: co.username, sshKeys: co.sshKeys, sudo: co.sudo, passwordHash: cloudHash });
                metaData = buildCloudMetaData(vmId, co.hostname);
              } catch (e: any) {
                await run(["rm", "-f", diskPath]);
                try { if (udb()) deleteVmName(vmId); } catch {}
                return { code: -1, out: "", err: "invalid user-data: " + (e?.message ?? e) };
              }
              const seed = await buildAndUploadSeed(curHV(), vmId, userData, metaData);
              if (!seed.ok || !seed.seedPath) {
                await run(["rm", "-f", diskPath]);
                try { if (udb()) deleteVmName(vmId); } catch {}
                return { code: -1, out: "", err: "cloud-init seed: " + (seed.error ?? "failed") };
              }
              seedPathLocal = seed.seedPath;
              return run([
                "virt-install",
                "--name", vmId,
                "--memory", String(memMiB),
                "--vcpus", String(vcpus),
                "--disk", `path=${diskPath},format=qcow2`,
                "--import",
                "--disk", `path=${seedPathLocal},device=cdrom`,
                "--os-variant", "detect=on,require=off",
                "--graphics", `vnc,listen=${VNC_LISTEN}`,
                "--video", "qxl",
                "--serial", "pty",
                "--console", "pty,target.type=serial",
                "--network", "network=default",
                "--boot", "uefi",
                "--noautoconsole",
              ]);
            })()
            : await run([
              "virt-install",
              "--name", vmId,
              "--memory", String(memMiB),
              "--vcpus", String(vcpus),
              "--disk", `path=${diskPath},format=qcow2`,
              "--cdrom", String(iso),
              "--os-variant", "detect=on,require=off",
              "--graphics", `vnc,listen=${VNC_LISTEN}`,
              "--video", "qxl",
              "--serial", "pty",
              "--console", "pty,target.type=serial",
              "--network", "network=default",
              "--boot", "uefi",
              "--noautoconsole",
            ]);
          if (inst.code !== 0) {
            await run(["rm", "-f", diskPath]);
            if (seedPathLocal) await run(["rm", "-f", seedPathLocal]);
            try { if (udb()) deleteVmName(vmId); } catch {}
            return bad(inst.err || `virt-install: exit ${inst.code}`, 500);
          }
          audit("create", T + display, `${vcpus}c/${memMiB}M/${disk} local` + (isCloud ? " cloud:" + (cloudOut.opts as CloudCreateOpts).distro : ""), req);
          notify("vm.created", { hv: hv.name, vm: display, cpu: vcpus, memory: memMiB, disk });
          applyOwner(vmId, own, "created", req);
          try {
            if (udb()) setVmMeta(vmId, { pool: poolName, description, expiresAt });
          } catch {}
          return Response.json({ ok: true, id: vmId, method: isCloud ? "cloud" : "iso", message: `VM '${display}' created (${vcpus} CPU, ${memMiB} MiB, ${disk})` + (isCloud ? " cloud " + CLOUD_IMAGES[(cloudOut.opts as CloudCreateOpts).distro].label + " (seed kept)" : "") });
        }

        if (p === "/api/vms/pending" && req.method === "GET") {
          if (!udb()) return bad("accounts disabled", 503);
          const all = listPending();
          const mine = role === "admin" ? all : all.filter((pd) => isUserSession && me?.userId === pd.owner);
          return Response.json({ ok: true, pending: mine });
        }

        {
          const pm = p.match(/^\/api\/vms\/pending\/([^/]+)(\/.*)?$/);
          if (pm) {
            if (!udb()) return bad("accounts disabled", 503);
            const pid = decodeURIComponent(pm[1]);
            const rest = pm[2] ?? "";
            const pd = getPending(pid);
            if (!pd) return bad("pending not found", 404);
            const canSee = role === "admin" || (isUserSession && me?.userId === pd.owner);
            if (!canSee) return bad("VM not assigned to this account", 403);
            if (rest === "/setup" && req.method === "POST") {
              const b = (await req.json().catch(() => ({}))) as any;
              const ownerUser = getUserById(pd.owner);
              const b2 = {
                name: pd.display,
                diskSize: String(pd.disk) + "G",
                memory: String(pd.mem) + "M",
                cpu: pd.cpu,
                pool: pd.pool,
                owner: ownerUser?.email ?? pd.owner,
                backupQuota: pd.quota ?? undefined,
                description: pd.description,
                expiresAt: pd.expiresAt ?? undefined,
                method: b.method,
                iso: b.iso,
                cloud: b.cloud,
              };
              const resp = await doCreateVm(b2, req, hv, T, pid);
              const j = (await resp.clone().json().catch(() => null)) as { ok?: boolean } | null;
              if (resp.status >= 200 && resp.status < 300 && j?.ok) {
                deletePending(pid);
                audit("pending", T + pd.display, "setup completed", req);
                notify("vm.pending-done", { hv: hv.name, vm: pd.display });
              }
              return resp;
            }
            if (rest === "" && req.method === "DELETE") {
              if (role !== "admin" && !(isUserSession && me?.userId === pd.owner)) {
                return bad("admin required", 403);
              }
              deletePending(pid);
              audit("pending", T + pd.display, "reservation cancelled", req);
              return Response.json({ ok: true });
            }
            return bad("unknown route", 404);
          }
        }

        if (p === "/api/vms/define" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          const rawXml = String(b.xml ?? "");
          // Hardens passwordless VNC on import.
          const clean = stripGraphicsPasswd(rawXml);
          const xml = clean.xml;
          if (!xml.includes("<domain") || xml.length > 1_000_000) return bad("invalid libvirt XML (max 1 MB)", 400);
          const dname = extractXmlName(xml);
          if (!dname || !NAME_RE.test(dname)) return bad("invalid domain name in the XML", 400);
          const ownD: { user: { id: string; email: string } | null; quota: number | null } = { user: null, quota: null };
          const ownDErr = checkOwner(b, ownD);
          if (ownDErr) return ownDErr;
          const tmp = tmpdir() + "/vm-define-" + randomBytes(6).toString("hex") + ".xml";
          try {
            writeFileSync(tmp, xml);
            const r = await run(virshCmd(["define", tmp]));
            try { unlinkSync(tmp); } catch {}
            if (r.code !== 0) return bad(r.err || "define failed", 500);
          } catch (e: any) {
            try { unlinkSync(tmp); } catch {}
            return bad(e?.message ?? String(e), 500);
          }
          audit("define", T + dname, "XML imported" + (clean.stripped ? " (VNC passwd removed)" : ""), req);
          notify("vm.define", { hv: hv.name, vm: dname });
          // Identity: uuid = domain name, display = optional `name` (default = domain).
          const dispD = String(b.name ?? "").trim() || dname;
          if (!NAME_RE.test(dispD)) {
            await run(virshCmd(["undefine", dname]));
            return bad("invalid display name (a-z, 0-9, _ - .)", 400);
          }
          try {
            if (udb()) setVmName(dname, dispD);
          } catch {
            await run(virshCmd(["undefine", dname]));
            return bad(`name '${dispD}' already in use`, 409);
          }
          applyOwner(dname, ownD, "defined", req);
          return Response.json({ ok: true, id: dname, message: `VM '${dispD}' defined from the XML` });
        }

        if (p === "/api/networks" && req.method === "GET") {
          const r = await run(virshCmd(["net-list", "--all"]));
          if (r.code !== 0) return bad(r.err || "net-list failed", 500);
          return Response.json({ ok: true, networks: parseNetList(r.out) });
        }

        // Storage pools (creation): state + space, with the server default.
        if (p === "/api/pools" && req.method === "GET") {
          if (role !== "admin") return bad("admin required", 403);
          const r = await run(virshCmd(["pool-list", "--all"]));
          if (r.code !== 0) return bad(r.err || "pool-list failed", 500);
          const entries = parsePoolList(r.out);
          const pools = await pool(entries, 4, async (e) => {
            const info = await run(virshCmd(["pool-info", e.name]));
            return { ...e, usage: info.code === 0 ? parsePoolInfo(info.out) : null, isDefault: e.name === curHV().pool };
          });
          return Response.json({ ok: true, pools, defaultPool: curHV().pool });
        }

        if (p === "/api/networks" && req.method === "POST") {
          const b = (await req.json().catch(() => ({}))) as any;
          const name = String(b.name ?? "");
          const subnet = String(b.subnet ?? "");
          if (!name || !NAME_RE.test(name)) return bad("invalid network name", 400);
          const sm = subnet.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
          if (!sm || sm.slice(1, 5).some((o) => Number(o) > 255) || Number(sm[5]) > 30 || Number(sm[5]) < 8) {
            return bad("invalid subnet (e.g. 192.168.100.0/24)", 400);
          }
          // Mask + DHCP range computed from the prefix (not only /24).
          const bits = Number(sm[5]);
          const maskNum = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
          const mask = [(maskNum >>> 24) & 255, (maskNum >>> 16) & 255, (maskNum >>> 8) & 255, maskNum & 255].join(".");
          const ipNum = (Number(sm[1]) << 24) | (Number(sm[2]) << 16) | (Number(sm[3]) << 8) | Number(sm[4]);
          const netNum = (ipNum & maskNum) >>> 0;
          const bcast = (netNum | (~maskNum >>> 0)) >>> 0;
          const n2ip = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
          const gwIp = n2ip(netNum + 1);
          const dhcpFrom = n2ip(netNum + 2);
          const dhcpTo = n2ip(bcast - 1);
          const xml = `<network><name>${name}</name><forward mode='nat'/><bridge stp='on' delay='0'/><ip address='${gwIp}' netmask='${mask}'><dhcp><range start='${dhcpFrom}' end='${dhcpTo}'/></dhcp></ip></network>`;
          const tmp = tmpdir() + "/vm-net-" + randomBytes(6).toString("hex") + ".xml";
          try {
            writeFileSync(tmp, xml);
            const r1 = await run(virshCmd(["net-define", tmp]));
            try { unlinkSync(tmp); } catch {}
            if (r1.code !== 0) return bad(r1.err || "net-define failed", 500);
            await run(virshCmd(["net-autostart", name]));
            const r2 = await run(virshCmd(["net-start", name]));
            if (r2.code !== 0) return bad(r2.err || "net-start failed", 500);
          } catch (e: any) {
            try { unlinkSync(tmp); } catch {}
            return bad(e?.message ?? String(e), 500);
          }
          audit("net-create", T + name, subnet, req);
          notify("net.created", { hv: hv.name, net: name, subnet });
          return Response.json({ ok: true, message: `network '${name}' created (${subnet})` });
        }

        {
          const nm = p.match(/^\/api\/networks\/([^/]+)\/([^/]+)$/);
          if (nm && req.method === "POST") {
            const net = decodeURIComponent(nm[1]);
            const action = nm[2];
            if (!NAME_RE.test(net)) return bad("invalid network name", 400);
            const map: Record<string, string[]> = {
              start: virshCmd(["net-start", net]),
              destroy: virshCmd(["net-destroy", net]),
              autostart: virshCmd(["net-autostart", net]),
              noautostart: virshCmd(["net-autostart", "--disable", net]),
            };
            if (!map[action]) return bad("unknown action (start, destroy, autostart, noautostart)", 400);
            const r = await run(map[action]);
            if (r.code !== 0) return bad(r.err || `${action} failed`, 500);
            audit("net-" + action, T + net, "ok", req);
            return Response.json({ ok: true, message: `${action} -> network ${net}` });
          }
        }

        const m = p.match(/^\/api\/vms\/([^/]+)(\/.*)?$/);
        if (m) {
          const input = decodeURIComponent(m[1]);
          const rest = m[2] ?? "";
          if (!NAME_RE.test(input)) return bad("invalid VM name");
          // Identities: `name` = libvirt uuid (virsh, keys, quotas, tickets…),
          // `dname` = display (audit, notifications, messages). Display or uuid entry.
          const name = vmIdOf(input);
          const dname = vmDisp(name);

          // P3: a "user" session only touches its assigned VMs, and only:
          // power (start/shutdown/reboot/suspend/resume), console, stats, backups (quota).
          // Forbidden: config, schedule, migration, snapshots, quota, deletion.
          if (role === "user") {
            if (!me?.userId || !udb()) return bad("user session required", 403);
            if (vmOwner(name) !== me.userId) return bad("VM not assigned to this account", 403);
            if (
              rest === "/config" ||
              rest === "/schedule" ||
              rest === "/migrate" ||
              rest === "/quota" ||
              rest === "/snapshots" ||
              rest.startsWith("/snapshots/") ||
              (rest === "" && req.method === "DELETE")
            ) {
              return bad("admin required", 403);
            }
          }

          if (rest === "/quota" && req.method === "PUT") {
            if (role !== "admin") return bad("admin required", 403);
            if (!udb()) return bad("accounts disabled", 503);
            const b = (await req.json().catch(() => ({}))) as any;
            const maxQ = Number(b.max);
            if (!Number.isInteger(maxQ) || maxQ < 0 || maxQ > 100) return bad("invalid quota (0-100)", 400);
            setVmQuota(name, maxQ);
            audit("quota", T + dname, `max backups=${maxQ}`, req);
            return Response.json({ ok: true, quota: maxQ });
          }

          if (rest === "/action" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const action = String(b.action ?? "");
            if (!ACTIONS.has(action)) return bad("unknown action (start, shutdown, reboot, destroy, suspend, resume, autostart, noautostart)");
            if (role === "user" && (action === "destroy" || action === "autostart" || action === "noautostart")) {
              return bad("admin required", 403);
            }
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
            if (r.code !== 0) {
              audit("action", T + dname, action + " failed: " + (r.err || ""), req);
              return bad(r.err || `${action} failed`, 500);
            }
            audit("action", T + dname, action, req);
            notify("vm.action", { hv: hv.name, vm: dname, action });
            return Response.json({ ok: true, message: `${action} -> ${dname}` });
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
            audit("config", T + dname, applied.join(", "), req);
            notify("vm.config", { hv: hv.name, vm: dname, applied });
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
            // Hardens passwordless VNC (noVNC token instead) before issuing the token.
            let g;
            try {
              ({ g } = await ensureNoVncPasswd(name, xml.out, req));
            } catch (e: any) {
              return bad(e?.message ?? "VNC cleanup failed", 500);
            }
            if (!g) return bad("no graphical console on this VM", 400);
            if (g.type !== "vnc" && g.type !== "spice") return bad(`console ${g.type} not supported`, 400);
            // Self-contained port: -1/0 = no graphical server. When stopped this is
            // normal (actionable message); when running it is the boot race
            // (the port appears a few seconds after the state) → we retry.
            if (!(g.port > 0)) {
              const st = await run(virshCmd(["domstate", name]));
              const running = st.code === 0 && /^running/i.test(st.out.trim());
              if (!running) return bad("start the VM first (no graphical console while stopped)", 400);
              for (let i = 0; i < 4; i++) {
                await new Promise((r) => setTimeout(r, 1500));
                const fresh = await run(virshCmd(["dumpxml", name]));
                if (fresh.code !== 0) break;
                const gf = parseGraphics(fresh.out);
                if (gf && gf.port > 0) { g = gf; break; }
              }
              if (!(g.port > 0)) return bad("graphical console not ready yet; retry in a few seconds", 400);
            }
            let host = g.listen;
            if (!host || host === "0.0.0.0" || host === "::" || host === "[::]") {
              host = curHV().remote ? (remoteHost() ?? "") : "127.0.0.1";
            }
            if (!host) return bad("console host undetermined", 500);
            const token = randomBytes(16).toString("hex");
            const cb = (await req.json().catch(() => ({}))) as any;
            // Read-only link: long TTL + noVNC view_only (VNC only).
            const viewOnly = cb.viewOnly === true;
            const ttl = viewOnly ? 600_000 : CONSOLE_TOKEN_TTL_MS;
            consoleTokens.set(token, { host, port: g.port, expires: Date.now() + ttl });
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
            const voQ = g.type === "vnc" && viewOnly ? "&view_only=true" : "";
            const urlOut = `${base}${page}?host=${encodeURIComponent(u.hostname)}&port=${port}&path=${pathQ}${tokQ}${voQ}&encrypt=${enc}&autoconnect=true&reconnect=true`;
            audit("console", T + dname, g.type + (viewOnly ? " view-only" : ""), req);
            return Response.json({ ok: true, url: urlOut, client: g.type, viewOnly, expiresIn: Math.round(ttl / 1000) });
          }

          if (rest === "/stats-ticket" && req.method === "POST") {
            const ticket = randomBytes(16).toString("hex");
            statTickets.set(ticket, { name, hv: hv.name, expires: Date.now() + 60_000 });
            return Response.json({ ok: true, ticket, path: "/ws/stats?name=" + encodeURIComponent(name) + "&ticket=" + ticket });
          }

          if (rest === "/serial-ticket" && req.method === "POST") {
            const ticket = randomBytes(16).toString("hex");
            serialTickets.set(ticket, { name, hv: hv.name, expires: Date.now() + 60_000 });
            audit("serial", T + dname, "serial console ticket", req);
            return Response.json({ ok: true, ticket, path: "/ws/serial?name=" + encodeURIComponent(name) + "&ticket=" + ticket });
          }

          if (rest === "/history" && req.method === "GET") {
            const range = url.searchParams.get("range") ?? "live";
            const db = metricsDb();
            if (!db) return bad("history disabled (STATS_DB_FILE empty)", 404);
            const now = Date.now();
            const span = range === "7d" ? 7 * 86400 * 1000 : range === "24h" ? 86400 * 1000 : range === "1h" ? 3600 * 1000 : 15 * 60 * 1000;
            // bun:sqlite .all() returns OBJECTS ({t, cpu, …}), not tuples:
            // reading r[0] gave undefined everywhere → empty `{}` on the client.
            const rows = db.query("SELECT t,cpu,mem,rx,tx,rd,wr,vcpus FROM samples WHERE vm = ? AND hv = ? AND t >= ? ORDER BY t").all(name, hv.name, now - span) as Array<{ t: number; cpu: number; mem: number; rx: number; tx: number; rd: number; wr: number; vcpus: number }>;
            const all = rows.map((r) => ({ t: r.t, cpu: r.cpu, mem: r.mem, rx: r.rx, tx: r.tx, rd: r.rd, wr: r.wr, vcpus: r.vcpus }));
            const stride = Math.max(1, Math.ceil(all.length / 400));
            return Response.json({ ok: true, points: all.filter((_, i) => i % stride === 0) });
          }

          if (rest === "/schedule" && req.method === "GET") {
            return Response.json({ ok: true, schedules: readSchedules()[hv.name]?.[name] ?? [] });
          }

          if (rest === "/schedule" && req.method === "PUT") {
            const b = (await req.json().catch(() => ({}))) as any;
            const list = Array.isArray(b.schedules) ? b.schedules : null;
            if (!list) return bad("'schedules' field required (array)", 400);
            const clean: ScheduleEntry[] = [];
            for (const e of list) {
              if (!e || typeof e !== "object") return bad("invalid entry", 400);
              const action = String(e.action ?? "");
              const at = String(e.at ?? "");
              const days = Array.isArray(e.days) ? e.days.map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
              if (!["start", "shutdown", "reboot", "snapshot", "backup"].includes(action)) return bad("invalid action (start|shutdown|reboot|snapshot|backup)", 400);
              if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) return bad("invalid time (HH:MM)", 400);
              if (!days.length) return bad("days required (0=Sun … 6=Sat)", 400);
              const keepRaw = e.keep === undefined ? (action === "snapshot" ? 7 : action === "backup" ? 3 : undefined) : Number(e.keep);
              if (keepRaw !== undefined && (!Number.isInteger(keepRaw) || keepRaw < 1 || keepRaw > 30)) return bad("invalid keep (1-30)", 400);
              clean.push({ id: /^[A-Za-z0-9_-]{1,32}$/.test(String(e.id ?? "")) ? String(e.id) : randomBytes(4).toString("hex"), action, at, days, enabled: e.enabled !== false, ...(keepRaw !== undefined ? { keep: keepRaw } : {}) });
            }
            const all = readSchedules();
            if (!all[hv.name]) all[hv.name] = {};
            all[hv.name][name] = clean;
            try { writeSchedules(all); } catch (err: any) { return bad("write failed: " + (err?.message ?? err), 500); }
            audit("schedule", T + dname, `${clean.length} entry(ies)`, req);
            notify("vm.schedule", { hv: hv.name, vm: dname, count: clean.length });
            return Response.json({ ok: true, schedules: clean });
          }

          if (rest === "/xml" && req.method === "GET") {
            const r = await run(virshCmd(["dumpxml", name]));
            if (r.code !== 0) return bad(r.err || "dumpxml failed", 500);
            return Response.json({ ok: true, xml: r.out });
          }

          if (rest === "/migrate" && req.method === "POST") {
            const b = (await req.json().catch(() => ({}))) as any;
            const dest = String(b.dest ?? MIGRATE_DEST ?? "").trim();
            if (!dest || dest.length > 256 || /\s/.test(dest)) return bad("invalid destination (see MIGRATE_DEST)", 400);
            // Cloud-init overlays: no live migration (backing store local to the hv).
            if (await volHasBacking(vmPool(name), `${name}.qcow2`, hv)) {
              return bad("migration refused: cloud-init overlay disk (full copy required: qemu-img convert, see CLOUD-INIT.md §4)", 400);
            }
            const id = newJob(`migration ${dname} → ${dest}`);
            audit("migrate", T + dname, dest, req);
            notify("vm.migrated", { hv: hv.name, vm: dname, dest, queued: true });
            void (async () => {
              const j = jobs.get(id);
              if (!j) return;
              try {
                const r = await run(virshCmd(["migrate", "--live", "--persistent", "--undefinesource", name, dest]));
                j.done = true;
                j.ok = r.code === 0;
                j.error = r.code === 0 ? "" : (r.err || "migration failed");
                j.result = { dest };
                audit("migrate", T + dname, `${dest} -> ${j.ok ? "ok" : j.error}`, undefined);
                notify("vm.migrated", { hv: hv.name, vm: dname, dest, ok: j.ok, error: j.error });
              } catch (e: any) {
                j.done = true;
                j.error = e?.message ?? String(e);
              }
            })();
            return Response.json({ ok: true, job: id, message: `migration of '${dname}' started (job ${id})` });
          }

          if (rest === "/backups" && req.method === "GET") {
            const list = await listBackups(name);
            if (!list.ok) return bad(list.error ?? "failed", 500);
            return Response.json({ ok: true, backups: list.rows ?? [] });
          }

          if (rest === "/backups" && req.method === "POST") {
            if (role === "user") {
              const q = vmQuota(name);
              const existing = await listBackups(name);
              if (!existing.ok) return bad(existing.error ?? "failed", 500);
              if ((existing.rows ?? []).length >= q) {
                return bad(`backup quota reached (${(existing.rows ?? []).length}/${q}); ask the admin`, 403);
              }
            }
            const id = newJob(`backup ${dname}`);
            audit("backup", T + dname, "requested", req);
            notify("vm.backup", { hv: hv.name, vm: dname, queued: true });
            void runBackup(name, id);
            return Response.json({ ok: true, job: id, message: `backup of '${dname}' started (job ${id})` });
          }

          {
            const bm = rest.match(/^\/backups\/([^/]+)(\/.*)?$/);
            if (bm) {
              const file = decodeURIComponent(bm[1]);
              const sub = bm[2] ?? "";
              if (!/^[A-Za-z0-9._-]+\.qcow2$/.test(file)) return bad("invalid backup name", 400);
              if (sub === "/restore" && req.method === "POST") {
                const id = newJob(`restore ${dname}@${file}`);
                audit("restore", T + dname, file, req);
                notify("vm.restored", { hv: hv.name, vm: dname, file, queued: true });
                void runRestore(name, file, id);
                return Response.json({ ok: true, job: id, message: `restore started (job ${id})` });
              }
              if (!sub && req.method === "DELETE") {
                const target = BACKUP_DIR + "/" + file;
                const r = curHV().remote ? await sshRun(["rm", "-f", target]) : await run(["rm", "-f", target]);
                if (r.code !== 0) return bad(r.err || "deletion failed", 500);
                audit("backup-delete", T + dname, file, req);
                notify("vm.backup", { hv: hv.name, vm: dname, file, deleted: true });
                return Response.json({ ok: true, message: `backup '${file}' deleted` });
              }
            }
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
            // --atomic: all or nothing (a partial hot snapshot leaves orphan overlays).
            const args = virshCmd(["snapshot-create-as", name, snap, "--atomic"]);
            if (desc) args.push("--description", desc);
            if (b.diskOnly !== false) args.push("--disk-only");
            const r = await run(args);
            if (r.code !== 0) return bad(r.err || "snapshot creation failed", 500);
            // Check that the snapshot really exists (a partial --atomic must never go unnoticed).
            const chk = await run(virshCmd(["snapshot-info", name, snap]));
            if (chk.code !== 0) return bad("snapshot created but unreadable: " + (chk.err || "verification failed"), 500);
            audit("snapshot", T + dname, snap, req);
            notify("vm.snapshot", { hv: hv.name, vm: dname, snapshot: snap });
            return Response.json({ ok: true, message: `snapshot '${snap}' created` });
          }

          if (rest.startsWith("/snapshots/")) {
            const parts = rest.slice("/snapshots/".length).split("/");
            const snap = decodeURIComponent(parts[0] ?? "");
            if (!snap || !NAME_RE.test(snap)) return bad("invalid snapshot name", 400);
            if (parts[1] === "revert" && req.method === "POST") {
              const r = await run(virshCmd(["snapshot-revert", name, snap]));
              if (r.code !== 0) return bad(r.err || "restore failed", 500);
              audit("revert", T + dname, snap, req);
              notify("vm.reverted", { hv: hv.name, vm: dname, snapshot: snap });
              return Response.json({ ok: true, message: `VM restored to '${snap}'` });
            }
            if (!parts[1] && req.method === "DELETE") {
              const r = await run(virshCmd(["snapshot-delete", name, snap]));
              if (r.code !== 0) return bad(r.err || "deletion failed", 500);
              audit("snapshot-delete", T + dname, snap, req);
              return Response.json({ ok: true, message: `snapshot '${snap}' deleted` });
            }
          }

          if (rest === "" && req.method === "DELETE") {
            const delStorage = url.searchParams.get("deleteStorage") !== "false";
            await run(virshCmd(["destroy", name]));
            const warnings: string[] = [];
            if (delStorage) {
              // No --remove-all-storage: the local backend rejects these flags
              // ("unsupported flags (0x2)"). The volume is deleted explicitly,
              // on the VM's actual pool (not the default, otherwise "disk kept" wrongly).
              const vd = await run(virshCmd(["vol-delete", `${name}.qcow2`, "--pool", vmPool(name)]));
              if (vd.code !== 0 && !/no storage vol/i.test(vd.err)) {
                warnings.push("disk: " + (vd.err || "vol-delete failed"));
              }
            }
            const args = virshCmd(["undefine", name, "--nvram"]);
            // NB: `--delete-snapshots` is an ambiguous prefix resolved to
            // `--delete-storage-volume-snapshots` (requires --remove-all-storage).
            // `--snapshots-metadata` which deletes the metadata without the storage.
            if (delStorage) args.push("--snapshots-metadata");
            const r = await run(args);
            if (r.code !== 0) return bad(r.err || "undefine failed", 500);
            // Possible cloud-init seed (deliberately kept at boot): best-effort.
            if (delStorage) {
              if (curHV().remote) {
                const wd = await remoteWritableIsoDir().catch(() => null);
                if (wd && wd.ok && wd.dir) await sshRun(["rm", "-f", wd.dir + `/${name}-seed.iso`], curHV());
              } else {
                await run(["rm", "-f", ISO_DIR + `/${name}-seed.iso`]);
              }
            }
            audit("delete", T + dname, delStorage ? "+disk" : "", req);
            notify("vm.deleted", { vm: dname });
            try {
              unassignVm(name);
            } catch {}
            try {
              if (udb()) deleteVmName(name);
            } catch {}
            return Response.json({ ok: true, message: `VM '${dname}' deleted`, warnings });
          }
        }

  return null;
}
