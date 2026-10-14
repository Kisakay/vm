// networks.ts - /api/networks routes (+ pools).
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { pool, run, virshCmd } from "../exec.js";
import { parseNetList, parsePoolInfo, parsePoolList } from "../../lib.js";
import { curHV } from "../hv.js";
import { NAME_RE } from "../config.js";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { audit, notify } from "../audit.js";

export async function handleNetworkRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, p, role, hv, T } = ctx;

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
          // Netmask + DHCP range computed from the prefix (not just /24).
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

  return null;
}
