# Changelog

## Unreleased

- **Raising a VM's vCPUs above its creation count failed** ("requested vcpus is greater than max allowable vcpus for the persistent domain: 14 > 12"): a VM created with N vCPUs has a libvirt maximum of N, and `POST /api/vms/:name/config` only ran `setvcpus --count`. It now moves the maximum first (`setvcpus --config --maximum`), as memory already did with `setmaxmem`; lowering works the same way.
- **Adding a node showed no SSH key to install**: KisaVM generates one SSH key per node added from the panel, but its public key was shown nowhere and only root could read it on the panel host, so the first check always failed with "Connection reset" / "failed authentication". The check dialog now shows the key with a copy button, the command to append it to `authorized_keys` and the NixOS option, until the node is trusted or whenever SSH fails. `GET /api/hypervisors/:id` and `POST /api/hypervisors/:id/test` return `publicKey`.
- **English-only panel**: the French locale and the language switch are removed. `GET /api/auth/scopes` now returns `label.en` / `description.en` only.
- **SSH command with the right guest user**: the VM page no longer says "replace root with your user". Each VM keeps its guest account (`vm_meta.ssh_user`, additive migration): filled with the cloud-init user at creation, set once by the owner or an admin on the VM page for an ISO install (*User on the VM*). The `ssh -J` command uses it (`root` until known). New `PUT /api/vms/{name}/ssh-user {sshUser}` (owner or admin, scope `vms:console`, `""` clears), `sshUser` in the VM list.
- **VM creation failed on nodes with a recent swtpm** (`swtpm_localca exit with status 1`, `string too long … maxsize=64`): virt-install adds an emulated TPM to every UEFI guest, and swtpm writes the libvirt VM id `<name>:<uuid>` as the CN of the EK certificate - 73 characters with KisaVM's uuid-named domains, over the X.509 limit of 64. Linux guests (cloud images, ISOs not named like Windows) are now created with `--tpm none`; Windows ISOs keep virt-install's TPM (the node's swtpm must cope with long ids). A failed virt-install no longer leaves a disk-less domain defined on the node (`virsh undefine --nvram` of the fresh uuid).
- **Reservations keep their network and public IP**: in the create wizard, *Let the owner install the system* no longer hides *Network*. On an edge network the public IP is chosen there too (required, *Public IP only* optional): it is assigned to the reservation at once (MAC, DHCP reservation, edge mapping), the owner installs with Internet through it and the setup recreates that NIC and rebinds the address - no assignment step afterwards. Cancelling/expiring releases it; a failure while reserving rolls everything back. Same storage as a reinstall (`vm_pending.reinstall_net`), no migration. `POST /api/vms` pending: `network`, `publicIp`, `dedicated` (admin). See [docs/public-ips.md](docs/public-ips.md#reserving-a-vm-with-its-public-ip-the-owner-installs).
- **RAM usage of VMs and containers was wrong** (always e.g. 10 GiB / 10 GiB). KVM: the tiles (`usedMemKiB` of the VM list, from `dominfo`, now replaced by one `domstats --list-running --balloon` per listing), the VM page and the history showed `balloon.current`, the RAM *allocated* to the VM, as if used. Now `balloon.available − balloon.usable` (the guest's MemTotal − MemAvailable, what `free` calls used), `available − unused` on older guests, else the host-side `balloon.rss` capped at the allocation. New VMs get `--memballoon …,stats.period=10`; running VMs that report no guest stats get `virsh dommemstat --period 10 --live --config` once (recorder or VM page). `memUsedKib` / `memFromGuest` added to the stats frame. LXC: Incus's `state.memory.usage` is the cgroup `memory.current`, page cache included, so any container reading files climbed to its limit; the page cache (`incus_memory_Cached_bytes` from `/1.0/metrics`, one extra `incus query` per listing, best effort) is now subtracted - the same figure as `free` inside the container. History recorded before this change keeps the old (allocated) values.
- **Real SSH to VMs through the SSH proxy**: the proxy on `SERIAL_SSH_PORT` is now also a jump host - `ssh -J <vm-uuid>@panel:2222 root@<vm-uuid>` opens a genuine SSH session with the VM's own sshd (guest user and keys, guest host key, pty, exec, `scp`/`sftp`, agent and port forwarding) instead of a getty prompt on the serial console. Same login as before (VM uuid + public key of an account that owns the VM); `direct-tcpip` is allowed only to that VM (its uuid or its DHCP-leased IPv4, from `virsh domifaddr --source lease`, never the guest-controlled agent/ARP sources; loopback/link-local refused), relayed through the node with `ssh -W`. Tunnels are audited (`ssh-tunnel`), notified (`ssh.tunnel`), limited to 16 per connection and closed when access is revoked (30 s re-check). The serial console stays on `ssh -p 2222 <uuid>@panel` for rescue; its banner now shows the `-J` command, and the VM page shows both commands. New e2e `e2e_ssh_jump` (fake `domifaddr` + fake node `ssh -W`).
- **Reinstall / pending setup wizard repaired** (`#/setup/:id`): the page showed no field at all - the ISO picker, the manual path and every cloud-init field were detached when the form was assembled - so the install button did nothing (its validation errors landed on invisible fields). The owner (role `user`) could not list images either: the page read the admin-only `/api/isos` (403 → "no image"), and cloud distributions were a fixed list whatever was on the node. New `GET /api/vms/pending/:id/images` (owner or admin, scope `vms:install`) returns the node's ISO library and the cloud images with `present`, nothing else of the admin catalogue; the page offers only the cloud images present (others shown disabled, with a notice when none is), validates like the create wizard (reserved user names, host name, password, access) with setup-specific messages, derives a valid default host name from the machine name (`Web_1` → `web-1`, also in `#/create`), loads the account's SSH keys without dropping typed ones, opens the VM page when done and can cancel the reservation. The typed confirmation of dangerous dialogs ignores surrounding spaces.
- **Cloud base image lookup** (local daemon): the creation looked for the base only in `ISO_DIR`, while `POST /api/cloud-images/fetch` downloads it into the storage pool directory - a base fetched from the panel was listed as present but refused at creation. The pool directory is now looked at first, `ISO_DIR` second.
- **Personal API tokens**: every account can create scoped tokens (`kvm_pat_…`) in *Settings → API tokens* - name, expiry, permissions from a catalogue of user scopes (`vms:read`, `vms:power`, `containers:shell`…) and, for admins, `admin:*` scopes. Shown once, stored hashed, 20 active per account. A token acts with its owner's current role (token scopes ∩ role, re-checked on every request: a demoted admin's token loses its admin scopes), keeps the usual ownership rules, needs no TOTP code, and can never create or revoke tokens. Every API operation maps to one scope in a single table; unknown routes are refused. Admins list and revoke an account's tokens in *Accounts*; tokens are revoked when an account is disabled, deleted or its password reset. See [docs/api.md](docs/api.md#personal-api-tokens).
- **OpenAPI**: `sessionAuth` / `apiKeyAuth` / `patAuth` security schemes, per-operation `x-kisavm-scopes` and `x-kisavm-roles` generated from the scope table, permission logic in the document description; `/docs` shows the scope of each operation.
- **Public IPs through an edge VPS** (`docs/public-ips.md`): declare relay VPSes (SSH key per edge, host key trusted like nodes), register public IPv4 addresses, assign them to VMs (DHCP reservation + NIC on the edge network with anti-spoofing, optional "public IP only"), release them; new admin screen `#/public-ips`, public IP section on the VM page, network choice in the creation wizard.
- **Reinstall keeps the networking**: a reinstall stores the VM's NICs (network or bridge, MAC, model, nwfilter) on the pending reservation and the setup recreates them identically, whatever the method (ISO or cloud image) - the public IP stays assigned and is rebound to the new domain, its DHCP reservation and edge mapping keep working unchanged, a public-IP-only VM stays off `default`. Before, the rebuilt VM landed on `default` with a new MAC: the address was left assigned to a stale MAC and the tenant was no longer isolated. A reinstall that cannot keep a public IP (unreadable definition, missing network, unsupported NIC) is refused before anything is destroyed; a setup whose network vanished is refused instead of falling back to `default`; the network is never taken from the setup body. Cancelling (or expiring) a reinstall reservation releases the public IP like a delete (edge first). Additive migration: `vm_pending.reinstall_net` (JSON, NULL for other reservations, which behave as before).
- **`edge/kisavm-edge`**: auditable POSIX sh + nft helper installed on the VPS behind a single sudoers line; strict JSON input, own nftables table loaded atomically, managed /32 addresses, boot restore unit, `status` / `check` / `uninstall`; shell test harness with a real `nft -c` and an end-to-end run in a network namespace.

## 2.1.0 - new panel, LXC containers

- **Panel rewritten from scratch** (identity "Slate"): machines shown as rack units with LEDs and segmented meters, a framework-free core (`h()` DOM builder with no `innerHTML`, signals, per-view cleanup, typed i18n), a component kit, every screen rebuilt and checked at 1280/360 px in both themes. Fixes found on the way: TOTP sign-in never worked in the old panel, the admin-claim screen was unreachable, ISO uploads with spaces in the name failed.
- **LXC containers through Incus** next to KVM VMs: create, start/stop/freeze, live limits, snapshots, browser shell, ownership and quotas.
- **Sessions**: sliding 7-day idle expiry shared by tabs; a typo in settings no longer logs you out.
- **VM memory**: free page reporting for new VMs (freed guest RAM returns to the host).

## 2.0.0 - Rust server

### Highlights

- **New server in Rust** (`server/`, axum + tokio, ~18 k lines) replacing the Bun/TypeScript backend: one self-contained binary with the panel embedded (TypeScript compiled by oxc in `build.rs`), `kisavm serve | genkey | totp-secret | send-mail | version`. No Bun or Node at build or run time. Same HTTP API, same WebSocket protocols, same data files.
- **139 defects fixed**, including an SSH console authentication bypass, command execution through node settings, cross-tenant backup/ISO access and SSRF through redirects.
- **Tests**: 327 Rust unit tests and 11 integration tests (`cargo test`) - the former TypeScript end-to-end suites ported to Rust: real binary, fake virsh, WebSocket consoles, real SSH client, 1.x database schema.
- **Panel**: refreshed design tokens, focus rings, state badges, skeletons and empty states, accessible ⌘K palette and menus, phone layout down to 360 px, 31 UI defects fixed (XSS, leaked timers/sockets, races on fast navigation, CPU % ×1000, misplaced grid, truncated login card…).
- **Packaging**: `flake.nix` (package, NixOS module, dev shell), `nixos/package.nix`; the module runs the binary, generates the serial-proxy host key and gives the service the tools it needs in `PATH`.

### Security

- SSH serial proxy: signatures verified (russh), post-quantum `mlkem768x25519-sha256` key exchange, access re-checked every 30 s, per-node VM lookup.
- Client IP for rate limiting no longer trusts a forged `X-Forwarded-For` (`TRUSTED_PROXIES`).
- TOTP codes are single-use; password / reset / email changes revoke other sessions; last-admin lockout prevented.
- Node URIs and `ssh` fields validated against libvirt transport parameters and option injection.
- Downloads: SSRF guard on every redirect hop and for torrents, no proxy bypass, checksum verified before publishing cloud images.
- Ownership checks on every per-VM route (backups, pending setup ISO, inventory by uuid).

### Behaviour changes

- Account sessions are shared by all tabs, survive a browser restart and expire after 7 days of inactivity (`SESSION_IDLE_HOURS`, sliding, capped at `SESSION_MAX_DAYS` = 30) instead of a fixed 12 h per tab.
- A wrong current password / TOTP code in the settings returns `403` and no longer logs you out.
- Malformed JSON bodies get `400 invalid JSON body` (1.x treated them as `{}`); JSON bodies are limited to 1 MiB (ISO uploads still stream without limit).
- `409` while a backup / restore / snapshot job holds a VM (start, reboot, backup, restore, revert, migrate, reinstall, delete, resize).
- `POST /api/vms/define` returns `409` if the domain or display name already exists (1.x overwrote it).
- An expiry date of "today" is refused (it was already expired).
- Disabling yourself or the last active admin returns `400`.
- `email-request` returns `502` when SMTP is configured but sending fails (the code is no longer leaked to the requester).
- Account emails reject `<>(),;:"[]\`.
- User sessions finishing a pending setup must pick an ISO from the ISO library directories.
- The ISO/cloud-image downloader ignores proxy environment variables.
- Partial downloads are named `<file>.<job>.part`.

### Removed

- All TypeScript outside the panel: `src/*.ts` (Bun server), `scripts/*.ts` (build, genkey, TOTP, sprite → `build.rs`, `kisavm` subcommands, `scripts/sprite.sh`), `tests/*.ts` (→ `server/tests/*.rs`, `scripts/run-all.sh`).
- `vendor/ssh2` and every JavaScript dependency except the panel's dev tooling (TypeScript, for `bun run typecheck`).

## 1.4.x

See the git history.
