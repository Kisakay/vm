// config.ts - Configuration (environment variables, shared constants).
import { readFileSync } from "node:fs";

export const PORT = Number(process.env.PORT ?? 13501);
export const HOST = process.env.HOST ?? "127.0.0.1";
export const IMAGE_DIR = process.env.IMAGE_DIR ?? "/var/lib/libvirt/images";
export const ISO_DIR = process.env.ISO_DIR ?? "/var/lib/libvirt/isos";
// Remote mode: the virsh daemon lives on another host (e.g. 192.168.50.10).
//   LIBVIRT_URI=qemu+ssh://root@192.168.50.10/system
//   REMOTE_SSH=root@192.168.50.10  (host where disks + ISOs live)
// Empty = local daemon.
export const LIBVIRT_URI = process.env.LIBVIRT_URI ?? "";
export const REMOTE_SSH = process.env.REMOTE_SSH ?? "";
export const LIBVIRT_POOL = process.env.LIBVIRT_POOL ?? "default";
export const SSH_KEY_FILE = process.env.SSH_KEY_FILE ?? "";
export const SSH_KNOWN_HOSTS_FILE = process.env.SSH_KNOWN_HOSTS_FILE ?? "";
export const SSH_STRICT = process.env.SSH_STRICT_HOST_CHECK ?? "accept-new";
export const REMOTE_ISO_DIRS = (process.env.REMOTE_ISO_DIRS ?? "/var/lib/libvirt/isos,/var/lib/libvirt/images,/srv/isos").split(",").map((s) => s.trim()).filter(Boolean);
export const LOCAL_ISO_DIRS = [ISO_DIR, IMAGE_DIR, "/srv/isos"];
export const REMOTE = LIBVIRT_URI !== "";
// libvirt-side host key verification: normal (default, safe) or ignore (TOFU, discouraged).
export const LIBVIRT_KNOWN_HOSTS_VERIFY = process.env.LIBVIRT_KNOWN_HOSTS_VERIFY ?? "normal";
// noVNC console: static files + built-in WebSocket→VNC bridge (no external websockify).
export const NOVNC_DIR = process.env.NOVNC_DIR ?? ""; // e.g. ${pkgs.novnc}/share/webapps/novnc (empty = console disabled)
export const CONSOLE_URL_BASE = (process.env.CONSOLE_URL_BASE ?? "").trim(); // e.g. https://vm.example.com (default: http://HOST:PORT)
export const VNC_LISTEN = process.env.VNC_LISTEN ?? (REMOTE ? "0.0.0.0" : "127.0.0.1");
// Physical LAN interface of the hypervisor (e.g. enp2s0u2). Hardware
// changes (USB NIC, new slot) rename it, which breaks every VM NIC bound to
// the old name, so it is configuration, never a literal: preferred "primary"
// in the host stats and macvtap source for LAN-attached VM NICs.
// Empty = auto-detect (busiest non-virtual iface).
export const HOST_IFACE = (process.env.HOST_IFACE ?? "").trim();
export const CONSOLE_TOKEN_TTL_MS = 90_000;
// Roles: historic admin key + optional `role:key` file (reader = GET only).
export const API_KEYS_FILE = process.env.API_KEYS_FILE ?? "";
// RFC 6238 TOTP on top of the key (base32 secret file, chmod 600).
export const TOTP_FILE = process.env.TOTP_FILE ?? "";
// Outgoing webhook (best-effort JSON POST on each action).
export const WEBHOOK_URL = process.env.WEBHOOK_URL ?? "";
// Live migration destination (e.g. qemu+ssh://user@other-host/system).
export const MIGRATE_DEST = process.env.MIGRATE_DEST ?? "";
// qcow2 backups (folder ON the hypervisor in remote mode).
export const BACKUP_DIR = process.env.BACKUP_DIR ?? "/var/lib/libvirt/backups";
export const BACKUP_KEEP = Number(process.env.BACKUP_KEEP ?? 3);
export const POOL_ALERT_PCT = Number(process.env.POOL_ALERT_PCT ?? 90);
// Persisted metrics (local sqlite, zero deps).
export const STATS_DB = process.env.STATS_DB_FILE ?? "";
export const STATS_INTERVAL_MS = Number(process.env.STATS_INTERVAL_MS ?? 10000);
export const STATS_RETENTION_DAYS = Number(process.env.STATS_RETENTION_DAYS ?? 7);
// Audit log (JSON lines, outside the store).
export const AUDIT_FILE = process.env.AUDIT_FILE ?? "";
// Scheduling (JSON file).
export const SCHEDULE_FILE = process.env.SCHEDULE_FILE ?? "./data/schedules.json";
// Direct download of official ISOs: allowed hosts only (anti-SSRF).
export const FETCH_ALLOW = (process.env.FETCH_ALLOW_HOSTS ?? "cdimage.debian.org,releases.ubuntu.com,cdimages.ubuntu.com,download.rockylinux.org,repo.almalinux.org,download.fedoraproject.org,geo.mirror.pkgbuild.com,mirror.pkgbuild.com,cloud.debian.org,cloud-images.ubuntu.com").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
// User accounts (email+password, user roles): dedicated sqlite DB.
export const USERS_DB = process.env.USERS_DB_FILE ?? "./data/users.db";
// SSH → serial proxy: built-in fake sshd (ssh2). 0/empty = disabled.
//   SERIAL_SSH_PORT=2222 SERIAL_SSH_HOST=127.0.0.1
//   SERIAL_SSH_HOST_KEY_FILE=/var/lib/kisavm/ssh/serial_host_ed25519
//   SERIAL_SSH_PUBLIC=vm-ssh.soren.com:2222 (empty = no SSH help in panel)
// Auth = public key of an active panel account assigned to the VM (SSH user = VM uuid).
export const SERIAL_SSH_PORT = Number(process.env.SERIAL_SSH_PORT ?? 0);
export const SERIAL_SSH_HOST = process.env.SERIAL_SSH_HOST ?? "127.0.0.1";
export const SERIAL_SSH_HOST_KEY_FILE = process.env.SERIAL_SSH_HOST_KEY_FILE ?? "";
// Public proxy endpoint (as exposed on WAN, e.g. vm-ssh.soren.com:2222):
// shown in the panel (empty = proxy not exposed, no SSH help).
// Migration: the old hg-proxy.soren.com host is rewritten to vm-ssh.
export const SERIAL_SSH_PUBLIC = (process.env.SERIAL_SSH_PUBLIC ?? "").trim()
  .replace(/^hg-proxy\.soren\.com/i, "vm-ssh.soren.com");
// Public app URL (invitation/reset links in mails).
export const APP_URL = (CONSOLE_URL_BASE || `http://${HOST}:${PORT}`).trim().replace(/\/$/, "");
// Outgoing SMTP (invitation + password reset). Empty = mails disabled (admin copies the URL).
// TTLs are env-tunable: a mail can sit in a mailbox for a while, and a link
// that expires before it is even opened is worse than a longer-lived one
// (single-use + hashed, so the window is the only exposure).
const inviteDays = Number(process.env.INVITE_TTL_DAYS ?? 7);
const resetHours = Number(process.env.RESET_TTL_HOURS ?? 24);
export const INVITE_TTL_MS = (Number.isFinite(inviteDays) && inviteDays > 0 ? inviteDays : 7) * 24 * 3600 * 1000;
export const RESET_TTL_MS = (Number.isFinite(resetHours) && resetHours > 0 ? resetHours : 24) * 3600 * 1000;
/** Human TTL for mail copy ("7 days", "24 hours"), kept in sync with the DB value. */
export function ttlLabel(ms: number, unit: "hours" | "days" = "hours"): string {
  const n = Math.max(1, Math.round(ms / (unit === "days" ? 86400000 : 3600000)));
  return n + " " + (unit === "days" ? (n === 1 ? "day" : "days") : n === 1 ? "hour" : "hours");
}
export const INVITE_TTL_LABEL = ttlLabel(INVITE_TTL_MS, "days");
export const RESET_TTL_LABEL = ttlLabel(RESET_TTL_MS, "hours");
export const NAME_RE = /^[a-zA-Z0-9._-]+$/;
export const ACTIONS = new Set(["start", "shutdown", "reboot", "destroy", "suspend", "resume", "autostart", "noautostart"]);
export let APP_VERSION = "dev";
try {
  APP_VERSION = (JSON.parse(readFileSync(import.meta.dir + "/../package.json", "utf8")) as { version?: string }).version ?? "dev";
} catch {
  /* local dev */
}
