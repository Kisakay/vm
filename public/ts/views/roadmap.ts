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
  { s: "done", fr: { t: "Security", d: "256-bit API key, edge + app rate limits, TLS, 100% local (zero CDN)." }, en: { t: "Security", d: "256-bit API key, edge + app rate limits, TLS, 100% local (zero CDN)." } },
  { s: "next", fr: { t: "Scheduled backups", d: "qcow2 exports + rotation, one-click restore." }, en: { t: "Scheduled backups", d: "qcow2 exports + rotation, one-click restore." } },
  { s: "next", fr: { t: "TOTP 2FA on login", d: "Second factor on top of the API key." }, en: { t: "TOTP 2FA on login", d: "Second factor on top of the API key." } },
  { s: "next", fr: { t: "Multi-hypervisor", d: "Several libvirt URIs, sidebar switcher." }, en: { t: "Multi-hypervisor", d: "Several libvirt URIs, sidebar switcher." } },
  { s: "next", fr: { t: "Disk quotas", d: "Thin-provisioning alerts per pool." }, en: { t: "Disk quotas", d: "Thin-provisioning alerts per pool." } },
  { s: "next", fr: { t: "Cloud-init", d: "Hostname/users/ssh-keys form at creation." }, en: { t: "Cloud-init", d: "Hostname/users/ssh-keys form at creation." } },
  { s: "next", fr: { t: "Live migration", d: "Hot move between hosts." }, en: { t: "Live migration", d: "Hot move between hosts." } },
  { s: "next", fr: { t: "Scheduling", d: "Per-VM scheduled start/stop (cron)." }, en: { t: "Scheduling", d: "Per-VM scheduled start/stop (cron)." } },
  { s: "next", fr: { t: "XML import", d: "Adopt existing VMs (virsh define)." }, en: { t: "XML import", d: "Adopt existing VMs (virsh define)." } },
  { s: "next", fr: { t: "XML export", d: "Download/edit a VM's XML." }, en: { t: "XML export", d: "Download/edit a VM's XML." } },
  { s: "next", fr: { t: "Serial console", d: "Text virsh console over WebSocket." }, en: { t: "Serial console", d: "Text virsh console over WebSocket." } },
  { s: "next", fr: { t: "View-only links", d: "Share a read-only console." }, en: { t: "View-only links", d: "Share a read-only console." } },
  { s: "next", fr: { t: "Notifications", d: "Webhooks on events (start/stop/crash)." }, en: { t: "Notifications", d: "Webhooks on events (start/stop/crash)." } },
  { s: "later", fr: { t: "OIDC/SSO", d: "Login via external provider." }, en: { t: "OIDC/SSO", d: "Login via external provider." } },
  { s: "later", fr: { t: "Persisted metrics", d: "Day/week history instead of 3 minutes." }, en: { t: "Persisted metrics", d: "Day/week history instead of 3 minutes." } },
  { s: "later", fr: { t: "Multi-user roles", d: "Reader vs admin per API key." }, en: { t: "Multi-user roles", d: "Reader vs admin per API key." } },
  { s: "later", fr: { t: "Server audit log", d: "Tamper-proof backend journal." }, en: { t: "Server audit log", d: "Tamper-proof backend journal." } },
  { s: "later", fr: { t: "PCI passthrough", d: "Attach PCI devices via UI." }, en: { t: "PCI passthrough", d: "Attach PCI devices via UI." } },
  { s: "later", fr: { t: "Advanced networking", d: "Bridges/VLAN managed from the panel." }, en: { t: "Advanced networking", d: "Bridges/VLAN managed from the panel." } },
  { s: "later", fr: { t: "ARM support", d: "aarch64 hypervisors." }, en: { t: "ARM support", d: "aarch64 hypervisors." } },
  { s: "later", fr: { t: "Image marketplace", d: "One-click cloud-image templates." }, en: { t: "Image marketplace", d: "One-click cloud-image templates." } },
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
