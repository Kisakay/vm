# vm: simple libvirt VM manager

Backend **Bun** that wraps `virsh` + vanilla frontend (zero npm dependencies).
Drives a **local or remote** daemon (`qemu+ssh://…`). Auth with a **single API key
** (`vm_` + 256 random bits), compared in constant time, with
anti brute-force rate limiting. Bash `vm` CLI for the terminal.

```
vm/
├── server.ts         # backend entry point (boot → src/app.ts)
├── src/              # backend split by domain (ESM, zero cycles)
│   ├── app.ts        # API gate, dispatcher, HTTP/WS server, boot()
│   ├── config.ts     # env + constants · types.ts · respond.ts
│   ├── hv.ts         # hypervisor registry + selection/request
│   ├── hv-mgmt.ts    # node management · probe.ts · exec.ts (virsh/SSH)
│   ├── store.ts      # database access + VM identities
│   ├── apikey.ts     # API keys + TOTP · ratelimit.ts · sessions.ts
│   ├── onboarding.ts # first start · accounts-public.ts (login/invite/reset)
│   ├── audit.ts      # journal + webhooks · mailer.ts · avatars.ts
│   ├── vms.ts        # VMs domain · storage.ts · cloud.ts · host.ts
│   ├── jobs.ts       # jobs + downloads · metrics.ts · scheduler.ts
│   ├── static.ts     # files + frontend transpile · ws.ts (tickets + WS loops)
│   └── routes/       # hypervisors, auth, users, self, misc, vms, isos, networks, host
├── lib.ts / test.ts  # pure virsh parsers + fixtures (bun run test)
├── genkey.ts         # generates the API key
├── public/
│   ├── index.html    # shell + inlined Lucide sprite + <script type=module>
│   ├── css/          # tokens, base, components, layout, views
│   ├── ts/           # modular TypeScript frontend (ESM, transpiled on the fly)
│   │   ├── app.ts, router.ts, nav.ts, store.ts, api.ts, ui.ts, charts.ts, stats.ts, actions.ts, auth.ts, palette.ts
│   │   ├── i18n/     # fr.ts, en.ts + index (language, formatting)
│   │   └── views/    # dashboard, machines, create, detail, isos, roadmap, settings
│   ├── spice/        # vendored SPICE client (spice-html5 + in-house console.html)
├── vm                # CLI bash (virsh direct + helper API)
├── scripts/sprite.ts # regenerates the Lucide sprite (bun run sprite)
├── tsconfig.json     # `bun run typecheck` (strict, zero errors required)
└── package.json      # (the NixOS module lives in nixos-config: modules/services/vm-manager.nix)
```

Zero bundler, zero CDN: the TS modules are transpiled on the fly by Bun
(`/js/*.js` ← `public/ts/*.ts`), the CSS is served as is, the icons are
inlined. `bunx tsc --noEmit -p tsconfig.json` covers `src/`, the root and the
frontend: it must stay green (strict + `bun-types`).

## Quick start (dev, local daemon)

```bash
bun run genkey          # writes ./data/api.key (chmod 600), prints the key
bun run server.ts       # listens on http://127.0.0.1:13501
```

## Remote daemon (e.g. hypervisor at 192.168.50.10)

The backend talks to the daemon through the libvirt URI. Everything goes through the URI:
`dominfo`, `start/shutdown`, `setvcpus/setmem`, volume creation
(`vol-create-as` on the pool), `virt-install --connect`, `undefine`.

```bash
export VM_API_KEY="$(cat ./data/api.key)"
export LIBVIRT_URI="qemu+ssh://root@192.168.50.10/system"
export REMOTE_SSH="root@192.168.50.10"   # disk/ISO host (ISO listing over SSH)
export SSH_KEY_FILE="$HOME/.ssh/id_hv"   # key to the hypervisor (passed to libvirt via ?keyfile=)
export SSH_KNOWN_HOSTS_FILE="$HOME/.ssh/known_hosts_hv"
# once: ssh-keyscan -t ed25519 192.168.50.10 >> ~/.ssh/known_hosts_hv
bun run server.ts
```

Vars :

| Var | Default | Role |
|---|---|---|
| `LIBVIRT_URI` | (empty = local) | libvirt URI, e.g. `qemu+ssh://root@192.168.50.10/system` |
| `REMOTE_SSH` | (empty) | `user@host` for the remote ISO listing |
| `LIBVIRT_POOL` | `default` | storage pool on the hypervisor |
| `SSH_KEY_FILE` | (empty) | SSH key → injected into the URI (`?keyfile=`) + `ssh -i` |
| `SSH_KNOWN_HOSTS_FILE` | (empty) | known_hosts → injected (`?known_hosts=`) + `ssh -o` |
| `LIBVIRT_KNOWN_HOSTS_VERIFY` | `normal` | `normal` (safe) or `ignore` (TOFU, logs a warning) |
| `REMOTE_ISO_DIRS` | `/var/lib/libvirt/isos,…` | ISO folders **on the hypervisor** |
| `IMAGE_DIR` / `ISO_DIR` | `/var/lib/libvirt/…` | **local** paths (local mode only) |

In remote mode, the ISO must already exist **on the hypervisor** (remote path
in the form). `/health` exposes `{mode, host}` to check the wiring.

## Multiple hypervisors (several virsh+ssh daemons)

```bash
export HYPERVISORS='[
  {"name":"hv1","uri":"qemu+ssh://root@192.168.50.10/system","ssh":"root@192.168.50.10","pool":"default"},
  {"name":"hv2","uri":"qemu+ssh://root@192.168.50.11/system","ssh":"root@192.168.50.11","pool":"ssd"}
]'
```

Each API request takes `?hv=<name>` (default: first in the list, 400 if
unknown). Without `HYPERVISORS`, 100% compatible fallback on
`LIBVIRT_URI`/`REMOTE_SSH`/`LIBVIRT_POOL` (`default` entry). The frontend
shows a selector in the sidebar as soon as there are several (choice
persisted); sqlite metrics, schedule and audit are partitioned by hv.
On the NixOS side: option `services.vm-manager.hypervisors` (same fields),
shared SSH key (to be placed on each host), keyscan + ssh `Match`
generated per host.

Open http://127.0.0.1:13501, paste the key. It stays in `sessionStorage`
(tab only, never in the URL).

## NixOS deployment (100% declarative, like `download`)

The `services.vm-manager` module (nixos-config) takes `src = inputs.vm-src`
(flake input to `k/vm`), runs from the store, **no clone in /srv**.
The API key and the SSH pair to the hypervisor are generated on the first
deployment (activation, 600 files outside the store):

```bash
nix flake update vm-src   # follow the latest commits of k/vm
maj                       # rebuild
sudo cat /var/lib/vm-manager/api.key            # key for the frontend
sudo cat /var/lib/vm-manager/ssh/id_hv.pub      # to add on the hypervisor
```

Then on the hypervisor (once): add the public key to the remote user's
`authorized_keys`. `known_hosts` is filled by keyscan
at activation.

The `vm-manager` service listens on `127.0.0.1:13501`. The `vm` command
is installed system-wide (direct virsh locally, `vm api …` through the API).

## Built-in noVNC console
Each VM **started with VNC** has a *noVNC Console* button (detail modal):
the backend generates an ephemeral token (single use, 90 s) and opens the
noVNC client served locally (`/console/`, no external resource). The
WebSocket→VNC tunnel (`/websockify/`) is built into the backend: no separate
websockify, no token on disk.

- VMs created here use `--graphics vnc,listen=…` (`VNC_LISTEN`,
  `0.0.0.0` when remote). Older SPICE ones show a message:
  recreate them with VNC for the console.
- VNC listens **without a password**: restrict ports 5900+ on
  the hypervisor (firewall: only allow the vm-manager server).
- `GET /api/vms/:name/stats` exposes `domstats`/`dommemstat` counters
  (CPU ns, balloon, net rx/tx, block rd/wr); the frontend samples
  every 2 s and draws the graphs in SVG (no lib).

## Security

- Key = `vm_` + 64 hex characters drawn from `crypto.randomBytes(32)` (256 bits).
- The server **refuses to start** without a key (`VM_API_KEY` or `VM_API_KEY_FILE`).
- Constant-time comparison on a SHA-256 hash (no length leak),
  uniform `401` response, 10 failures/min/IP → 5 min ban (`429`).
- Key never logged, never in a URL: `Authorization: Bearer …` header only.
- Key files in `600`, gitignored (`data/`, `*.key`), never in the Nix store.
- Hypervisor link: `known_hosts` verification by default (`normal`);
  `ignore` is possible but logs an explicit warning.
- Hardened systemd service (`NoNewPrivileges`, `ProtectSystem=strict`, …), listens
  on localhost only; public exposure only behind a reverse proxy
  with TLS + IP restrictions.
- Rotation: `bun run genkey --force` (or new prod file), `systemctl restart vm-manager`.

## API (header `Authorization: Bearer <key>` required; `X-TOTP` if TOTP is enabled)

All hypervisor-bound routes accept `?hv=<name>` (400 if
unknown). Except: `/api/auth/*`, `/api/hypervisors`, `/api/audit`,
`/api/jobs/*`, `/api/users*` (global).

| Method | Route | Usage |
|---|---|---|
| GET | `/api/hypervisors` | `[{name, host, remote, pool}]` |
| GET | `/api/vms` | list + state, CPU, RAM, OS, graphics |
| GET | `/api/isos` | ISOs `{path, size}` on the hypervisor |
| POST | `/api/isos/upload` | octet-stream + `X-Filename` (streamed, 409 if it exists) |
| POST | `/api/isos/fetch` | `{url, filename?}`; downloads from an official mirror (allowlist) |
| GET | `/api/isos/downloads` | progress of downloads in progress |
| GET | `/api/auth/verify` | tests your key → `{role}` |
| POST | `/api/auth/login` | `{totp?}` → 12h session (if TOTP enabled) |
| DELETE | `/api/auth/session` | revokes the current session |
| GET | `/api/host/stats` | hypervisor CPU/RAM/pool/network/uptime |
| GET | `/api/networks` | virtual networks (+ POST create, POST `:net/:action`) |
| GET | `/api/audit?limit=` | server log (admin) |
| GET | `/api/jobs/:id` | backup/migration tracking |
| POST | `/api/vms` | `{name, iso, diskSize:"40G", memory:"4G", cpu:2}` |
| POST | `/api/vms/define` | `{xml}`: adopt an existing XML |
| POST | `/api/vms/:name/action` | `{action: start\|shutdown\|…\|autostart\|noautostart}` |
| POST | `/api/vms/:name/config` | `{cpu?, memory?}` (next boot) |
| GET | `/api/vms/:name/stats` | instantaneous counters |
| GET | `/api/vms/:name/history?range=` | `live\|1h\|24h\|7d` (sqlite) |
| POST | `/api/vms/:name/stats-ticket` | ticket for `/ws/stats` |
| POST | `/api/vms/:name/console` | `{viewOnly?}` → noVNC/SPICE URL + token |
| GET/POST | `/api/vms/:name/snapshots` | list / creates `{name, diskOnly?}` |
| POST | `/api/vms/:name/snapshots/:s/revert` | restores |
| DELETE | `/api/vms/:name/snapshots/:s` | deletes |
| GET/POST | `/api/vms/:name/backups` | list / starts (VM off, rotation) |
| POST | `/api/vms/:name/backups/:f/restore` | restores (VM off) |
| DELETE | `/api/vms/:name/backups/:f` | deletes |
| GET/PUT | `/api/vms/:name/schedule` | schedule HH:MM + days |
| POST | `/api/vms/:name/migrate` | `{dest?}` → job live |
| GET | `/api/vms/:name/xml` | raw dumpxml |
| DELETE | `/api/vms/:name?deleteStorage=true` | destroy + undefine + disk |

Roles: `reader` = GET only (403 otherwise). TOTP: if `TOTP_FILE` is configured,
6-digit code at login → 12h session (no more TOTP afterwards).

## CLI

```bash
./vm list
./vm win10 start | ./vm win10 shutdown | ./vm win10 reboot
./vm win10 set cpu 2
./vm win10 set mem 4G
./vm create win10 /var/lib/libvirt/isos/win10.iso 140G 4G 2
./vm delete win10
./vm login <key>                          # for `vm api …`
./vm api GET /vms
./vm api POST /vms/win10/action '{"action":"start"}'
```

> In remote mode, use the frontend or `vm api …` (the CLI's direct virsh
> only sees the local daemon).

## VM prerequisites

- Local : `virsh`, `qemu-img`, `virt-install` + `virtualisation.libvirtd`.
- Remote: `virsh` + `virt-install` **locally** (clients), daemon + pool on
  the hypervisor. `set cpu/mem` takes effect at the next boot (`--config`).
