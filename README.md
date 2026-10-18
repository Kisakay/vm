<p align="center">
  <img src="docs/assets/logo.png" alt="KisaVM" width="420" />
</p>

<h1 align="center">KisaVM</h1>

<p align="center">
  <b>The Pterodactyl / Pelican for VMs.</b><br />
  Multi-host dashboard for <b>QEMU/KVM + libvirt</b> - users, quotas, web consoles, live metrics.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL_v3-blue.svg" alt="AGPL-3.0 License" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-1.4.10-blueviolet.svg" alt="Version" /></a>
  <img src="https://img.shields.io/badge/runtime-Bun-black?logo=bun" alt="Bun" />
  <a href="nixos/module.nix"><img src="https://img.shields.io/badge/NixOS-module-5277C3?logo=nixos&logoColor=white" alt="NixOS module" /></a>
</p>

<p align="center">
</p>

Bun backend wrapping `virsh` (local or `qemu+ssh://`), dependency-free frontend, SQLite storage. No bundler, no CDN.

<details>
<summary>Features</summary>

- Multi-hypervisor panel with sidebar switcher, ⌘K palette, light/dark themes, FR/EN
- VM lifecycle: creation wizard, power actions, CPU/RAM, autostart, XML import/export
- Web consoles: noVNC, SPICE, and serial over SSH - plus view-only links
- Live metrics with SQLite history (Live / 1h / 24h / 7d)
- Snapshots, qcow2 backups with rotation, live migration
- ISO upload and direct download from official mirrors
- Virtual networks, scheduling, cloud-init
- User accounts with per-VM quotas, TOTP, audit log, webhooks

</details>

## Quick start

```bash
bun run genkey      # writes ./data/api.key, prints the vm_... key
bun run src/server.ts   # http://127.0.0.1:13501
```

Paste the key in the panel. That is it for a local hypervisor.

## Documentation

| Guide | Content |
|---|---|
| [docs/host-setup.md](docs/host-setup.md) | Prepare a hypervisor (Debian/NixOS, pools, remote mode, firewall) |
| [docs/deployment.md](docs/deployment.md) | Run the panel (env reference, NixOS module, security) |
| [docs/api.md](docs/api.md) | API route reference and `vm` CLI |

## Development

```bash
bun run test        # unit tests
bun run typecheck   # strict tsc, must stay green
```

## License

[AGPL-3.0](LICENSE) - exposing a modified KisaVM over the network requires publishing your sources (§13).
