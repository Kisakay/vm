import { ic, esc } from "../utils.js";
import { view } from "../ui.js";
import { t, lang } from "../i18n/index.js";

type RmStatus = "done" | "next" | "later";

interface RmItem {
  s: RmStatus;
  fr: { t: string; d: string };
  en: { t: string; d: string };
}

const ROADMAP: RmItem[] = [
  { s: "done", fr: { t: "Full panel", d: "Sidebar, router, dashboard, creation wizard, ISO library, ⌘K palette, activity log." }, en: { t: "Full panel", d: "Sidebar, router, dashboard, creation wizard, ISO library, ⌘K palette, activity log." } },
  { s: "done", fr: { t: "Live graphs", d: "CPU, RAM, network, disk over live socket, axes, thresholds, adaptive units." }, en: { t: "Live graphs", d: "CPU, RAM, network, disk over live socket, axes, thresholds, adaptive units." } },
  { s: "done", fr: { t: "VNC + SPICE console", d: "Built-in noVNC and spice-html5, short-lived tokens, in-house WebSocket tunnel." }, en: { t: "VNC + SPICE console", d: "Built-in noVNC and spice-html5, short-lived tokens, in-house WebSocket tunnel." } },
  { s: "done", fr: { t: "Snapshots", d: "Create (disk-only or +RAM), revert, delete." }, en: { t: "Snapshots", d: "Create (disk-only or +RAM), revert, delete." } },
  { s: "done", fr: { t: "ISO upload", d: "Streamed upload to the hypervisor, progress, no memory limit." }, en: { t: "ISO upload", d: "Streamed upload to the hypervisor, progress, no memory limit." } },
  { s: "done", fr: { t: "Themes + i18n", d: "Persisted light/dark, FR/EN interface." }, en: { t: "Themes + i18n", d: "Persisted light/dark, FR/EN interface." } },
  { s: "done", fr: { t: "Persisted metrics", d: "Local SQLite, graph pre-fill, 1h/24h/7d ranges." }, en: { t: "Persisted metrics", d: "Local SQLite, graph pre-fill, 1h/24h/7d ranges." } },
  { s: "done", fr: { t: "Multi-user roles", d: "Reader vs admin per API key." }, en: { t: "Multi-user roles", d: "Reader vs admin per API key." } },
  { s: "done", fr: { t: "Server audit log", d: "Tamper-proof backend journal + dedicated view." }, en: { t: "Server audit log", d: "Tamper-proof backend journal + dedicated view." } },
  { s: "done", fr: { t: "Advanced networking", d: "List, start/stop and create NAT networks." }, en: { t: "Advanced networking", d: "List, start/stop and create NAT networks." } },
  { s: "done", fr: { t: "qcow2 backups", d: "Exports + rotation + one-click restore." }, en: { t: "qcow2 backups", d: "Exports + rotation + one-click restore." } },
  { s: "done", fr: { t: "TOTP 2FA", d: "Second factor at login, 12h sessions." }, en: { t: "TOTP 2FA", d: "Second factor at login, 12h sessions." } },
  { s: "done", fr: { t: "Live migration", d: "Tracked jobs, persistent + undefinesource." }, en: { t: "Live migration", d: "Tracked jobs, persistent + undefinesource." } },
  { s: "done", fr: { t: "Scheduling", d: "Per-VM scheduled start/stop (HH:MM + days)." }, en: { t: "Scheduling", d: "Per-VM scheduled start/stop (HH:MM + days)." } },
  { s: "done", fr: { t: "XML import/export", d: "Download dumpxml, define from XML." }, en: { t: "XML import/export", d: "Download dumpxml, define from XML." } },
  { s: "done", fr: { t: "View-only links", d: "Shareable read-only consoles (10 min TTL)." }, en: { t: "View-only links", d: "Shareable read-only consoles (10 min TTL)." } },
  { s: "done", fr: { t: "Notifications", d: "Webhooks on events (start, backup, migrate…)." }, en: { t: "Notifications", d: "Webhooks on events (start, backup, migrate…)." } },
  { s: "done", fr: { t: "Pool alerts", d: "Thin-provisioning threshold with banner." }, en: { t: "Pool alerts", d: "Thin-provisioning threshold with banner." } },
  { s: "done", fr: { t: "Security", d: "256-bit API key, edge + app rate limits, TLS, 100% local (zero CDN)." }, en: { t: "Security", d: "256-bit API key, edge + app rate limits, TLS, 100% local (zero CDN)." } },
  { s: "done", fr: { t: "Scheduled backups", d: "Scheduled snapshots/backups (HH:MM + days) with keep retention." }, en: { t: "Scheduled backups", d: "Scheduled snapshots/backups (HH:MM + days) with keep retention." } },
  { s: "done", fr: { t: "Scheduled snapshots", d: "Per-VM auto policy via scheduling (daily/weekly)." }, en: { t: "Scheduled snapshots", d: "Per-VM auto policy via scheduling (daily/weekly)." } },
  { s: "next", fr: { t: "Offsite export", d: "Push backups to remote S3/rsync." }, en: { t: "Offsite export", d: "Push backups to remote S3/rsync." } },
  { s: "next", fr: { t: "Live resize", d: "Grow a disk hot (blockresize)." }, en: { t: "Live resize", d: "Grow a disk hot (blockresize)." } },
  { s: "next", fr: { t: "vTPM / Secure Boot", d: "Creation toggles (Windows 11 ready)." }, en: { t: "vTPM / Secure Boot", d: "Creation toggles (Windows 11 ready)." } },
  { s: "next", fr: { t: "CPU pinning / NUMA", d: "vCPU pinning and topology." }, en: { t: "CPU pinning / NUMA", d: "vCPU pinning and topology." } },
  { s: "next", fr: { t: "USB passthrough", d: "Hot-attach USB devices." }, en: { t: "USB passthrough", d: "Hot-attach USB devices." } },
  { s: "next", fr: { t: "Memory balloon", d: "Hot RAM adjust." }, en: { t: "Memory balloon", d: "Hot RAM adjust." } },
  { s: "done", fr: { t: "Direct image download", d: "One-click official images + remote ISOs, with progress." }, en: { t: "Direct image download", d: "One-click official images + remote ISOs, with progress." } },
  { s: "done", fr: { t: "Multi-hypervisor", d: "Several virsh+ssh daemons, sidebar switcher (?hv=), per-hv metrics and schedules." }, en: { t: "Multi-hypervisor", d: "Several virsh+ssh daemons, sidebar switcher (?hv=), per-hv metrics and schedules." } },
  { s: "done", fr: { t: "Cloud-init", d: "NoCloud seed: hostname, users, SSH keys, password." }, en: { t: "Cloud-init", d: "NoCloud seed: hostname, users, SSH keys, password." } },
  { s: "done", fr: { t: "Serial console", d: "Text terminal over WebSocket + SSH proxy (vendored xterm.js)." }, en: { t: "Serial console", d: "Text terminal over WebSocket + SSH proxy (vendored xterm.js)." } },
  { s: "later", fr: { t: "OIDC/SSO", d: "Login via external provider." }, en: { t: "OIDC/SSO", d: "Login via external provider." } },
  { s: "later", fr: { t: "WebAuthn", d: "Hardware keys on top of TOTP." }, en: { t: "WebAuthn", d: "Hardware keys on top of TOTP." } },
  { s: "later", fr: { t: "PCI passthrough", d: "Attach PCI devices via UI." }, en: { t: "PCI passthrough", d: "Attach PCI devices via UI." } },
  { s: "later", fr: { t: "Metric alerts", d: "CPU/RAM/disk thresholds + mail/webhook." }, en: { t: "Metric alerts", d: "CPU/RAM/disk thresholds + mail/webhook." } },
  { s: "later", fr: { t: "VM templates", d: "Cloning + team presets." }, en: { t: "VM templates", d: "Cloning + team presets." } },
  { s: "done", fr: { t: "Documented API", d: "OpenAPI spec + interactive /docs (try-it-out)." }, en: { t: "Documented API", d: "OpenAPI spec + interactive /docs (try-it-out)." } },
  { s: "later", fr: { t: "Generated API client", d: "Typed client from the OpenAPI spec." }, en: { t: "Generated API client", d: "Typed client from the OpenAPI spec." } },
  { s: "later", fr: { t: "ARM support", d: "aarch64 hypervisors." }, en: { t: "ARM support", d: "aarch64 hypervisors." } },
  { s: "done", fr: { t: "Image marketplace", d: "One-click official cloud images (checksum-verified)." }, en: { t: "Image marketplace", d: "One-click official cloud images (checksum-verified)." } },
  { s: "later", fr: { t: "High availability", d: "Auto-restart on another host." }, en: { t: "High availability", d: "Auto-restart on another host." } },
  { s: "later", fr: { t: "Cost tracking", d: "Per-VM usage estimates." }, en: { t: "Cost tracking", d: "Per-VM usage estimates." } },
];

export function vRoadmap(): void {
  const L = lang();
  const sec = (st: RmStatus, title: string, icon: string): string => {
    const items = ROADMAP.filter((r) => r.s === st);
    return (
      '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic(icon) +
      title +
      ' <span class="badge">' +
      items.length +
      "</span></h2></div>" +
      '<div class="card-c rmsec">' +
      items
        .map((r) => {
          const x = L === "fr" ? r.fr : r.en;
          return (
            '<div class="rmitem ' +
            st +
            '"><div class="ric">' +
            ic(st === "done" ? "check" : st === "next" ? "clock" : "rocket") +
            "</div><div><b>" +
            esc(x.t) +
            "</b><p>" +
            esc(x.d) +
            "</p></div></div>"
          );
        })
        .join("") +
      "</div></div>"
    );
  };
  view(sec("done", t("rm_avail"), "check") + sec("next", t("rm_next"), "clock") + sec("later", t("rm_later"), "rocket"));
}
