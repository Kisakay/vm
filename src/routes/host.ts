// host.ts - Route /api/host/stats.
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { getHostStats } from "../host.js";

export async function handleHostRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, p } = ctx;

        if (p === "/api/host/stats" && req.method === "GET") {
          try {
            return Response.json({ ok: true, ...(await getHostStats()) });
          } catch (e: any) {
            return bad(e?.message ?? String(e), 500);
          }
        }

  return null;
}
