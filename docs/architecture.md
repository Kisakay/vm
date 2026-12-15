# Architecture

KisaVM 2.x is one Rust binary (`server/`, axum 0.8 + tokio) plus a TypeScript panel (`public/`) that `server/build.rs` compiles and embeds into that binary. The server never talks to libvirt through bindings: every hypervisor operation is a `virsh` (or `ssh`, `qemu-img`…) child process, locally or against `qemu+ssh://` URIs. That keeps the panel host free of libvirt daemons and lets one panel drive several nodes.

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
| Public IPs | `pubip.rs` (validation, internal address allocation, `virsh net-update`/`attach-device`, desired state pushed over SSH to `edge/kisavm-edge`), `routes/pubip.rs`, `db/pubip.rs` - see [public-ips.md](public-ips.md) |
| VMs | `vms.rs` (inventory, owner checks, pending setups), `storage.rs` (pools, backups, snapshots, per-VM disk-job lock), `cloud.rs` (cloud-init seeds, base images), `jobs.rs` (job table, SSRF-guarded downloads), `scheduler.rs` (scheduled actions, expirations) |
| Live | `ws.rs` (VNC/SPICE byte bridge, serial console, stats and live channels), `ssh_serial.rs` (built-in SSH server → serial console), `host.rs` (host stats) |
| Mail & misc | `smtp.rs` (lettre transport + templates), `mailer.rs`, `avatars.rs`, `audit.rs` (JSONL audit, webhooks, shared HTTP client), `openapi.rs` |
| Routes | `routes/{auth,users,self_,hypervisors,vms,isos,networks,host,misc}.rs` - one group per former `src/routes/*.ts` |
| Pure helpers | `parse/` (virsh/XML/`ls`/`qemu-img` parsers, TOTP, SSH key parsing, cloud-init YAML builders, UA parsing, local dates) - no I/O, heavily unit-tested |

## Request flow

1. `http::entry` receives every request (axum fallback), adds `nosniff`/`Referrer-Policy`, and routes static paths: `/` (index with version-stamped assets), `/js/*` (compiled panel), `/css`, `/xterm`, `/spice`, `/console` (noVNC), `/docs`, `/health`, `/r/<token>` (short recovery links).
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
- **SSH proxy** when `SERIAL_SSH_PORT` > 0 (russh, `mlkem768x25519-sha256` offered first): jump host to the guest's own sshd (`ssh -J`, `direct-tcpip` through `ssh -W` on the node) and serial console (`virsh console`);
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

The schemas are those of KisaVM 1.x: a 1.x data directory works unchanged (the integration tests seed their databases with a frozen copy of the 1.x schema, `server/tests/fixtures/users-1x.sql`).

## Frontend

The panel (v3, identity "Slate") is plain TypeScript with ES modules and no framework: `core/` (DOM builder `h()` that never uses `innerHTML`, signals, per-view cleanup scopes, hash router with guards, API client, live channel), `ui/` (component kit: segmented bargraphs, LEDs, dialogs with focus trap, forms…), `shell/` (rail, node switcher, ⌘K palette, auth screens) and `views/`. At build time, `server/build.rs` transpiles each file to `js/<same path>.js` with [oxc](https://oxc.rs) (types stripped, ES2022, no bundling, imports untouched; a TypeScript syntax error fails `cargo build`) and embeds it, with everything else under `public/`, through `include_bytes!` (`src/assets.rs`). `PUBLIC_DIR` / `JS_DIR` serve from disk instead, for styling sessions without rebuilding. `index.html` is served with the app version stamped into asset URLs and a `<meta name="app-version">`, which the panel compares with `/health` to detect a stale cached shell.

## Tests

| Layer | Where | Run |
|---|---|---|
| Unit (server) | `#[cfg(test)]` in every module: parsers, auth, rate limiting, tickets, DB (in-memory and migration tests), routes via `Ctx`, mail building, SSRF guard, scheduler, WebSocket bridge | `cd server && cargo test` |
| Integration | `server/tests/*.rs`: start the real binary with fake `virsh`/`qemu-img`/`ssh` (`tests/fakebin-*`) in `PATH` on a free port, then drive the HTTP API, WebSockets (consoles, serial) and the SSH proxy with a real SSH client (russh); `check_front.rs` checks that every i18n key used exists and that every module and DOM id the panel needs is served | `cd server && cargo test` |
| Unit (frontend) | `public/ts/*.test.ts` | `bun run test:front` |
| Static | `tsc --noEmit` on the panel, `cargo clippy` | `bun run typecheck` |

`scripts/run-all.sh` chains them for the round-the-clock test timer, writes `TEST_STATUS_FILE` (shown to admins) and mails failures through `kisavm send-mail`.
