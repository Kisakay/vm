// openapi.ts - OpenAPI 3.1 document describing the whole HTTP API.
// Served as JSON at GET /api/openapi.json and rendered at GET /docs.
// Keep in sync with src/routes/* + src/app.ts when adding endpoints.
import { APP_VERSION } from "./config.js";

type Method = "get" | "post" | "put" | "delete";
type Role = "admin" | "reader" | "user" | "public";

interface Op {
  m: Method;
  path: string;
  tag: string;
  summary: string;
  roles: Role[];
  /** Accepts ?hv=<name> (multi-hypervisor). */
  hv?: boolean;
  /** Short request-body hint shown in /docs. */
  body?: string;
}

// Full route table: every XHR URL the frontend calls + admin routes.
// roles = who may call (see src/app.ts gates + per-route guards).
const OPS: Op[] = [
  // ---- Onboarding (public, setupToken-gated) ----
  { m: "get", path: "/api/onboarding", tag: "Onboarding", summary: "Onboarding state (public)", roles: ["public"] },
  { m: "post", path: "/api/onboarding/admin", tag: "Onboarding", summary: "Create first admin account", roles: ["public"], body: "{first_name, last_name, email, password}" },
  { m: "post", path: "/api/onboarding/hypervisor", tag: "Onboarding", summary: "Register first hypervisor (tested live)", roles: ["public"], body: "{setupToken, name, uri, ssh, pool}" },
  { m: "post", path: "/api/onboarding/finish", tag: "Onboarding", summary: "Finish onboarding", roles: ["public"], body: "{setupToken}" },
  // ---- Auth: public login flows ----
  { m: "post", path: "/api/auth/user-login", tag: "Auth", summary: "Login with email+password (+TOTP if set) → 12h session", roles: ["public"], body: "{email, password, totp?}" },
  { m: "post", path: "/api/auth/set-password", tag: "Auth", summary: "Set password from invite/reset token", roles: ["public"], body: "{token, password}" },
  { m: "post", path: "/api/auth/reset-request", tag: "Auth", summary: "Request password-reset mail", roles: ["public"], body: "{email}" },
  { m: "post", path: "/api/auth/login", tag: "Auth", summary: "API-key login (+TOTP) → 12h session", roles: ["admin", "reader"], body: "{totp?}" },
  // ---- Auth: session ----
  { m: "get", path: "/api/auth/verify", tag: "Auth", summary: "Verify bearer → role + profile", roles: ["admin", "reader", "user"] },
  { m: "delete", path: "/api/auth/session", tag: "Auth", summary: "Revoke current session", roles: ["admin", "reader", "user"] },
  { m: "post", path: "/api/auth/claim-admin", tag: "Auth", summary: "Claim first admin account (API key only)", roles: ["admin"], body: "{first_name, last_name, email, password}" },
  // ---- Account: own profile ----
  { m: "put", path: "/api/auth/profile", tag: "Account", summary: "Update own first/last name", roles: ["user"], body: "{first_name, last_name}" },
  { m: "post", path: "/api/auth/password", tag: "Account", summary: "Change own password", roles: ["user"], body: "{current, new}" },
  { m: "get", path: "/api/auth/totp-setup", tag: "Account", summary: "Start TOTP enrollment (secret + otpauth URL)", roles: ["user"] },
  { m: "post", path: "/api/auth/totp-enable", tag: "Account", summary: "Confirm TOTP enrollment", roles: ["user"], body: "{code}" },
  { m: "post", path: "/api/auth/totp-disable", tag: "Account", summary: "Disable TOTP (password required)", roles: ["user"], body: "{password}" },
  { m: "post", path: "/api/auth/email-request", tag: "Account", summary: "Request email change (code by mail)", roles: ["user"], body: "{new_email}" },
  { m: "post", path: "/api/auth/email-confirm", tag: "Account", summary: "Confirm email change", roles: ["user"], body: "{code}" },
  { m: "get", path: "/api/auth/ssh-keys", tag: "Account", summary: "List own SSH keys (serial console auth)", roles: ["user"] },
  { m: "post", path: "/api/auth/ssh-keys", tag: "Account", summary: "Add own SSH key", roles: ["user"], body: "{key, label?}" },
  { m: "delete", path: "/api/auth/ssh-keys/{id}", tag: "Account", summary: "Delete own SSH key", roles: ["user"] },
  { m: "get", path: "/api/auth/sessions", tag: "Account", summary: "List own sessions", roles: ["user"] },
  { m: "delete", path: "/api/auth/sessions", tag: "Account", summary: "Revoke own sessions (?all=1 keeps current)", roles: ["user"] },
  { m: "put", path: "/api/auth/sessions/{id}", tag: "Account", summary: "Rename own session", roles: ["user"], body: "{label}" },
  { m: "delete", path: "/api/auth/sessions/{id}", tag: "Account", summary: "Revoke own session (not current)", roles: ["user"] },
  { m: "post", path: "/api/auth/avatar", tag: "Account", summary: "Upload own avatar (multipart, png/jpeg/webp ≤512K)", roles: ["user"] },
  { m: "delete", path: "/api/auth/avatar", tag: "Account", summary: "Delete own avatar", roles: ["user"] },
  { m: "get", path: "/api/avatar/me", tag: "Account", summary: "Get own avatar image", roles: ["user"] },
  { m: "get", path: "/api/avatar/{id}", tag: "Account", summary: "Get public avatar by user id (auth-free img URL)", roles: ["public", "admin", "reader", "user"] },
  // ---- Users (admin) ----
  { m: "get", path: "/api/users", tag: "Users", summary: "List accounts (+ owned VMs)", roles: ["admin"] },
  { m: "post", path: "/api/users", tag: "Users", summary: "Create account (invite mail)", roles: ["admin"], body: "{email, role?, first_name?, last_name?}" },
  { m: "put", path: "/api/users/{id}", tag: "Users", summary: "Edit profile, email, role", roles: ["admin"], body: "{first_name?, last_name?, email?, role?}" },
  { m: "post", path: "/api/users/{id}/reset", tag: "Users", summary: "Send reset link + revoke sessions", roles: ["admin"] },
  { m: "post", path: "/api/users/{id}/invite", tag: "Users", summary: "Resend invite", roles: ["admin"] },
  { m: "post", path: "/api/users/{id}/enable", tag: "Users", summary: "Reactivate account", roles: ["admin"] },
  { m: "delete", path: "/api/users/{id}", tag: "Users", summary: "Disable account + revoke sessions (?hard=true deletes)", roles: ["admin"] },
  { m: "put", path: "/api/users/{id}/vms", tag: "Users", summary: "Desired-state VM assignment (+quotas)", roles: ["admin"], body: "{vms:[{vm, quota?}]}" },
  { m: "get", path: "/api/users/{id}/ssh-keys", tag: "Users", summary: "List account SSH keys", roles: ["admin"] },
  { m: "post", path: "/api/users/{id}/ssh-keys", tag: "Users", summary: "Add account SSH key", roles: ["admin"], body: "{key, label?}" },
  { m: "delete", path: "/api/users/{id}/ssh-keys/{keyId}", tag: "Users", summary: "Delete account SSH key", roles: ["admin"] },
  { m: "post", path: "/api/smtp-test", tag: "Users", summary: "Send SMTP test mail", roles: ["admin"], body: "{to}" },
  // ---- VMs ----
  { m: "get", path: "/api/vms", tag: "VMs", summary: "List VMs (scoped to owned VMs for user role)", roles: ["admin", "reader", "user"], hv: true },
  { m: "post", path: "/api/vms", tag: "VMs", summary: "Create VM (or pending:true reservation)", roles: ["admin"], hv: true, body: "{name, iso?, method?, diskSize?, memory?, cpu?, owner?, backupQuota?}" },
  { m: "post", path: "/api/vms/define", tag: "VMs", summary: "Adopt existing libvirt XML", roles: ["admin"], hv: true, body: "{xml, name?, owner?}" },
  { m: "get", path: "/api/vms/pending", tag: "VMs", summary: "List pending reservations (own only for user)", roles: ["admin", "user"], hv: true },
  { m: "post", path: "/api/vms/pending/{id}/setup", tag: "VMs", summary: "Finalize reserved VM (owner installs software)", roles: ["admin", "user"], hv: true, body: "{method, iso?, cloud?}" },
  { m: "delete", path: "/api/vms/pending/{id}", tag: "VMs", summary: "Cancel reservation (owner or admin)", roles: ["admin", "user"], hv: true },
  { m: "post", path: "/api/vms/{name}/action", tag: "VMs", summary: "Power action (user: start/shutdown/reboot/suspend/resume on owned VMs)", roles: ["admin", "user"], hv: true, body: "{action}" },
  { m: "post", path: "/api/vms/{name}/config", tag: "VMs", summary: "Set CPU/RAM (next boot)", roles: ["admin"], hv: true, body: "{cpu?, memory?}" },
  { m: "get", path: "/api/vms/{name}/stats", tag: "VMs", summary: "Instant counters (domstats/dommemstat)", roles: ["admin", "reader", "user"], hv: true },
  { m: "get", path: "/api/vms/{name}/history", tag: "VMs", summary: "Metrics history (?range=live|1h|24h|7d)", roles: ["admin", "reader", "user"], hv: true },
  { m: "post", path: "/api/vms/{name}/stats-ticket", tag: "VMs", summary: "Ticket for /ws/stats", roles: ["admin", "user"], hv: true },
  { m: "post", path: "/api/vms/{name}/serial-ticket", tag: "VMs", summary: "Ticket for serial WS", roles: ["admin", "user"], hv: true },
  { m: "post", path: "/api/vms/{name}/console", tag: "VMs", summary: "Ephemeral noVNC/SPICE URL + token", roles: ["admin", "user"], hv: true, body: "{viewOnly?}" },
  { m: "get", path: "/api/vms/{name}/schedule", tag: "VMs", summary: "Get HH:MM + days schedule", roles: ["admin"], hv: true },
  { m: "put", path: "/api/vms/{name}/schedule", tag: "VMs", summary: "Set HH:MM + days schedule", roles: ["admin"], hv: true, body: "{entries}" },
  { m: "get", path: "/api/vms/{name}/xml", tag: "VMs", summary: "Raw dumpxml", roles: ["admin", "reader", "user"], hv: true },
  { m: "post", path: "/api/vms/{name}/migrate", tag: "VMs", summary: "Live migration → tracked job", roles: ["admin"], hv: true, body: "{dest?}" },
  { m: "put", path: "/api/vms/{name}/quota", tag: "VMs", summary: "Backup quota (0-100)", roles: ["admin"], hv: true, body: "{max}" },
  { m: "put", path: "/api/vms/{name}/rename", tag: "VMs", summary: "Rename display name (unique)", roles: ["admin"], hv: true, body: "{display}" },
  { m: "put", path: "/api/vms/{name}/meta", tag: "VMs", summary: "Edit description", roles: ["admin"], hv: true, body: "{description}" },
  { m: "put", path: "/api/vms/{name}/owner", tag: "VMs", summary: "Reassign owner (null = unassign)", roles: ["admin"], hv: true, body: "{owner}" },
  { m: "get", path: "/api/vms/{name}/disks", tag: "VMs", summary: "File disks with virtual/used sizes", roles: ["admin"], hv: true },
  { m: "post", path: "/api/vms/{name}/disks/resize", tag: "VMs", summary: "Grow disk (shutoff VM, grow-only)", roles: ["admin"], hv: true, body: "{target?, size}" },
  { m: "post", path: "/api/vms/{name}/reinstall", tag: "VMs", summary: "Destroy + reserve identical pending setup (owner reconfigures)", roles: ["admin", "user"], hv: true },
  { m: "delete", path: "/api/vms/{name}", tag: "VMs", summary: "Destroy + undefine (+disk unless ?deleteStorage=false)", roles: ["admin"], hv: true },
  // ---- Backups (user: owned VMs) ----
  { m: "get", path: "/api/vms/{name}/backups", tag: "Backups", summary: "List qcow2 backups", roles: ["admin", "reader", "user"], hv: true },
  { m: "post", path: "/api/vms/{name}/backups", tag: "Backups", summary: "Run backup (stopped VM, rotation)", roles: ["admin", "user"], hv: true },
  { m: "post", path: "/api/vms/{name}/backups/{f}/restore", tag: "Backups", summary: "Restore backup (stopped VM)", roles: ["admin", "user"], hv: true },
  { m: "delete", path: "/api/vms/{name}/backups/{f}", tag: "Backups", summary: "Delete backup", roles: ["admin", "user"], hv: true },
  // ---- Snapshots (admin) ----
  { m: "get", path: "/api/vms/{name}/snapshots", tag: "Snapshots", summary: "List snapshots", roles: ["admin"], hv: true },
  { m: "post", path: "/api/vms/{name}/snapshots", tag: "Snapshots", summary: "Create snapshot", roles: ["admin"], hv: true, body: "{name, diskOnly?}" },
  { m: "post", path: "/api/vms/{name}/snapshots/{s}/revert", tag: "Snapshots", summary: "Revert snapshot", roles: ["admin"], hv: true },
  { m: "delete", path: "/api/vms/{name}/snapshots/{s}", tag: "Snapshots", summary: "Delete snapshot", roles: ["admin"], hv: true },
  // ---- ISOs + cloud images (admin) ----
  { m: "get", path: "/api/isos", tag: "ISOs", summary: "List ISOs on hypervisor", roles: ["admin"], hv: true },
  { m: "post", path: "/api/isos/upload", tag: "ISOs", summary: "Streamed upload (octet-stream + X-Filename)", roles: ["admin"], hv: true },
  { m: "post", path: "/api/isos/fetch", tag: "ISOs", summary: "Download .iso/.torrent/magnet URL (SSRF-guarded, aria2c for torrents)", roles: ["admin"], hv: true, body: "{url, filename?}" },
  { m: "get", path: "/api/isos/downloads", tag: "ISOs", summary: "In-progress downloads", roles: ["admin"], hv: true },
  { m: "get", path: "/api/cloud-images", tag: "ISOs", summary: "Cloud base-image inventory", roles: ["admin"], hv: true },
  { m: "post", path: "/api/cloud-images/fetch", tag: "ISOs", summary: "Fetch cloud base image (checksum-verified)", roles: ["admin"], hv: true, body: "{distro, pool?}" },
  // ---- Networks + pools (admin) ----
  { m: "get", path: "/api/networks", tag: "Networks", summary: "List virtual networks", roles: ["admin", "reader", "user"], hv: true },
  { m: "post", path: "/api/networks", tag: "Networks", summary: "Create NAT network", roles: ["admin"], hv: true, body: "{name, subnet}" },
  { m: "post", path: "/api/networks/{net}/{action}", tag: "Networks", summary: "start|destroy|autostart|noautostart", roles: ["admin"], hv: true },
  { m: "get", path: "/api/pools", tag: "Networks", summary: "Storage pools + usage", roles: ["admin"], hv: true },
  // ---- Hypervisors ----
  { m: "get", path: "/api/hypervisors", tag: "Hypervisors", summary: "List nodes (URIs admin-only)", roles: ["admin", "reader", "user"] },
  { m: "post", path: "/api/hypervisors", tag: "Hypervisors", summary: "Add node (inactive until trust)", roles: ["admin"], body: "{name, uri, ssh, pool}" },
  { m: "get", path: "/api/hypervisors/{id}", tag: "Hypervisors", summary: "Node detail", roles: ["admin"] },
  { m: "put", path: "/api/hypervisors/{id}", tag: "Hypervisors", summary: "Update node", roles: ["admin"], body: "{name?, uri?, ssh?, pool?}" },
  { m: "delete", path: "/api/hypervisors/{id}", tag: "Hypervisors", summary: "Delete node", roles: ["admin"] },
  { m: "post", path: "/api/hypervisors/{id}/test", tag: "Hypervisors", summary: "Probe node (virsh + host key fingerprint)", roles: ["admin"] },
  { m: "post", path: "/api/hypervisors/{id}/trust", tag: "Hypervisors", summary: "Pin host key + activate", roles: ["admin"], body: "{fingerprint}" },
  { m: "post", path: "/api/hypervisors/reload", tag: "Hypervisors", summary: "Reload nodes from DB", roles: ["admin"] },
  // ---- Host / jobs / misc ----
  { m: "get", path: "/api/host/stats", tag: "Host", summary: "CPU/RAM/pool/network/uptime", roles: ["admin"], hv: true },
  { m: "get", path: "/api/host/net-history", tag: "Host", summary: "Background interface throughput (?range=live|1h|24h|7d)", roles: ["admin"], hv: true },
  { m: "get", path: "/api/jobs/{id}", tag: "Jobs", summary: "Backup/migration job status", roles: ["admin", "reader", "user"] },
  { m: "get", path: "/api/audit", tag: "Misc", summary: "Server audit log (?limit=)", roles: ["admin"] },
  { m: "get", path: "/api/tests/status", tag: "Misc", summary: "Test-suite health report", roles: ["admin"] },
  { m: "post", path: "/api/live-ticket", tag: "Misc", summary: "Ticket for /ws/live inventory channel", roles: ["admin", "reader", "user"], hv: true },
];

const TAG_ORDER = ["Onboarding", "Auth", "Account", "Users", "VMs", "Backups", "Snapshots", "ISOs", "Networks", "Hypervisors", "Host", "Jobs", "Misc"];

function paramsOf(path: string): Array<{ name: string; in: string; required: boolean; schema: { type: string }; description: string }> {
  const out: Array<{ name: string; in: string; required: boolean; schema: { type: string }; description: string }> = [];
  for (const m of path.matchAll(/\{([a-zA-Z]+)\}/g)) {
    out.push({ name: m[1], in: "path", required: true, schema: { type: "string" }, description: "Path parameter" });
  }
  return out;
}

export function openAPIDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of OPS) {
    const params = paramsOf(op.path);
    if (op.hv) {
      params.push({ name: "hv", in: "query", required: false, schema: { type: "string" }, description: "Hypervisor name (multi-node setups)" });
    }
    const operation: Record<string, unknown> = {
      tags: [op.tag],
      summary: op.summary,
      "x-roles": op.roles,
      parameters: params.length ? params : undefined,
      responses: {
        "200": { description: "OK - {ok:true, …}" },
        "400": { description: "Bad request - {ok:false, error}" },
        "401": { description: "Missing/invalid bearer" },
        "403": { description: "Role or ownership insufficient" },
        "429": { description: "Rate-limited" },
      },
    };
    if (op.body) {
      operation.requestBody = {
        required: false,
        content: { "application/json": { schema: { type: "object", description: op.body } } },
      };
    }
    if (!op.roles.includes("public")) {
      operation.security = [{ bearerAuth: [] }];
    } else {
      operation.security = [];
    }
    (paths[op.path] ??= {})[op.m] = operation;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "KisaVM API",
      version: APP_VERSION,
      description: "Multi-host QEMU/KVM dashboard API. Auth: Authorization: Bearer <key|session>, plus X-TOTP header when TOTP is enforced.",
    },
    servers: [{ url: "/", description: "This panel" }],
    tags: TAG_ORDER.map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "API key (vm_…) or 12h session token" },
        totpHeader: { type: "apiKey", in: "header", name: "X-TOTP", description: "6-digit code when TOTP is enforced" },
      },
    },
  };
}
