// misc.ts - Audit, tests, jobs routes.
import type { RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { AUDIT_FILE } from "../config.js";
import { existsSync, readFileSync } from "node:fs";
import { jobs } from "../jobs.js";

export async function handleMiscRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, url, p, role } = ctx;

        if (p === "/api/audit" && req.method === "GET") {
          if (role !== "admin") return bad("read-only role", 403);
          if (!AUDIT_FILE || !existsSync(AUDIT_FILE)) return Response.json({ ok: true, entries: [] });
          const lim = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
          const lines = readFileSync(AUDIT_FILE, "utf8").trim().split("\n").filter(Boolean).slice(-lim);
          const entries = lines.map((l) => {
            try { return JSON.parse(l); } catch { return { raw: l }; }
          }).reverse();
          return Response.json({ ok: true, entries });
        }

        // Round-the-clock test health (vm-tests timer): last run + per-suite detail.
        if (p === "/api/tests/status" && req.method === "GET") {
          if (role !== "admin") return bad("admin required", 403);
          const f = process.env.TEST_STATUS_FILE ?? "/var/lib/vm-manager/test-status.json";
          if (!existsSync(f)) return Response.json({ ok: true, status: null });
          try {
            return Response.json({ ok: true, status: JSON.parse(readFileSync(f, "utf8")) });
          } catch {
            return bad("unreadable status file", 500);
          }
        }

        {
          const jm = p.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)$/);
          if (jm && req.method === "GET") {
            const j = jobs.get(jm[1]);
            if (!j) return bad("unknown job", 404);
            return Response.json({ ok: true, job: j });
          }
        }

  return null;
}
