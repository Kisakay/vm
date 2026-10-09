# vm: simple libvirt VM manager

Backend **Bun** that wraps `virsh` + vanilla frontend (zero npm dependencies).
Auth with a **single API key** (`vm_` + 256 random bits), compared in constant time,
with anti brute-force rate limiting. Bash `vm` CLI for the terminal.

```
vm/
├── server.ts        # Bun backend (API + serves the frontend)
├── genkey.ts        # generates the API key
├── public/index.html# frontend (login + dashboard)
├── vm               # CLI bash (virsh direct + helper API)
└── package.json      # (the NixOS module lives in nixos-config: modules/services/vm-manager.nix)
```

## Quick start (dev)

```bash
bun run genkey          # writes ./data/api.key (chmod 600), prints the key
bun run server.ts       # listens on http://127.0.0.1:13501
```

Open http://127.0.0.1:13501, paste the key. It stays in `sessionStorage`
(tab only, never in the URL).

## NixOS deployment (server)

```bash
# 1. clone into /srv/vm
sudo git clone git@127.0.0.1:k/vm.git /srv/vm
sudo chown -R root:root /srv/vm   # the service runs as root (virsh/disk access)

# 2. generate the prod API key (chmod 600, never in git)
sudo mkdir -p /var/lib/vm-manager
sudo bun /srv/vm/genkey.ts --print   # prints a key, store it wherever you like
echo '<key>' | sudo tee /var/lib/vm-manager/api.key >/dev/null
sudo chmod 600 /var/lib/vm-manager/api.key

# 3. enable the module (already wired in hosts/nixos/default.nix)
sudo nixos-rebuild switch
```

The `vm-manager` service listens on `127.0.0.1:13501`.

## Security

- Key = `vm_` + 64 hex characters drawn from `crypto.randomBytes(32)` (256 bits).
- The server **refuses to start** without a key (`VM_API_KEY` or `VM_API_KEY_FILE`).
- Constant-time comparison on a SHA-256 hash (no length leak),
  uniform `401` response, 10 failures/min/IP → 5 min ban (`429`).
- Key never logged, never in a URL: `Authorization: Bearer …` header only.
- Key files in `600`, gitignored (`data/`, `*.key`).
- Hardened systemd service (`NoNewPrivileges`, `ProtectSystem=strict`, …), listens
  on localhost only; public exposure only behind a reverse proxy
  with TLS + IP restrictions.
- Rotation: `bun run genkey --force` (or new prod file), `systemctl restart vm-manager`.

## API (all under `/api`, header `Authorization: Bearer <key>` required)

| Method | Route | Usage |
|---|---|---|
| GET | `/api/vms` | list + state, CPU, RAM |
| GET | `/api/isos` | ISOs detected on the server |
| GET | `/api/auth/verify` | tests your key |
| POST | `/api/vms` | `{name, iso, diskSize:"40G", memory:"4G", cpu:2}` |
| POST | `/api/vms/:name/action` | `{action: start\|shutdown\|reboot\|destroy\|suspend\|resume\|autostart\|noautostart}` |
| POST | `/api/vms/:name/config` | `{cpu?, memory?}` (applied at next boot) |
| DELETE | `/api/vms/:name?deleteStorage=true` | destroy + undefine + disk |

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

## VM prerequisites

`virsh`, `qemu-img`, `virt-install` (the NixOS module installs them + enables
`virtualisation.libvirtd`). The service user accesses the libvirt socket;
`set cpu/mem` takes effect at the next boot ( `--config` ).
