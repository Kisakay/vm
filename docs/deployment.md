# Deployment

## Manual run

Requirements: the `kisavm` binary (`cargo build --release` in `server/`, or `nix build` - the panel is embedded, nothing else to copy) plus a prepared host (see [host-setup](host-setup.md)). Runtime tools on the panel host: `virsh`, `ssh`, `qemu-img`, `script` (util-linux, serial console), `genisoimage` (cloud-init seeds), `aria2c` (torrent ISOs only).

```bash
kisavm genkey ./data/api.key   # chmod 600, refuses to overwrite; prints the vm_... key
kisavm serve                   # listens on http://127.0.0.1:13501
```

Open `http://127.0.0.1:13501`: the first visit runs the onboarding (admin account, then hypervisor). The API key is for scripts and the `vm` CLI (`Authorization: Bearer …`). `/health` exposes `{version, mode, hypervisors, console, totpRequired, serialSsh}`.

The panel (HTML, CSS, compiled JS, xterm.js, SPICE client) is embedded in the binary; only noVNC is read from `NOVNC_DIR`.

Remote hypervisor:

```bash
export VM_API_KEY="$(cat ./data/api.key)"
export LIBVIRT_URI="qemu+ssh://root@192.168.50.10/system"
export REMOTE_SSH="root@192.168.50.10"
export SSH_KEY_FILE="$HOME/.ssh/id_hv"
export SSH_KNOWN_HOSTS_FILE="$HOME/.ssh/known_hosts_hv"
kisavm serve
```

Multi-hypervisor (single panel, several daemons, `?hv=<name>` per request):

```bash
export HYPERVISORS='[
  {"name":"hv1","uri":"qemu+ssh://root@192.168.50.10/system","ssh":"root@192.168.50.10","pool":"default"},
  {"name":"hv2","uri":"qemu+ssh://root@192.168.50.11/system","ssh":"root@192.168.50.11","pool":"ssd"}
]'
```

Without `HYPERVISORS`, the panel falls back to `LIBVIRT_URI` / `REMOTE_SSH` / `LIBVIRT_POOL`.

<details>
<summary>Full environment reference</summary>

| Var | Default | Role |
|---|---|---|
| `PORT` / `HOST` | `13501` / `127.0.0.1` | listen address (localhost behind reverse proxy) |
| `VM_API_KEY` / `VM_API_KEY_FILE` | - / `./data/api.key` | `vm_`+64 hex key (256 bits). Refuses to boot without it |
| `LIBVIRT_URI` | empty = local | e.g. `qemu+ssh://root@192.168.50.10/system` |
| `REMOTE_SSH` | empty | `user@host` for remote ISO listing |
| `LIBVIRT_POOL` | `default` | storage pool |
| `HYPERVISORS` | empty | JSON `[{name,uri,ssh,pool}]` (multi-node, `?hv=`) |
| `SSH_KEY_FILE` / `SSH_KNOWN_HOSTS_FILE` | empty | injected into the URI (`?keyfile=`, `?known_hosts=`) + `ssh -i/-o` |
| `LIBVIRT_KNOWN_HOSTS_VERIFY` | `normal` | `normal` (safe) or `ignore` (TOFU, logged warning) |
| `REMOTE_ISO_DIRS` / `IMAGE_DIR` / `ISO_DIR` | `/var/lib/libvirt/isos,…` / `/var/lib/libvirt/images` | ISO folders (remote vs local) |
| `VNC_LISTEN` | `127.0.0.1` | graphics listen of created VMs (remote nodes are reached through `ssh -W`, no need to listen on the network) |
| `HOST_IFACE` | empty (auto-detect) | physical LAN interface of the hypervisor (preferred `primary` in host stats). Set it when the NIC name is unstable (USB adapter) |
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
| `INVITE_TTL_DAYS` / `RESET_TTL_HOURS` | `7` / `24` | validity of invite / reset links (single-use, hashed) |
| `SESSION_IDLE_HOURS` / `SESSION_MAX_DAYS` | `168` / `30` | account sessions: expire after this much inactivity (sliding), and at most this many days after login |
| `TRUSTED_PROXIES` | `1` | reverse-proxy hops whose `X-Forwarded-For` is trusted (only when the TCP peer is loopback/private); `0` = always use the socket address |
| `PUBLIC_DIR` / `JS_DIR` | empty (embedded) | development only: serve `public/` or compiled JS from disk instead of the embedded copy |
| `TEST_STATUS_FILE` | `/var/lib/kisavm/test-status.json` | output of the periodic test runner (`scripts/run-all.sh`) shown to admins |

Invalid numbers fall back to their default.

</details>

## NixOS module

Module: **`nixos/module.nix`** → `services.kisavm` (fully declarative, runs from the store, 600 secrets outside the store generated on activation).

```nix
# flake.nix: inputs.kisavm.url = "git+https://<forge>/<owner>/kisavm";
{ config, inputs, ... }:
{
  imports = [ inputs.kisavm.nixosModules.default ];   # package defaults to the flake build

  services.kisavm = {
    enable = true;
    appUrl = "https://vm.example.com";
    manageLibvirtd = false;   # true when panel + hypervisor share one machine

    hypervisors = [
      { name = "hv1"; uri = "qemu+ssh://root@192.168.50.10/system"; ssh = "root@192.168.50.10"; pool = "default"; }
    ];

    smtp = {
      host = "mail.example.com"; port = 587;
      user = "kisavm"; passwordFile = "/run/secrets/smtp-pass";
      from = "KisaVM <noreply@example.com>"; tls = "starttls";
    };
    serialSsh = { port = 2222; publicEndpoint = "vm-ssh.example.com:2222"; };
    extraEnv.POOL_ALERT_PCT = "90";
  };

  services.nginx.virtualHosts."vm.example.com" = {
    forceSSL = true; enableACME = true;
    locations."/" = {
      proxyPass = "http://127.0.0.1:13501";
      proxyWebsockets = true;   # consoles, serial terminal, live channel
      extraConfig = "client_max_body_size 0;";   # streamed ISO uploads
    };
  };
}
```

First secrets (generated on activation when missing):

```bash
nix flake update kisavm
sudo nixos-rebuild switch --flake .#host
sudo cat /var/lib/kisavm/api.key            # key for the frontend
sudo cat /var/lib/kisavm/ssh/id_hv.pub      # add to every hypervisor's authorized_keys
```

<details>
<summary>Module options</summary>

`package` (a built derivation - the flake default - or a source checkout, compiled with `nixos/package.nix`), `user`, `dataDir`, `host` / `port`, `appUrl`, `hypervisors`, `libvirtPool`, `isoDirs`, `backupDir` / `backupKeep`, `manageLibvirtd`, `serialSsh`, `smtp`, `apiKeyFile` (pre-provisioned sops/agenix), `extraEnv`, `openFirewallForSerialSsh`, `hostIface`. Hardened systemd service (`NoNewPrivileges`, `ProtectSystem=strict`, `UMask=0077`), localhost listener, system-wide `vm` command.

`hostIface` names the hypervisor's physical LAN interface. Set it when that NIC
is a USB adapter: the kernel renames it whenever it changes port (e.g.
`enp1s0u1` → `enp2s0u2`), and a VM whose `<interface>` still carries the old
name fails at start (`Unable to get index for interface <old>: No such
device`). Setting it enables `kisavm-iface-repair.service` (oneshot, before the
panel, at every boot and `nixos-rebuild switch`) and the `kisavm-iface-repair`
command. It rewrites a `dev=` only inside an `<interface>` (or a network
`<forward>`) whose device no longer exists on the host; running domains keep
their live NIC until their next boot.

</details>


## Security notes

- Key = `vm_` + 64 hex chars from the OS CSPRNG (256 bits). The server refuses to boot without one (or with one shorter than 32 chars).
- Constant-time comparison on SHA-256 hash, uniform `401`, 10 failures/min/IP → 5 min ban (`429`). The client IP comes from the socket, or from `X-Forwarded-For` only through `TRUSTED_PROXIES` hops of a local proxy, so the ban cannot be dodged with a forged header.
- TOTP codes (API key and accounts) are single-use: a code cannot be replayed within its 30 s window.
- Passwords: argon2id (existing bcrypt hashes are still accepted). Password, email or role changes revoke the account's other sessions.
- Serial SSH proxy: public-key auth with signature verification, access re-checked every 30 s (account active, key registered, VM still owned).
- Key never logged, never in URL: `Authorization: Bearer …` header only (+ `X-TOTP` when TOTP is on). `600` key files, gitignored, never in the Nix store.
- Roles: `reader` = GET only; `user` scoped to owned VMs (backend choke-point).
- Rotation: delete the key file, `kisavm genkey <file>`, then `systemctl restart kisavm` (on NixOS: remove `/var/lib/kisavm/api.key` and re-run `nixos-rebuild switch`).

