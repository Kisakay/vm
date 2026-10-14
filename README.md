<p align="center">
  <img src="docs/assets/logo.png" alt="KisaVM" width="420" />
</p>

<h1 align="center">KisaVM</h1>

<p align="center">
  <b>The Pterodactyl / Pelican for VMs.</b><br />
  Multi-host dashboard for <b>QEMU/KVM + libvirt</b> - like Cockpit Machines, but built to be exposed to everyone: users, quotas, web consoles, live metrics.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL_v3-blue.svg" alt="AGPL-3.0 License" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-1.4.10-blueviolet.svg" alt="Version" /></a>
  <img src="https://img.shields.io/badge/runtime-Bun-black?logo=bun" alt="Bun" />
  <a href="nixos/module.nix"><img src="https://img.shields.io/badge/NixOS-module-5277C3?logo=nixos&logoColor=white" alt="NixOS module" /></a>
  <img src="https://img.shields.io/badge/hypervisor-QEMU_KVM-red" alt="QEMU/KVM" />
  <img src="https://img.shields.io/badge/libvirt-virsh-orange.svg" alt="libvirt" />
  <img src="https://img.shields.io/badge/typecheck-strict-passing-brightgreen.svg" alt="strict typecheck" />
  <img src="https://img.shields.io/badge/i18n-FR_EN-lightgrey.svg" alt="FR/EN" />
</p>

<p align="center">
</p>

> `vm/` in the tree is the historical binary/CLI name. The product is called **KisaVM** (`vm-manager` for systemd/NixOS).

---

## Table of contents

- [Vision](#vision)
- [Features](#features)
- [Quick start](#quick-start)
- [1. Prepare the host (hypervisor)](#1-prepare-the-host-hypervisor)
- [2. Configure the panel](#2-configure-the-panel)
- [3. NixOS deployment (bundled module)](#3-nixos-deployment-bundled-module)
- [Security](#security)
- [API](#api)
- [CLI `vm`](#cli-vm)
- [Development](#development)
- [Roadmap](#roadmap)
- [License](#license)

---

## Vision

Cockpit Machines manages **your** server. Proxmox virtualizes a cluster. Pelican/Pterodactyl exposes **game servers to users**.

**KisaVM is Pelican, but for QEMU/KVM virtual machines.**

| Need | Cockpit | Proxmox | Pelican | **KisaVM** |
|---|---|---|---|---|
| Create / start / resize QEMU/KVM VMs | ✅ local | ✅ | ❌ (containers/games) | ✅ |
| Multi-hypervisor (`?hv=`) from a single panel | ❌ | ✅ cluster | ✅ nodes | ✅ |
| User accounts + quotas + assigned VMs | ❌ | ✅ (heavy) | ✅ subusers | ✅ simple |
| Web consoles (VNC / SPICE / serial over SSH) + view-only links | partial | ✅ | ✅ console | ✅ all 3 |
| Live metrics + SQLite history, ISOs, backups, snapshots, scheduling | ❌ | ✅ | ❌ | ✅ |
| 100% local, zero bundler/CDN, Bun backend wrapping `virsh` | ❌ | ❌ | ❌ | ✅ |

Stack: **Bun** backend (wraps `virsh` / `virt-install` / `qemu-img`, local or `qemu+ssh://`), **vanilla TS** frontend (transpiled on the fly, zero npm dependencies, zero CDN), **SQLite** data (metrics, users), **JSONL** audit log.

```
.
├── server.ts         # backend entrypoint (boot → src/app.ts)
├── src/              # backend by domain (ESM, zero cycles)
│   ├── app.ts        # API gate, dispatcher, HTTP/WS, boot()
│   ├── config.ts     # env + constants · types.ts · respond.ts
│   ├── hv.ts         # hypervisor registry + selection/request
│   ├── hv-mgmt.ts    # node management · probe.ts · exec.ts (virsh/SSH)
│   ├── store.ts      # database access + VM identities
│   ├── apikey.ts     # API keys + TOTP · ratelimit.ts · sessions.ts
│   ├── onboarding.ts # first boot · accounts-public.ts
│   ├── audit.ts      # log + webhooks · mailer.ts · avatars.ts
│   ├── vms.ts        # VM domain · storage.ts · cloud.ts · host.ts
│   ├── jobs.ts       # jobs + downloads · metrics.ts · scheduler.ts
│   ├── static.ts     # files + frontend transpile · ws.ts (tickets + WS)
│   └── routes/       # hypervisors, auth, users, self, misc, vms, isos, networks, host
├── nixos/module.nix  # NixOS module services.vm-manager (declarative)
├── public/           # frontend: index.html + css/ + ts/ (views, FR/EN i18n)
├── vm                # bash CLI (direct virsh + API helper)
├── docs/assets/      # logo.png
├── lib.ts / test.ts  # pure virsh parsers + fixtures
└── genkey.ts         # generates the API key (vm_ + 256 bits)
```

---

## Features

- **Dashboard**: sidebar, hypervisor switcher, ⌘K palette, light/dark themes, FR/EN.
- **Machines**: creation wizard (`virt-install`), power actions (start/shutdown/reboot/suspend/resume), CPU/RAM applied on next boot, autostart, `dumpxml` / `define` XML, delete with storage.
- **Consoles**: built-in noVNC (VNC) + spice-html5 (SPICE), single-use ephemeral tokens (90 s), in-house WebSocket→VNC bridge (no separate websockify), view-only links, **serial console over SSH proxy** (`ssh <vm-uuid>@host -p 2222`, auth = public key of the assigned account).
- **Metrics**: `domstats`/`dommemstat` sampled every 2 s (CPU, RAM, net rx/tx, block rd/wr), dependency-free SVG graphs, SQLite history (Live / 1h / 24h / 7d), host stats (CPU/RAM/pool/uptime) + thin-provisioning alert.
- **Snapshots / Backups**: disk-only or disk+RAM snapshots, revert/delete; qcow2 backups with rotation and restore (stopped VM, tracked jobs); tracked live migration.
- **ISOs**: remote listing over SSH, streamed upload (409 if it exists), direct download from official mirrors (anti-SSRF allowlist) with progress.
- **Networks**: list, start/stop/autostart, NAT creation.
- **Multi-hypervisor**: `HYPERVISORS='[{name,uri,ssh,pool}]'`, `?hv=<name>` on bound routes, metrics/scheduler/audit isolated per hv.
- **Accounts**: email+password (12+ chars, `Bun.password`), email invite + reset (in-house SMTP client ssl/starttls/off, best-effort), opt-in TOTP, 12 h sessions, `admin` / `reader` (keys) / `user` (assigned VMs + backup quota) roles, 2 login modes (API key / account).
- **Cross-cutting**: JSONL audit + dedicated view, webhooks, HH:MM + days scheduling, cloud-init (hostname/users/ssh-keys), avatars, `vm` CLI.

---

## Quick start

Requirements: **Bun**, plus a prepared host (see next section).

```bash
bun run genkey        # writes ./data/api.key (chmod 600), prints the vm_... key
bun run server.ts     # listens on http://127.0.0.1:13501
```

Open `http://127.0.0.1:13501` and paste the key (kept in `sessionStorage`, never in the URL). `/health` exposes `{mode, host}`.

Remote daemon (hypervisor on `192.168.50.10`) - everything goes through the libvirt URI:

```bash
export VM_API_KEY="$(cat ./data/api.key)"
export LIBVIRT_URI="qemu+ssh://root@192.168.50.10/system"
export REMOTE_SSH="root@192.168.50.10"
export SSH_KEY_FILE="$HOME/.ssh/id_hv"
export SSH_KNOWN_HOSTS_FILE="$HOME/.ssh/known_hosts_hv"
# one time: ssh-keyscan -t ed25519 192.168.50.10 >> ~/.ssh/known_hosts_hv
bun run server.ts
```

> In remote mode, the ISO must already exist **on the hypervisor** (remote path in the form).

---

## 1. Prepare the host (hypervisor)

The panel only drives libvirt. The host must provide **KVM + libvirtd + pools + networking**. Two cases: panel and hypervisor on the same machine (local), or off-box panel (remote over SSH).

### 1.1. Check virtualization

```bash
egrep -c '(vmx|svm)' /proc/cpuinfo   # > 0, otherwise enable VT-x / AMD-V in BIOS
ls -l /dev/kvm                        # must exist
```

### 1.2. Debian / Ubuntu host (hypervisor)

```bash
sudo apt install -y qemu-kvm libvirt-daemon-system libvirt-clients virtinst \
  qemu-utils dnsmasq ebtables
sudo systemctl enable --now libvirtd
sudo adduser "$USER" libvirt libvirt-qemu   # re-login afterwards
sudo adduser vm-manager libvirt kvm          # if the panel runs on the host
```

Pools and directories (the panel uses `default`, `/var/lib/libvirt/isos`, `/var/lib/libvirt/backups`):

```bash
sudo mkdir -p /var/lib/libvirt/isos /var/lib/libvirt/backups
sudo chown -R root:kvm /var/lib/libvirt/isos /var/lib/libvirt/backups
sudo chmod 775 /var/lib/libvirt/isos /var/lib/libvirt/backups
virsh pool-list --all
virsh pool-info default
virsh pool-start default 2>/dev/null || true
virsh pool-autostart default
```

Default NAT network:

```bash
virsh net-list --all
virsh net-start default 2>/dev/null || true
virsh net-autostart default
```

Checklist:

```bash
virsh list --all
virsh pool-list --all
virsh net-list --all
virt-install --version && qemu-img --version
```

### 1.3. NixOS host (hypervisor)

```nix
virtualisation.libvirtd.enable = true;
virtualisation.libvirtd.qemu.package = pkgs.qemu_kvm;
environment.systemPackages = [ pkgs.libvirt pkgs.virtinst pkgs.qemu_kvm ];
users.users.myuser.extraGroups = [ "libvirtd" "kvm" ];
systemd.tmpfiles.rules = [
  "d /var/lib/libvirt/isos 0755 root root -"
  "d /var/lib/libvirt/backups 0755 root root -"
];
```

The [bundled module](#3-nixos-deployment-bundled-module) already does all of this when `manageLibvirtd = true` (default).

### 1.4. Remote mode (panel != hypervisor)

1. On the panel, generate a dedicated key (never your personal key):
   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/id_hv -C "kisavm-panel"
   ssh-keyscan -t ed25519 192.168.50.10 >> ~/.ssh/known_hosts_hv
   ssh -i ~/.ssh/id_hv -o UserKnownHostsFile=~/.ssh/known_hosts_hv root@192.168.50.10 'virsh list --all'
   ```
2. On the hypervisor, add `id_hv.pub` to the remote user's `authorized_keys`.
3. Export `LIBVIRT_URI=qemu+ssh://root@192.168.50.10/system`, `REMOTE_SSH=root@192.168.50.10`, `SSH_KEY_FILE`, `SSH_KNOWN_HOSTS_FILE` (the NixOS module does this plus a per-host SSH `Match`).
4. End-to-end test: `LIBVIRT_URI=… virsh list --all`, then `/health` should report `mode: remote`.

### 1.5. Network / firewall notes

- VNC console of VMs created here: `--graphics vnc,listen=…` (`VNC_LISTEN`, `0.0.0.0` remote, `127.0.0.1` local), **with no password** → restrict the hypervisor's **5900+** ports to the KisaVM server only (firewall: allow only it). Old SPICE VMs show a notice: recreate them as VNC for the web console.
- Serial SSH proxy (`SERIAL_SSH_PORT`, e.g. 2222): the only port to expose to the WAN if you want `ssh <uuid>@panel`.
- The panel itself listens on localhost → only expose it publicly behind a TLS reverse proxy with IP restrictions.

---

## 2. Configure the panel

### Variables

| Var | Default | Role |
|---|---|---|
| `PORT` / `HOST` | `13501` / `127.0.0.1` | listen address (localhost behind reverse proxy) |
| `VM_API_KEY` / `VM_API_KEY_FILE` | - / `./data/api.key` | `vm_`+64 hex key (256 bits). **Refuses to boot without it** |
| `LIBVIRT_URI` | empty = local | e.g. `qemu+ssh://root@192.168.50.10/system` |
| `REMOTE_SSH` | empty | `user@host` for remote ISO listing |
| `LIBVIRT_POOL` | `default` | storage pool |
| `HYPERVISORS` | empty | JSON `[{name,uri,ssh,pool}]` (multi-node, `?hv=`) |
| `SSH_KEY_FILE` / `SSH_KNOWN_HOSTS_FILE` | empty | injected into the URI (`?keyfile=`, `?known_hosts=`) + `ssh -i/-o` |
| `LIBVIRT_KNOWN_HOSTS_VERIFY` | `normal` | `normal` (safe) or `ignore` (TOFU, logged warning) |
| `REMOTE_ISO_DIRS` / `IMAGE_DIR` / `ISO_DIR` | `/var/lib/libvirt/isos,…` / `/var/lib/libvirt/images` | ISO folders (remote vs local) |
| `VNC_LISTEN` | `127.0.0.1` local, `0.0.0.0` remote | graphics listen of created VMs |
| `NOVNC_DIR` / `CONSOLE_URL_BASE` / `APP_URL` | empty | noVNC statics, public URL base, mail links |
| `BACKUP_DIR` / `BACKUP_KEEP` | `/var/lib/libvirt/backups` / `3` | qcow2 backups + rotation |
| `POOL_ALERT_PCT` | `90` | thin-provisioning threshold (banner) |
| `STATS_DB_FILE` / `STATS_INTERVAL_MS` / `STATS_RETENTION_DAYS` | empty / `10000` / `7` | SQLite metrics history |
| `USERS_DB_FILE` | `./data/users.db` | email+password accounts |
| `AUDIT_FILE` / `SCHEDULE_FILE` / `AVATAR_DIR` | empty / `./data/schedules.json` | JSONL audit, scheduler, avatars |
| `API_KEYS_FILE` / `TOTP_FILE` | empty | extra `role:key` entries, admin TOTP secret |
| `WEBHOOK_URL` / `MIGRATE_DEST` | empty | best-effort POST per action, live migration target |
| `FETCH_ALLOW_HOSTS` | Debian/Ubuntu/Rocky/Alma/Fedora/Arch… | anti-SSRF allowlist for ISO fetch |
| `SERIAL_SSH_PORT` / `SERIAL_SSH_HOST` / `SERIAL_SSH_HOST_KEY_FILE` / `SERIAL_SSH_PUBLIC` | `0` (off) | SSH → serial proxy (`ssh <vm-uuid>@host`) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` / `SMTP_TLS` | empty | invite/reset relay (`ssl` 465 / `starttls` 587 / `off` 25) |

### Multi-hypervisor

```bash
export HYPERVISORS='[
  {"name":"hv1","uri":"qemu+ssh://root@192.168.50.10/system","ssh":"root@192.168.50.10","pool":"default"},
  {"name":"hv2","uri":"qemu+ssh://root@192.168.50.11/system","ssh":"root@192.168.50.11","pool":"ssd"}
]'
```

`?hv=<name>` on every bound route (400 if unknown). Without `HYPERVISORS`, falls back to `LIBVIRT_URI`/`REMOTE_SSH`/`LIBVIRT_POOL` (`default` entry). The frontend shows a persisted sidebar switcher when there are several.

---

## 3. NixOS deployment (bundled module)

Module: **`nixos/module.nix`** → `services.vm-manager` option (100% declarative, runs from the store, 600 secrets outside the store generated on activation).

```nix
# flake.nix: inputs.kisavm.url = "github:…/kisavm";
{ config, inputs, ... }:
{
  imports = [ inputs.kisavm.nixosModules.default ];

  services.vm-manager = {
    enable = true;
    package = inputs.kisavm;            # src = checkout (server.ts + public/ + vm + genkey.ts)
    appUrl = "https://vm.example.com";
    manageLibvirtd = false;             # true when panel + hypervisor share the same machine

    hypervisors = [
      { name = "hv1"; uri = "qemu+ssh://root@192.168.50.10/system"; ssh = "root@192.168.50.10"; pool = "default"; }
    ];

    smtp = {
      host = "mail.example.com"; port = 587;
      user = "vm-manager"; passwordFile = "/run/secrets/smtp-pass";  # contains SMTP_PASS
      from = "vm-manager <noreply@example.com>"; tls = "starttls";
    };
    serialSsh = { port = 2222; publicEndpoint = "vm-ssh.example.com:2222"; };
    extraEnv.POOL_ALERT_PCT = "90";
  };

  services.nginx.virtualHosts."vm.example.com" = {
    forceSSL = true; enableACME = true;
    locations."/".proxyPass = "http://127.0.0.1:13501";
  };
}
```

First secrets (generated on activation when missing):

```bash
nix flake update kisavm   # track latest commits
sudo nixos-rebuild switch --flake .#host
sudo cat /var/lib/vm-manager/api.key            # key for the frontend
sudo cat /var/lib/vm-manager/ssh/id_hv.pub      # add to every hypervisor's authorized_keys
```

Key options: `package`, `user`, `dataDir`, `host`/`port`, `appUrl`, `hypervisors`, `libvirtPool`, `isoDirs`, `backupDir`/`backupKeep`, `manageLibvirtd`, `serialSsh`, `smtp`, `apiKeyFile` (pre-provisioned sops/agenix), `extraEnv`, `openFirewallForSerialSsh`. Hardened systemd service (`NoNewPrivileges`, `ProtectSystem=strict`, `UMask=0077`), localhost listener, system-wide `vm` command.

---

## Security

- Key = `vm_` + 64 hex chars from `crypto.randomBytes(32)` (256 bits). Refuses to boot without a key.
- Constant-time comparison on SHA-256 hash, uniform `401`, 10 failures/min/IP → 5 min ban (`429`). Edge + app rate limits.
- Key never logged, never in URL: `Authorization: Bearer …` header only (+ `X-TOTP` when TOTP is on). `600` key files, gitignored, never in the Nix store.
- Roles: `reader` = GET only (403 otherwise); `user` scoped to owned VMs (403 otherwise, backend choke-point).
- Hypervisor link: `known_hosts` verified by default; `ignore` = TOFU + explicit warning.
- Passwordless VNC console by libvirt design → restrict 5900+ firewall to the panel; `passwd` detected in XML and cleaned on console open + stripped on import.
- Rotation: `bun run genkey --force` (or a new file), `systemctl restart vm-manager`.

---

## API

`Authorization: Bearer <key>` header required (`X-TOTP` when TOTP is active). `?hv=<name>` on bound routes (400 if unknown). Except: `/api/auth/*`, `/api/hypervisors`, `/api/audit`, `/api/jobs/*`, `/api/users*` (global).

| Method | Route | Usage |
|---|---|---|
| GET | `/api/hypervisors` | `[{name, host, remote, pool}]` |
| GET | `/api/vms` | list + state, CPU, RAM, OS, graphics (+ `owner`/`quota` as admin) |
| GET | `/api/isos` | ISOs `{path, size}` on the hypervisor |
| POST | `/api/isos/upload` | octet-stream + `X-Filename` (streamed, 409 if exists) |
| POST | `/api/isos/fetch` | `{url, filename?}` (allowlist) |
| GET | `/api/isos/downloads` | in-progress downloads |
| GET | `/api/auth/verify` | test your key → `{role}` |
| POST | `/api/auth/login` | `{totp?}` → 12 h session |
| DELETE | `/api/auth/session` | revoke current session |
| GET | `/api/host/stats` | hypervisor CPU/RAM/pool/network/uptime |
| GET | `/api/networks` | networks (+ POST create, POST `:net/:action`) |
| GET | `/api/audit?limit=` | server log (admin) |
| GET | `/api/jobs/:id` | backup/migration tracking |
| POST | `/api/vms` | `{name, iso, diskSize:"40G", memory:"4G", cpu:2, owner?, backupQuota?}` |
| POST | `/api/vms/define` | `{xml}` - adopt existing XML |
| POST | `/api/vms/:name/action` | `{action: start\|shutdown\|reboot\|destroy\|suspend\|resume\|autostart\|noautostart}` |
| POST | `/api/vms/:name/config` | `{cpu?, memory?}` (next boot) |
| GET | `/api/vms/:name/stats` | instant counters |
| GET | `/api/vms/:name/history?range=` | `live\|1h\|24h\|7d` (sqlite) |
| POST | `/api/vms/:name/stats-ticket` | ticket for `/ws/stats` |
| POST | `/api/vms/:name/console` | `{viewOnly?}` → noVNC/SPICE URL + token |
| GET/POST | `/api/vms/:name/snapshots` | list / create `{name, diskOnly?}` |
| POST | `/api/vms/:name/snapshots/:s/revert` | restore |
| DELETE | `/api/vms/:name/snapshots/:s` | delete |
| GET/POST | `/api/vms/:name/backups` | list / run (stopped VM, rotation) |
| POST | `/api/vms/:name/backups/:f/restore` | restore (stopped VM) |
| DELETE | `/api/vms/:name/backups/:f` | delete |
| PUT | `/api/vms/:name/quota` | backup quota (admin) |
| GET/PUT | `/api/vms/:name/schedule` | HH:MM + days scheduling |
| POST | `/api/vms/:name/migrate` | `{dest?}` → live job |
| GET | `/api/vms/:name/xml` | raw dumpxml |
| DELETE | `/api/vms/:name?deleteStorage=true` | destroy + undefine + disk |

Accounts (admin): `PUT /api/users/:id/vms {vms:[{vm, quota?}]}` (desired state), `POST /api/users/:id/enable`, `DELETE` = disable + revoke sessions.

---

## CLI `vm`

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

> In remote mode, use the frontend or `vm api …` (direct virsh only sees the local daemon).

---

## Development

```bash
bun run test          # virsh parsers + frontend (charts, isos, ui, theme, qr)
bun run typecheck     # strict tsc - must stay green (src/ + root + public/ts)
bun run sprite        # regenerate the Lucide sprite (scripts/sprite.ts)
```

Zero bundler, zero CDN: `/js/*.js` ← `public/ts/*.ts` transpiled on the fly by Bun, CSS served as-is, inlined icons.

---

## Roadmap

Mirror of `#/roadmap` (FR/EN). Available: full panel, live graphs + history, VNC+SPICE+serial SSH, snapshots/backups/migration, ISO upload/fetch, XML import/export, networks, scheduling, TOTP, roles+quotas, audit+webhooks, SMTP, i18n. Next: advanced cloud-init, scheduled backups/snapshots, S3/rsync offsite export, hot blockresize, vTPM/Secure Boot, CPU pinning/NUMA, USB passthrough, memory balloon, image marketplace, OIDC/WebAuthn, PCI passthrough, threshold alerts, templates, OpenAPI, ARM, HA, cost tracking.

---

## License

[AGPL-3.0](LICENSE) - if you expose a modified KisaVM over the network, you must publish your sources (§13).
