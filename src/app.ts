// app.ts - API gateway, dispatcher, HTTP/WS server, boot.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { totpVerify } from "./lib.js";
import { PORT, HOST, REMOTE, NOVNC_DIR, TOTP_FILE, LIBVIRT_KNOWN_HOSTS_VERIFY, SERIAL_SSH_PORT, SERIAL_SSH_HOST, SERIAL_SSH_HOST_KEY_FILE, SERIAL_SSH_PUBLIC, NAME_RE } from "./config.js";
import { HVS, defaultHv, hvFromParam, hvStore, parseHVs } from "./hv.js";
import { reloadHVs, importNixHVs, writeHvSshConfig } from "./hv-mgmt.js";
import type { HV } from "./types.js";
import type { Role } from "./types.js";
import { fails, clientIp, noteFail } from "./ratelimit.js";
import { bearerOf } from "./apikey.js";
import { totpSecret, TOTP_ON, extraKeys } from "./apikey.js";
import { roleOf, sessionOf, sessGetRaw, hydrateSessions, isAuthorized } from "./sessions.js";
import { udb } from "./store.js";
import { getUserById, findUserBySshKey, vmOwner, backfillVmNames } from "./users.js";
import { avatarFileOf, AVATAR_DIR } from "./avatars.js";
import { bad } from "./respond.js";
import { onboardingRoute, onboardingNeeded } from "./onboarding.js";
import { publicAccountRoute } from "./accounts-public.js";
import { indexHtmlTemplate, servePublicFile, tsTranspiler, tsCache, MIME, NO_STORE } from "./static.js";
import { APP_VERSION } from "./config.js";
import { remoteHost, virshCmd, sq, run } from "./exec.js";
import { consoleTokens, serialTickets, statTickets, liveTickets, startSerial, startStatLoop, startLiveLoop, serialDetach } from "./ws.js";
import { auditIp } from "./audit.js";
import { notify } from "./audit.js";
import { handleHypervisorRoutes } from "./routes/hypervisors.js";
import { handleAuthRoutes } from "./routes/auth.js";
import { handleUserRoutes } from "./routes/users.js";
import { handleSelfRoutes } from "./routes/self.js";
import { handleMiscRoutes } from "./routes/misc.js";
import { handleVmRoutes } from "./routes/vms.js";
import { handleIsoRoutes } from "./routes/isos.js";
import { handleNetworkRoutes } from "./routes/networks.js";
import { handleHostRoutes } from "./routes/host.js";
import type { RouteCtx } from "./types.js";
import { openAPIDocument } from "./openapi.js";
export async function handleApi(req: Request, url: URL, p: string): Promise<Response> {
      // Public API schema (metadata only, no secrets) powering GET /docs.
      if (p === "/api/openapi.json" && req.method === "GET") {
        return Response.json(openAPIDocument(), { headers: { "Cache-Control": "public, max-age=60" } });
      }
      // Accounts: login/invitation/reset without prior auth (IP anti-bruteforce kept).
      if (
        req.method === "POST" &&
        (p === "/api/auth/user-login" || p === "/api/auth/set-password" || p === "/api/auth/reset-request" ||
          p === "/api/onboarding/admin" || p === "/api/onboarding/hypervisor" || p === "/api/onboarding/finish")
      ) {
        const st = fails.get(clientIp(req));
        if (st && st.banUntil > Date.now()) return bad("too many attempts, try again later", 429);
        try {
          if (p.startsWith("/api/onboarding/")) return (await onboardingRoute(p, req)) ?? bad("not found", 404);
          return (await publicAccountRoute(p, req)) ?? bad("not found", 404);
        } catch (e: any) {
          return bad(e?.message ?? "error", 500);
        }
      }
      // Onboarding: public state (the router redirects to #/onboarding if required).
      if (p === "/api/onboarding" && req.method === "GET") {
        // Step 2 prefill from the effective config (never secrets:
        // uri/ssh/pool only, the key stays server-side).
        const d0 = parseHVs()[0];
        return Response.json({
          ok: true,
          needed: onboardingNeeded(),
          defaults: d0 ? { name: d0.name, uri: d0.uri, ssh: d0.ssh, pool: d0.pool } : null,
        });
      }
      // Public read-only avatar: an <img> cannot send the Bearer,
      // so display requires an auth-free URL (non-enumerable 16-char hex id,
      // non-sensitive content, forced Content-Type + nosniff, nginx rate-limit).
      {
        const pub = p.match(/^\/api\/avatar\/([0-9a-f]+)$/);
        if (pub && req.method === "GET") {
          if (!udb()) return bad("accounts disabled", 503);
          const u = getUserById(pub[1]);
          const f = u ? avatarFileOf(u) : null;
          if (!f || !existsSync(f)) return bad("no avatar", 404);
          const ct = f.endsWith(".png") ? "image/png" : f.endsWith(".webp") ? "image/webp" : "image/jpeg";
          return new Response(Bun.file(f), {
            headers: { "Content-Type": ct, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" },
          });
        }
      }
      if (!isAuthorized(req)) {
        const st = fails.get(clientIp(req));
        if (st && st.banUntil > Date.now()) return bad("too many attempts, try again later", 429);
        return bad("unauthorized", 401);
      }
      const role = roleOf(bearerOf(req));
      if (!role) return bad("unauthorized", 401);
      // Reader = GET only (enforced by the backend, also hidden by the frontend).
      // "user" sessions: their POSTs pass here, each route then enforces
      // VM ownership + scope (P3 choke-point + per-route guards).
      const me = sessionOf(bearerOf(req));
      const isUserSession = role === "user" && !!me?.userId;
      if (role !== "admin" && req.method !== "GET" && !isUserSession) {
        return bad("read-only role", 403);
      }
      // P3: "user" accounts touch neither creation, nor ISOs,
      // nor networks, nor host stats. Per-VM scope is filtered below.
      if (role === "user") {
        if (p === "/api/vms" && req.method === "POST") return bad("admin required", 403);
        if (p === "/api/vms/define") return bad("admin required", 403);
        if (p === "/api/pools") return bad("admin required", 403);
        if (p === "/api/isos" || p.startsWith("/api/isos/")) return bad("admin required", 403);
        if (p === "/api/cloud-images" || p.startsWith("/api/cloud-images/")) return bad("admin required", 403);
        if (p === "/api/networks" || p.startsWith("/api/networks/")) return bad("admin required", 403);
        if (p === "/api/host/stats") return bad("admin required", 403);
        if (p === "/api/host/net-history") return bad("admin required", 403);
      }
      // TOTP required except for sessions (verified at login).
      const isSession = !!sessGetRaw(bearerOf(req));
      if (TOTP_ON && !isSession) {
        const ok = await totpVerify(totpSecret, req.headers.get("x-totp") ?? "");
        if (!ok) {
          noteFail(clientIp(req));
          return bad("invalid TOTP code", 401);
        }
      }

      const hv = hvFromParam(url.searchParams.get("hv"), p);
      if (!hv) return bad("unknown hypervisor", 400);
      const T = HVS.length > 1 ? hv.name + "/" : "";
      return hvStore.run(hv, () => handleApiRoutes(req, url, p, role, me, isUserSession, hv, T));
}
async function handleApiRoutes(req: Request, url: URL, p: string, role: Role, me: any, isUserSession: boolean, hv: HV, T: string): Promise<Response> {
  const ctx: RouteCtx = { req, url, p, role, me, isUserSession, hv, T };
  try {
    return (await handleHypervisorRoutes(ctx))
      ?? (await handleAuthRoutes(ctx))
      ?? (await handleUserRoutes(ctx))
      ?? (await handleSelfRoutes(ctx))
      ?? (await handleMiscRoutes(ctx))
      ?? (await handleVmRoutes(ctx))
      ?? (await handleIsoRoutes(ctx))
      ?? (await handleNetworkRoutes(ctx))
      ?? (await handleHostRoutes(ctx))
      ?? bad("unknown route", 404);
  } catch (e: any) {
    return bad(e?.message ?? String(e), 500);
  }
}


// ---------- server ----------
// Persisted sessions: hydrated BEFORE Bun.serve (no window where a
// valid bearer would return 401 right after a restart).
hydrateSessions();

export const server = Bun.serve<{ target?: { host: string; port: number }; sock?: any; statName?: string; serialName?: string; hvName?: string; stopStat?: () => void; liveRole?: Role; liveUserId?: string; liveHv?: string; stopLive?: () => void }>({
  port: PORT,
  hostname: HOST,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/" || p === "/index.html") {
      const raw = await indexHtmlTemplate();
      const html = raw
        .replace('name="app-version" content="dev"', `name="app-version" content="${APP_VERSION}"`)
        // CSS cache-busting: the browser never mixes old CSS with new JS.
        .replace(/"\/css\/([\w-]+\.css)"/g, `"/css/$1?v=${APP_VERSION}"`)
        .replace(/"\/xterm\/([\w-]+\.css)"/g, `"/xterm/$1?v=${APP_VERSION}"`);
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE } });
    }
    if (p === "/health") {
      return Response.json({ ok: true, version: APP_VERSION, mode: defaultHv().remote ? "remote" : "local", hypervisors: HVS.length, console: NOVNC_DIR !== "", totpRequired: TOTP_ON, serialSsh: SERIAL_SSH_PORT > 0 && SERIAL_SSH_PUBLIC ? SERIAL_SSH_PUBLIC : null });
    }

    // Interactive API docs (self-contained page, zero external assets).
    if (p === "/docs" || p === "/docs/") {
      const f = Bun.file(import.meta.dir + "/../public/docs.html");
      if (!(await f.exists())) return bad("not found", 404);
      return new Response(f, { headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE } });
    }

    // noVNC static files (vnc.html + core/vendor/app) - public, no secrets.
    if (p === "/console/" || p.startsWith("/console/")) {
      if (!NOVNC_DIR) return bad("console disabled (empty NOVNC_DIR)", 404);
      const rel = decodeURIComponent(p.slice("/console/".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return bad("invalid path", 400);
      // noVNC >= 1.5 requests these files if present, warns otherwise:
      // reply {} to avoid 404 noise (no forced settings).
      if (rel === "defaults.json" || rel === "mandatory.json") {
        return new Response("{}", { headers: { "Content-Type": "application/json", ...NO_STORE } });
      }
      const ext = rel.slice(rel.lastIndexOf("."));
      const f = Bun.file(NOVNC_DIR + "/" + rel);
      if (!(await f.exists())) return bad("not found", 404);
      return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", ...NO_STORE } });
    }

    // Vendored SPICE client (spice-html5) + custom console.html page - public, no secrets.
    if (p === "/spice/" || p.startsWith("/spice/")) {
      const rel = decodeURIComponent(p.slice("/spice/".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return bad("invalid path", 400);
      const ext = rel.slice(rel.lastIndexOf("."));
      const f = Bun.file(import.meta.dir + "/../public/spice/" + rel);
      if (!(await f.exists())) return bad("not found", 404);
      return new Response(f, { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", ...NO_STORE } });
    }

    // Frontend assets: CSS as-is + TypeScript transpiled on the fly
    // (zero build step, 100% local). /js/x.js ← public/ts/x.ts
    if (p === "/css/" || p.startsWith("/css/")) {
      return servePublicFile(p.slice("/css/".length), "css");
    }
    if (p.startsWith("/js/") && p.endsWith(".js")) {
      const rel = decodeURIComponent(p.slice("/js/".length, -".js".length));
      if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
        return bad("invalid path", 400);
      }
      try {
        const src = readFileSync(import.meta.dir + "/../public/ts/" + rel + ".ts", "utf8");
        let js = tsCache.get(rel);
        if (js === undefined) {
          js = tsTranspiler.transformSync(src);
          tsCache.set(rel, js);
        }
        return new Response(js, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...NO_STORE } });
      } catch {
        return bad("not found", 404);
      }
    }

    // Vendored xterm.js client (serial terminal) - public, no secrets.
    if (p === "/xterm/" || p.startsWith("/xterm/")) {
      return servePublicFile(decodeURIComponent(p.slice("/xterm/".length)), "xterm");
    }

    // WebSocket → TCP bridge (VNC or SPICE, pure byte relay). Auth = ephemeral
    // query token (the browser cannot set headers over WS).
    // TTL only, no single-use: clients reconnect (reconnect=true).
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

    // Serial console: ephemeral ticket (POST /api/vms/:name/serial-ticket),
    // then wss://…/ws/serial?name=X&ticket=Y. Relays `virsh console --force`.
    if (p === "/ws/serial") {
      const token = url.searchParams.get("ticket") ?? "";
      const qn = url.searchParams.get("name") ?? "";
      const sess = token ? serialTickets.get(token) : undefined;
      if (!sess || sess.expires < Date.now() || sess.name !== qn || !NAME_RE.test(qn)) {
        return new Response("forbidden", { status: 403 });
      }
      serialTickets.delete(token);
      const upgraded = srv.upgrade(req, { data: { serialName: qn, hvName: sess.hv } });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }

    // Live socket stats: ephemeral ticket (POST /api/vms/:name/stats-ticket),
    // then wss://…/ws/stats?name=X&ticket=Y. Push every 2s, no polling.
    if (p === "/ws/stats") {
      const token = url.searchParams.get("ticket") ?? "";
      const qn = url.searchParams.get("name") ?? "";
      const sess = token ? statTickets.get(token) : undefined;
      if (!sess || sess.expires < Date.now() || sess.name !== qn || !NAME_RE.test(qn)) {
        return new Response("forbidden", { status: 403 });
      }
      statTickets.delete(token);
      const upgraded = srv.upgrade(req, { data: { statName: qn, hvName: sess.hv } });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }

    // Global live channel: ephemeral ticket (POST /api/live-ticket),
    // then wss://…/ws/live?ticket=Y. Host push / 5s, inventory / 10s.
    if (p === "/ws/live") {
      const token = url.searchParams.get("ticket") ?? "";
      const sess = token ? liveTickets.get(token) : undefined;
      if (!sess || sess.expires < Date.now()) {
        return new Response("forbidden", { status: 403 });
      }
      liveTickets.delete(token);
      const upgraded = srv.upgrade(req, { data: { liveRole: sess.role, liveUserId: sess.userId, liveHv: sess.hv } });
      if (!upgraded) return new Response("upgrade failed", { status: 500 });
      return undefined as unknown as Response;
    }
    // Short recovery link used in emails: /r/<token> → SPA page.
    // Why: the old `/#/set-password?token=<64 hex>` URL was long enough that
    // some mail clients/relays soft-wrapped it; the clicked link then carried
    // a truncated token → "invalid or expired link". Keep 302 (no cache) so a
    // second click re-opens the form (the token is only consumed on POST).
    {
      const rec = p.match(/^\/r\/([0-9a-f]{16,64})\/?$/);
      if (rec) {
        return new Response(null, {
          status: 302,
          headers: { Location: `/#/set-password?token=${rec[1]}`, ...NO_STORE },
        });
      }
    }
    if (p.startsWith("/api/")) {
      return handleApi(req, url, p);
    }

    return bad("not found", 404);
  },

  websocket: {
    async open(ws) {
      const d = ws.data as any;
      if (d.statName) { startStatLoop(ws as any); return; }
      if (d.serialName) { startSerial(ws as any, d.serialName); return; }
      if (d.liveRole) { startLiveLoop(ws as any); return; }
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
      const dd = ws.data as any;
      if (dd.serialProc) {
        try {
          const sink = dd.serialProc.stdin as any;
          if (typeof msg === "string") sink.write(msg);
          else sink.write(msg instanceof Uint8Array ? msg : new Uint8Array(msg as ArrayBuffer));
        } catch {}
        return;
      }
      const sock = ws.data.sock;
      if (!sock) return;
      try {
        if (typeof msg === "string") sock.write(msg);
        else sock.write(msg instanceof Uint8Array ? msg : new Uint8Array(msg as ArrayBuffer));
      } catch {}
    },
    close(ws) { try { (ws.data as any).stopStat?.(); } catch {} try { (ws.data as any).stopLive?.(); } catch {} try { (ws.data as any).sock?.end(); } catch {} try { serialDetach((ws.data as any).serialProc); } catch {} },
  },
});

// ---------- startup ----------
export async function boot(): Promise<void> {
  try {
    if (TOTP_FILE && !TOTP_ON) console.error("[auth] TOTP_FILE set but secret missing/too short - TOTP disabled");
    if (TOTP_ON) console.error("[auth] TOTP required in addition to API key");
    if (extraKeys.length) console.error(`[auth] ${extraKeys.length} additional key(s) loaded (${extraKeys.filter((k) => k.role === "reader").length} read-only)`);
    console.log(`KisaVM on http://${HOST}:${server.port} (${REMOTE ? "remote: " + remoteHost() : "local daemon"})`);

    // VM identity backfill (vm_names table): existing domains without a row
    // (created before uuids, or outside the panel) are registered as-is
    // (uuid = display = libvirt name). Best-effort, non-blocking at startup.
    void (async () => {
      try {
        if (!udb()) return;
        for (const hv of HVS) {
          try {
            const v = await run(virshCmd(["list", "--all", "--name"], hv));
            if (v.code !== 0) continue;
            backfillVmNames(v.out.split("\n").map((s) => s.trim()).filter(Boolean));
          } catch {}
        }
      } catch {}
    })();

    // Database-driven hypervisors: one-time Nix import, then the database is
    // authoritative; regenerated SSH multiplexing config (included via static Include, see Nix module).
    try {
      if (udb()) {
        importNixHVs();
        reloadHVs();
      } else {
        writeHvSshConfig();
      }
    } catch (e: any) {
      console.error("[hv] init: " + (e?.message ?? e));
    }
    // Avatars: writable directory (root service + StateDirectory).
    try {
      mkdirSync(AVATAR_DIR, { recursive: true });
    } catch (e: any) {
      console.error("[avatar] directory unavailable: " + (e?.message ?? e));
    }
    if (REMOTE && LIBVIRT_KNOWN_HOSTS_VERIFY === "ignore") {
      console.error("[warn] LIBVIRT_KNOWN_HOSTS_VERIFY=ignore: hypervisor host key is NOT verified (MITM possible). Prefer known_hosts + verify=normal.");
    }

    // SSH → serial proxy (built-in fake sshd, SSH user = VM uuid, panel account pubkeys).
    // Disabled by default (SERIAL_SSH_PORT=0). Enabled via NixOS with serialSsh.enable.
    if (SERIAL_SSH_PORT > 0) {
      if (!SERIAL_SSH_HOST_KEY_FILE || !existsSync(SERIAL_SSH_HOST_KEY_FILE)) {
        console.error(`[ssh-serial] SERIAL_SSH_PORT=${SERIAL_SSH_PORT} but host key missing (${SERIAL_SSH_HOST_KEY_FILE || "not configured"}) - SSH proxy disabled`);
      } else {
        const { startSshSerialProxy } = await import("./ssh-serial.js");
        startSshSerialProxy({
          host: SERIAL_SSH_HOST,
          port: SERIAL_SSH_PORT,
          hostKeyFile: SERIAL_SSH_HOST_KEY_FILE,
          banner: "",
          lookupKeyOwner: (b64: string) => {
            try {
              const db = udb();
              if (!db) return null;
              const u = findUserBySshKey(b64);
              return u ? { id: u.id, email: u.email } : null;
            } catch {
              return null;
            }
          },
          ownerOfVm: (vm: string) => {
            // `vm` is already the uuid (verified by the proxy, never a display name).
            try {
              if (!udb()) return null;
              return vmOwner(vm);
            } catch {
              return null;
            }
          },
          virshArgs: (vm: string) => {
            // Same pipeline as /ws/serial: `virsh console` requires a controlling
            // terminal, `script -qec` allocates a PTY (stdin/stdout = pipes).
            const cmd = virshCmd(["console", "--force", vm]).map(sq).join(" ");
            return ["script", "-qec", cmd, "/dev/null"];
          },
          audit: (action, target, detail, ip) => auditIp(action, target, detail, ip),
          notify,
        });
      }
    }
  } catch (e: any) {
    console.error("[boot] " + (e?.message ?? e));
    process.exit(1);
  }
}
