# Architecture

KisaVM 2.x is one Rust binary (`server/`, axum 0.8 + tokio) plus a static TypeScript panel (`public/`, compiled to `dist/js`). The server never talks to libvirt through bindings: every hypervisor operation is a `virsh` (or `ssh`, `qemu-img`…) child process, locally or against `qemu+ssh://` URIs. That keeps the panel host free of libvirt daemons and lets one panel drive several nodes.

```
browser ──HTTP/WS──▶ kisavm ──spawn──▶ virsh -c qemu+ssh://node/system ──▶ libvirtd (node)
   ▲                   │  ├──spawn──▶ ssh node -- qemu-img / cat > iso / ls …
   │                   │  ├──SQLite── users.db (accounts, sessions, ownership, nodes)
   │                   │  ├──SQLite── stats.db (metrics history)
   └── ssh vm@panel ───┘  └──TCP──── VNC/SPICE port of the guest (console bridge)
```

## Source map (`server/src`)

| Area | Modules |
|---|---|
| Boot & config | `main.rs` (CLI: `serve`, `genkey`, `totp-secret`, `version`; boot sequence; housekeeping task), `config.rs` (every env var, parsed once into `cfg()`) |
| HTTP | `http.rs` (static files, WebSocket upgrades, API gateway, role checks), `ctx.rs` (`Req`/`Ctx`, bounded JSON bodies, path matcher `seg()`), `error.rs` (`{ok:false,error}` responses) |
| Auth | `auth.rs` (API keys, single-use TOTP, sessions memory + SQLite, rate limiting, trusted client IP), `accounts.rs` (public login / reset routes, argon2id + bcrypt verification), `onboarding.rs`, `tickets.rs` (WebSocket tickets) |
| Data | `db/` (accounts DB: users, sessions, tokens, SSH keys, VM ownership/quotas/meta/names, pending VMs, nodes), `metrics.rs` (stats DB + recorder) |
| Hypervisors | `hv.rs` (live node registry), `hv_mgmt.rs` (DB ↔ registry, SSH client config, node validation), `probe.rs`, `exec.rs` (process spawning with timeouts, quoting, `virsh -c` URIs) |
| VMs | `vms.rs` (inventory, owner checks, pending setups), `storage.rs` (pools, backups, snapshots, per-VM disk-job lock), `cloud.rs` (cloud-init seeds, base images), `jobs.rs` (job table, SSRF-guarded downloads), `scheduler.rs` (scheduled actions, expirations) |
| Live | `ws.rs` (VNC/SPICE byte bridge, serial console, stats and live channels), `ssh_serial.rs` (built-in SSH server → serial console), `host.rs` (host stats) |
| Mail & misc | `smtp.rs` (lettre transport + templates), `mailer.rs`, `avatars.rs`, `audit.rs` (JSONL audit, webhooks, shared HTTP client), `openapi.rs` |
| Routes | `routes/{auth,users,self_,hypervisors,vms,isos,networks,host,misc}.rs` - one group per former `src/routes/*.ts` |
| Pure helpers | `parse/` (virsh/XML/`ls`/`qemu-img` parsers, TOTP, SSH key parsing, cloud-init YAML builders, UA parsing, local dates) - no I/O, heavily unit-tested |

## Request flow

1. `http::entry` receives every request (axum fallback), adds `nosniff`/`Referrer-Policy`, and routes static paths: `/` (index with version-stamped assets), `/js/*` (from `dist/js`), `/css`, `/xterm`, `/spice`, `/console` (noVNC), `/docs`, `/health`, `/r/<token>` (short recovery links).
2. WebSocket paths (`/websockify`, `/ws/serial`, `/ws/stats`, `/ws/live`) authenticate with a ticket minted by an authenticated POST (browsers cannot send headers on a WebSocket). Serial/stats/live tickets are single-use and taken atomically; console tokens live 90 s and allow reconnects.
3. `/api/*` goes through `handle_api`:
   - public endpoints first (OpenAPI document, login / set-password / reset, onboarding, avatars by opaque id);
   - then `auth::is_authorized` (bearer = API key, extra `role:key`, or a session), with the IP ban checked before anything else;
   - role rules: `reader` = GET only, `user` = own VMs only (creation, ISOs, networks and host stats refused at the gateway, per-VM ownership enforced in each route);
   - API-key requests need `X-TOTP` when TOTP is enabled (sessions proved it at login);
   - the hypervisor is resolved from `?hv=` (global routes ignore it) and passed explicitly in `Ctx` - there is no "current hypervisor" global, so background work can never silently fall back to the default node.
4. Route groups are tried in order; each returns `Ok(None)` for paths it does not own, `Ok(Some(response))` or an `ApiError` (status + message).

## Background tasks

Started from `main.rs` on the tokio runtime:

- **housekeeping** (every 60 s): expired tickets, sessions, rate-limit tables, account tokens;
- **metrics recorder** (`STATS_INTERVAL_MS`): one `virsh domstats` per node, never overlapping, hourly retention purge;
- **scheduler** (local time, DST-aware): start/shutdown/reboot/snapshot/backup per VM, expirations;
- **SSH serial proxy** when `SERIAL_SSH_PORT` > 0 (russh, `mlkem768x25519-sha256` offered first);
- one-shot VM-name backfill for domains created outside the panel.

Every spawned command has a timeout and is killed on drop, so a dead node cannot pile up processes or hang requests.

## State

| File | Content | Notes |
|---|---|---|
| `users.db` | accounts, sessions (sha256 of the bearer), single-use tokens (sha256), SSH keys, nodes, VM owners/quotas/meta/names, pending setups | WAL, `busy_timeout` 5 s, additive migrations in one transaction |
| `stats.db` | `samples` (per VM), `host_net` (per interface) | optional (`STATS_DB_FILE`) |
| `schedules.json` | per node → per VM → entries | a corrupt file is never overwritten |
| `audit.jsonl` | one JSON object per action | 5 MB rotation to `.old` |
| `ssh/` | node keys, `known_hosts`, serial proxy host key | never in the database |

The schemas are those of KisaVM 1.x: a 1.x data directory works unchanged (the e2e suites even seed their databases with the 1.x TypeScript code kept in `tests/support/`).

## Frontend

`public/ts` is plain TypeScript with ES modules: a hash router, one module per view, an `api()` helper that adds the bearer and `?hv=`, and live updates over `/ws/live`. `scripts/build-front.ts` transpiles each file to `dist/js/<same path>.js` with `Bun.Transpiler` (no bundling, imports untouched). `index.html` is served with the app version stamped into asset URLs and a `<meta name="app-version">`, which the panel compares with `/health` to detect a stale cached shell.

## Tests

| Layer | Where | Run |
|---|---|---|
| Unit (server) | `#[cfg(test)]` in every module: parsers, auth, rate limiting, tickets, DB (in-memory and migration tests), routes via `Ctx`, mail building, SSRF guard, scheduler, WebSocket bridge | `cd server && cargo test` |
| Unit (frontend) | `public/ts/*.test.ts` | `bun run test:front` |
| End-to-end | `tests/e2e-*.ts`: start the real binary with fake `virsh`/`genisoimage` in `PATH`, then drive the HTTP API, WebSockets and the SSH proxy (real SSH client) | `bun run test:e2e` |
| Static | `tsc --noEmit`, i18n parity, `cargo clippy` | `bun run typecheck`, `bun run check:i18n` |

`tests/run-all.ts` chains all of them for the round-the-clock test timer and mails on failure.
