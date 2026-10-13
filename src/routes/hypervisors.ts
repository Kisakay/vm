// hypervisors.ts - Routes /api/hypervisors.
import type { HV, RouteCtx } from "../types.js";
import { bad } from "../respond.js";
import { udb } from "../store.js";
import { listHypervisors, getHypervisor, getHypervisorByName, createHypervisor, updateHypervisor, setHypervisorActive, deleteHypervisor } from "../../users.js";
import { effectiveUri, hvKeyFile, remoteHost, run, sshDir } from "../exec.js";
import { probeHv } from "../probe.js";
import { hvActive, hvHostOf, purgeHvControlMasters, reloadHVs, validateHvInput } from "../hv-mgmt.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { HVS } from "../hv.js";
import { audit, notify } from "../audit.js";
import { SSH_KEY_FILE, SSH_KNOWN_HOSTS_FILE } from "../config.js";

export async function handleHypervisorRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, p, role } = ctx;

        if (p === "/api/hypervisors" && req.method === "GET") {
          // Full database truth (active AND inactive, otherwise a disabled node
          // becomes unmanageable). Env fallback if the table is empty/database is down.
          // Detailed URI/SSH: admin only.
          try {
            if (udb()) {
              const rows = listHypervisors();
              if (rows.length) {
                const pub = role === "admin";
                return Response.json({
                  ok: true,
                  hypervisors: rows.map((r) => ({
                    id: r.id, name: r.name, host: pub ? hvHostOf(r) || null : null,
                    remote: r.uri !== "", pool: r.pool, active: r.active,
                    ...(pub ? { uri: r.uri, ssh: r.ssh } : {}),
                  })),
                });
              }
            }
          } catch {}
          return Response.json({
            ok: true,
            hypervisors: HVS.map((h) => {
              let full: { uri?: string; ssh?: string } = {};
              if (role === "admin") {
                try {
                  const r = udb() ? getHypervisor(h.id) : null;
                  if (r) full = { uri: r.uri, ssh: r.ssh };
                } catch {}
              }
              return { id: h.id, name: h.name, host: role === "admin" ? remoteHost(h) : null, remote: h.remote, pool: h.pool, active: hvActive(h), ...full };
            }),
          });
        }


        // P3: creation (inactive + generated key, activation via test+trust).
        if (p === "/api/hypervisors" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          if (!udb()) return bad("accounts disabled", 503);
          const b = (await req.json().catch(() => ({}))) as any;
          const v = validateHvInput(b);
          if (typeof v === "string") return bad(v, 400);
          if (getHypervisorByName(v.name)) return bad("node name already in use", 409);
          let row;
          try {
            row = createHypervisor(v.name, v.uri, v.ssh, v.pool);
          } catch {
            return bad("node name already in use", 409);
          }
          if (v.uri) {
            try {
              mkdirSync(sshDir(), { recursive: true });
              const kg = await run(["ssh-keygen", "-t", "ed25519", "-N", "", "-f", sshDir() + "/hv-" + row.id, "-C", "vm-manager-" + v.name]);
              if (kg.code !== 0) {
                deleteHypervisor(row.id);
                return bad("key generation failed: " + (kg.err || ""), 500);
              }
            } catch (e: any) {
              try { deleteHypervisor(row.id); } catch {}
              return bad("key generation failed: " + (e?.message ?? e), 500);
            }
          }
          reloadHVs();
          audit("hv-create", v.name, `${v.uri || "local"} (inactive, awaiting trust)`, req);
          return Response.json({ ok: true, hypervisor: row });
        }

        {
          const hm = p.match(/^\/api\/hypervisors\/([0-9a-f]+|legacy)(\/test|\/trust)?$/);
          if (hm && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE" || req.method === "POST")) {
            if (role !== "admin") return bad("admin required", 403);
            if (!udb()) return bad("accounts disabled", 503);
            const row = getHypervisor(hm[1]);
            if (!row) return bad("node not found", 404);
            const hv: HV = { id: row.id, name: row.name, uri: row.uri, ssh: row.ssh, pool: row.pool, remote: row.uri !== "" };
            if (hm[2] === "/test" && req.method === "POST") {
              const t = await probeHv(hv.uri, hv.ssh, hvKeyFile(hv));
              return Response.json({ ok: true, test: t });
            }
            if (hm[2] === "/trust" && req.method === "POST") {
              const b = (await req.json().catch(() => ({}))) as any;
              const want = String(b.fingerprint ?? "").trim();
              if (!hv.remote) {
                setHypervisorActive(row.id, true);
                reloadHVs();
                audit("hv-trust", row.name, "local (nothing to verify)", req);
                return Response.json({ ok: true });
              }
              if (!want || !want.startsWith("SHA256:")) return bad("SHA256:… fingerprint required (see test)", 400);
              const t = await probeHv(hv.uri, hv.ssh, hvKeyFile(hv));
              if (!t.fingerprint) return bad("keyscan failed: " + (t.error || "host unreachable"), 502);
              if (t.fingerprint !== want) return bad(`fingerprint mismatch (expected ${want}, got ${t.fingerprint}); refused`, 400);
              const host = hvHostOf(hv);
              try {
                mkdirSync(sshDir(), { recursive: true });
                const ks = await run(["ssh-keyscan", "-t", "ed25519", host]);
                const lines = (ks.out || "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
                if (ks.code !== 0 || !lines.length) return bad("keyscan impossible", 502);
                let known = "";
                try { known = SSH_KNOWN_HOSTS_FILE && existsSync(SSH_KNOWN_HOSTS_FILE) ? readFileSync(SSH_KNOWN_HOSTS_FILE, "utf8") : ""; } catch {}
                const add = lines.filter((l) => !known.includes(l.split(" ").slice(1).join(" ") || l));
                if (add.length && SSH_KNOWN_HOSTS_FILE) {
                  appendFileSync(SSH_KNOWN_HOSTS_FILE, add.join("\n") + "\n");
                }
              } catch (e: any) {
                return bad("writing known_hosts failed: " + (e?.message ?? e), 500);
              }
              setHypervisorActive(row.id, true);
              reloadHVs();
              purgeHvControlMasters();
              audit("hv-trust", row.name, want, req);
              notify("hv.trusted", { hv: row.name, fingerprint: want });
              return Response.json({ ok: true });
            }
            if (!hm[2] && req.method === "GET") return Response.json({ ok: true, hypervisor: row });
            if (!hm[2] && req.method === "PUT") {
              const b = (await req.json().catch(() => ({}))) as any;
              // State toggle only (UI toggle).
              if (b.active !== undefined && b.name === undefined && b.uri === undefined && b.ssh === undefined && b.pool === undefined) {
                setHypervisorActive(row.id, !!b.active);
                reloadHVs();
                purgeHvControlMasters();
                audit("hv-toggle", row.name, b.active ? "enabled" : "disabled", req);
                return Response.json({ ok: true, hypervisor: getHypervisor(row.id) });
              }
              const patch: { name?: string; uri?: string; ssh?: string; pool?: string } = {};
              if (b.name !== undefined) patch.name = String(b.name ?? "");
              if (b.uri !== undefined) patch.uri = String(b.uri ?? "");
              if (b.ssh !== undefined) patch.ssh = String(b.ssh ?? "");
              if (b.pool !== undefined) patch.pool = String(b.pool ?? "");
              const merged = { name: patch.name ?? row.name, uri: patch.uri ?? row.uri, ssh: patch.ssh ?? row.ssh, pool: patch.pool ?? row.pool };
              const verr = validateHvInput(merged);
              if (typeof verr === "string") return bad(verr, 400);
              if (merged.name !== row.name && getHypervisorByName(merged.name)) return bad("node name already in use", 409);
              try {
                updateHypervisor(row.id, patch);
              } catch (e: any) {
                return bad(e?.message ?? "update failed", 400);
              }
              reloadHVs();
              purgeHvControlMasters();
              const after = getHypervisor(row.id);
              audit("hv-update", row.name, JSON.stringify(patch), req);
              return Response.json({ ok: true, hypervisor: after });
            }
            if (!hm[2] && req.method === "DELETE") {
              // Refused if domains exist on it (no silent cascade).
              const l = await run(hv.remote ? ["virsh", "-c", effectiveUri(hv), "list", "--all", "--name"] : ["virsh", "list", "--all", "--name"]);
              const domains = l.code === 0 ? l.out.split("\n").map((s) => s.trim()).filter(Boolean) : [];
              if (domains.length) return bad(`${domains.length} domain(s) on this node (${domains.slice(0, 5).join(", ")}); empty it first`, 400);
              const kf = hvKeyFile(hv);
              if (kf && kf !== SSH_KEY_FILE) {
                try { unlinkSync(kf); } catch {}
                try { unlinkSync(kf + ".pub"); } catch {}
              }
              deleteHypervisor(row.id);
              reloadHVs();
              purgeHvControlMasters();
              audit("hv-delete", row.name, "node deleted", req);
              return Response.json({ ok: true });
            }
            return bad("not found", 404);
          }
        }

        if (p === "/api/hypervisors/reload" && req.method === "POST") {
          if (role !== "admin") return bad("admin required", 403);
          reloadHVs();
          purgeHvControlMasters();
          audit("hv-reload", "hypervisors", `${HVS.length} node(s)`, req);
          return Response.json({ ok: true, hypervisors: HVS.map((h) => ({ id: h.id, name: h.name, active: hvActive(h) })) });
        }

  return null;
}
