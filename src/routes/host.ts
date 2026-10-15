// host.ts - Route /api/host/stats.
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { getHostStats } from "../host.js";
import { hostNetHistory, metricsDb } from "../metrics.js";

export async function handleHostRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, p, hv } = ctx;

        if (p === "/api/host/stats" && req.method === "GET") {
          try {
            return Response.json({ ok: true, ...(await getHostStats()) });
          } catch (e: any) {
            return bad(e?.message ?? String(e), 500);
          }
        }

        // Background interface history (recordHostNet ticks): the node panel
        // prefills its graphs instead of starting empty on every open.
        if (p === "/api/host/net-history" && req.method === "GET") {
          if (!metricsDb()) return bad("history disabled (empty STATS_DB_FILE)", 404);
          const range = ctx.url.searchParams.get("range") ?? "live";
          const now = Date.now();
          const span = range === "7d" ? 7 * 86400 * 1000 : range === "24h" ? 86400 * 1000 : range === "1h" ? 3600 * 1000 : 15 * 60 * 1000;
          return Response.json({ ok: true, ifaces: hostNetHistory(hv.name, now - span) });
        }

  return null;
}
