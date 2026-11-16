<p align="center">
  <img src="docs/assets/logo.png" alt="KisaVM" width="420" />
</p>

<h1 align="center">KisaVM</h1>

<p align="center">
  <b>The Pterodactyl / Pelican for VMs.</b><br />
  Multi-host dashboard for <b>QEMU/KVM + libvirt</b> - accounts, quotas, web consoles, live metrics.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL_v3-blue.svg" alt="AGPL-3.0 License" /></a>
  <a href="server/Cargo.toml"><img src="https://img.shields.io/badge/version-2.0.0-blueviolet.svg" alt="Version" /></a>
  <img src="https://img.shields.io/badge/server-Rust%20%2B%20axum-b7410e?logo=rust" alt="Rust" />
  <img src="https://img.shields.io/badge/frontend-TypeScript%2C%20zero%20deps-3178c6?logo=typescript&logoColor=white" alt="TypeScript" />
  <a href="flake.nix"><img src="https://img.shields.io/badge/NixOS-flake%20%2B%20module-5277C3?logo=nixos&logoColor=white" alt="NixOS module" /></a>
</p>

<p align="center">
</p>

A single **Rust binary** (axum + tokio) drives `virsh` on local or remote (`qemu+ssh://`) hypervisors, keeps its state in SQLite and serves a **dependency-free TypeScript panel**. No bundler, no CDN, nothing leaves your network.

## Features

- **Multi-hypervisor** panel: node switcher, ⌘K palette, light/dark/custom themes, FR/EN, phone-friendly layout
- **VM lifecycle**: creation wizard (ISO or cloud image + cloud-init), power actions, CPU/RAM, disk resize, autostart, XML import/export, reinstall, live migration
- **Web consoles**: noVNC, SPICE and a serial terminal (xterm.js), plus `ssh <vm-uuid>@panel` through a built-in SSH server with post-quantum key exchange (`mlkem768x25519-sha256`)
- **Live metrics** over WebSocket with SQLite history (Live / 1 h / 24 h / 7 d)
- **Storage**: snapshots, qcow2 backups with rotation and quotas, scheduled snapshots/backups
- **ISO library**: streamed uploads, downloads from official mirrors (SSRF-guarded, checksum-verified cloud images)
- **Accounts**: email + password (argon2id), TOTP, invitations / resets by mail, per-VM ownership and quotas, delegated "pending setup" VMs
- **Operations**: audit log, webhooks, OpenAPI 3.1 + interactive `/docs`, hardened NixOS module

<p align="center">
  &nbsp;
</p>

## Quick start

Requirements: a recent stable Rust toolchain, [Bun](https://bun.sh) (frontend build only), `virsh` on the panel host, and a prepared hypervisor ([host setup](docs/host-setup.md)).

```bash
bun run build                         # frontend → dist/js, server → server/target/release/kisavm
bun run genkey                        # writes ./data/api.key (chmod 600) and prints the vm_… key
server/target/release/kisavm serve    # http://127.0.0.1:13501
```

On first launch the panel opens a 3-step onboarding (admin account → hypervisor → done).

With Nix: `nix build` produces the binary with its assets, `nix develop` gives a shell with every tool. On NixOS, import `nixosModules.default` and set `services.kisavm.enable = true` ([deployment](docs/deployment.md#nixos-module)).

`kisavm` subcommands: `serve` (default), `genkey [file]`, `totp-secret [file]`, `version`.

## Documentation

| Guide | Content |
|---|---|
| [docs/host-setup.md](docs/host-setup.md) | Prepare a hypervisor (Debian/NixOS, pools, remote mode, firewall) |
| [docs/deployment.md](docs/deployment.md) | Run the panel: environment reference, NixOS module, reverse proxy, security, upgrading from 1.x |
| [docs/architecture.md](docs/architecture.md) | How the server is organised: request flow, auth, background tasks, WebSockets, tests |
| [docs/api.md](docs/api.md) | REST routes, WebSockets and the `vm` CLI (live reference at `/docs`) |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

## Development

```bash
bun install               # dev tools only (TypeScript, ssh2 client for e2e)
bun run dev               # build the frontend + debug server, then serve
bun run watch:front       # rebuild dist/js on every save (reload the page, no server restart)

bun run test              # cargo test + frontend unit tests
bun run test:e2e          # API / WebSocket / SSH end-to-end suites against the real binary (fake virsh)
bun run typecheck         # strict tsc on the frontend, must stay green
bun run check:i18n        # FR/EN key parity
(cd server && cargo clippy)
```

Layout: `server/` (Rust crate), `public/` (HTML, CSS and the TypeScript sources in `public/ts`), `scripts/build-front.ts` (TS → ES modules in `dist/js`, no bundling), `tests/` (e2e suites + fake `virsh` binaries), `nixos/` (package + module), `bin/vm` (shell CLI).

## License

[AGPL-3.0](LICENSE) - exposing a modified KisaVM over the network requires publishing your sources (§13).
