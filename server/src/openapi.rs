//! OpenAPI 3.1 document describing the whole HTTP API (port of
//! `src/openapi.ts`). Served at `GET /api/openapi.json`, rendered by `/docs`.
//! Keep in sync with `routes/*` + `http.rs` when adding endpoints.
//!
//! Fixes vs the TS table: `email-request` documented `{new_email}`
//! while the server reads `{email}`; `/api/openapi.json` itself was missing;
//! the own-account routes were documented for `user` only although admin
//! ACCOUNT sessions use them too (the gate is "account session", not role);
//! `PUT /api/hypervisors/{id}` did not mention the `{active}` toggle.

use serde_json::{Map, Value, json};

struct Op {
    m: &'static str,
    path: &'static str,
    tag: &'static str,
    summary: &'static str,
    roles: &'static [&'static str],
    /// Accepts `?hv=<name>` (multi-hypervisor).
    hv: bool,
    /// Short request-body hint shown in /docs.
    body: Option<&'static str>,
}

const PUBLIC: &[&str] = &["public"];
const ADMIN: &[&str] = &["admin"];
const ALL: &[&str] = &["admin", "reader", "user"];
const KEY: &[&str] = &["admin", "reader"];
/// Account session (role user OR admin with an account).
const ACCOUNT: &[&str] = &["user", "admin"];
const ADMIN_USER: &[&str] = &["admin", "user"];

macro_rules! op {
    ($m:literal, $p:literal, $t:literal, $s:literal, $r:expr) => {
        Op { m: $m, path: $p, tag: $t, summary: $s, roles: $r, hv: false, body: None }
    };
    ($m:literal, $p:literal, $t:literal, $s:literal, $r:expr, body $b:literal) => {
        Op { m: $m, path: $p, tag: $t, summary: $s, roles: $r, hv: false, body: Some($b) }
    };
    ($m:literal, $p:literal, $t:literal, $s:literal, $r:expr, hv) => {
        Op { m: $m, path: $p, tag: $t, summary: $s, roles: $r, hv: true, body: None }
    };
    ($m:literal, $p:literal, $t:literal, $s:literal, $r:expr, hv, body $b:literal) => {
        Op { m: $m, path: $p, tag: $t, summary: $s, roles: $r, hv: true, body: Some($b) }
    };
}

const OPS: &[Op] = &[
    // ---- Meta ----
    op!("get", "/api/openapi.json", "Misc", "This OpenAPI document (public)", PUBLIC),
    // ---- Onboarding (public, setupToken-gated) ----
    op!("get", "/api/onboarding", "Onboarding", "Onboarding state (public)", PUBLIC),
    op!("post", "/api/onboarding/admin", "Onboarding", "Create first admin account", PUBLIC, body "{first_name, last_name, email, password}"),
    op!("post", "/api/onboarding/hypervisor", "Onboarding", "Register first hypervisor (tested live)", PUBLIC, body "{setupToken, name, uri, ssh, pool}"),
    op!("post", "/api/onboarding/finish", "Onboarding", "Finish onboarding", PUBLIC, body "{setupToken}"),
    // ---- Auth: public login flows ----
    op!("post", "/api/auth/user-login", "Auth", "Login with email+password (+TOTP if set) → 12h session", PUBLIC, body "{email, password, totp?}"),
    op!("post", "/api/auth/set-password", "Auth", "Set password from invite/reset token (revokes the account's sessions)", PUBLIC, body "{token, password}"),
    op!("post", "/api/auth/reset-request", "Auth", "Request password-reset mail", PUBLIC, body "{email}"),
    op!("post", "/api/auth/login", "Auth", "API-key login (+TOTP) → 12h session", KEY, body "{totp?}"),
    // ---- Auth: session ----
    op!("get", "/api/auth/verify", "Auth", "Verify bearer → role + profile", ALL),
    op!("delete", "/api/auth/session", "Auth", "Revoke current session", ALL),
    op!("post", "/api/auth/claim-admin", "Auth", "Claim first admin account (API key only)", ADMIN, body "{first_name, last_name, email, password}"),
    // ---- Account: own profile (account session) ----
    op!("put", "/api/auth/profile", "Account", "Update own first/last name", ACCOUNT, body "{first_name, last_name}"),
    op!("post", "/api/auth/password", "Account", "Change own password (other sessions revoked)", ACCOUNT, body "{current, new}"),
    op!("get", "/api/auth/totp-setup", "Account", "Start TOTP enrollment (secret + otpauth URL)", ACCOUNT),
    op!("post", "/api/auth/totp-enable", "Account", "Confirm TOTP enrollment", ACCOUNT, body "{code}"),
    op!("post", "/api/auth/totp-disable", "Account", "Disable TOTP (password required)", ACCOUNT, body "{password}"),
    op!("post", "/api/auth/email-request", "Account", "Request email change (code by mail)", ACCOUNT, body "{email}"),
    op!("post", "/api/auth/email-confirm", "Account", "Confirm email change", ACCOUNT, body "{code}"),
    op!("get", "/api/auth/ssh-keys", "Account", "List own SSH keys (serial console auth)", ACCOUNT),
    op!("post", "/api/auth/ssh-keys", "Account", "Add own SSH key", ACCOUNT, body "{key, label?}"),
    op!("delete", "/api/auth/ssh-keys/{id}", "Account", "Delete own SSH key", ACCOUNT),
    op!("get", "/api/auth/sessions", "Account", "List own sessions", ACCOUNT),
    op!("delete", "/api/auth/sessions", "Account", "Revoke own sessions (?all=1 keeps current)", ACCOUNT),
    op!("put", "/api/auth/sessions/{id}", "Account", "Rename own session", ACCOUNT, body "{label}"),
    op!("delete", "/api/auth/sessions/{id}", "Account", "Revoke own session (not current)", ACCOUNT),
    op!("post", "/api/auth/avatar", "Account", "Upload own avatar (multipart field `avatar`, png/jpeg/webp ≤512K)", ACCOUNT),
    op!("delete", "/api/auth/avatar", "Account", "Delete own avatar", ACCOUNT),
    op!("get", "/api/avatar/me", "Account", "Get own avatar image", ACCOUNT),
    op!("get", "/api/avatar/{id}", "Account", "Get avatar by user id (auth-free img URL)", &["public", "admin", "reader", "user"]),
    // ---- Personal access tokens (creation / revocation: session only)
    op!("get", "/api/auth/scopes", "Account", "Scope catalogue the caller's role may grant (FR/EN labels)", ALL),
    op!("get", "/api/auth/tokens", "Account", "List own personal access tokens (never the secret)", ACCOUNT),
    op!("post", "/api/auth/tokens", "Account", "Create a personal access token - the secret is returned ONCE (max 20 active)", ACCOUNT, body "{name, scopes:[…], expiresInDays? | expiresAt?(ms)}"),
    op!("delete", "/api/auth/tokens/{id}", "Account", "Revoke own personal access token", ACCOUNT),
    op!("get", "/api/users/{id}/tokens", "Users", "List an account's personal access tokens", ADMIN),
    op!("delete", "/api/users/{id}/tokens/{tokenId}", "Users", "Revoke an account's personal access token", ADMIN),
    // ---- Users (admin) ----
    op!("get", "/api/users", "Users", "List accounts (+ owned VMs)", ADMIN),
    op!("post", "/api/users", "Users", "Create account (invite mail)", ADMIN, body "{email, role?, first_name?, last_name?}"),
    op!("put", "/api/users/{id}", "Users", "Edit profile, email, role", ADMIN, body "{first_name?, last_name?, email?, role?}"),
    op!("post", "/api/users/{id}/reset", "Users", "Send reset link + revoke sessions", ADMIN),
    op!("post", "/api/users/{id}/invite", "Users", "Resend invite", ADMIN),
    op!("post", "/api/users/{id}/enable", "Users", "Reactivate account", ADMIN),
    op!("delete", "/api/users/{id}", "Users", "Disable account + revoke sessions (?hard=true deletes, &transfer=<id>)", ADMIN),
    op!("put", "/api/users/{id}/vms", "Users", "Desired-state VM assignment (+quotas, max 100)", ADMIN, body "{vms:[{vm, quota?}]}"),
    op!("get", "/api/users/{id}/ssh-keys", "Users", "List account SSH keys", ADMIN),
    op!("post", "/api/users/{id}/ssh-keys", "Users", "Add account SSH key", ADMIN, body "{key, label?}"),
    op!("delete", "/api/users/{id}/ssh-keys/{keyId}", "Users", "Delete account SSH key", ADMIN),
    op!("post", "/api/smtp-test", "Users", "Send SMTP test mail", ADMIN, body "{to}"),
    // ---- VMs ----
    op!("get", "/api/vms", "VMs", "List VMs (scoped to owned VMs for user role)", ALL, hv),
    op!("post", "/api/vms", "VMs", "Create VM (or pending:true reservation)", ADMIN, hv, body "{name, iso?, method?, diskSize?, memory?, cpu?, owner?, backupQuota?, network? (admin, default: default)}"),
    op!("post", "/api/vms/define", "VMs", "Adopt existing libvirt XML", ADMIN, hv, body "{xml, name?, owner?}"),
    op!("get", "/api/vms/pending", "VMs", "List pending reservations (own only for user)", ADMIN_USER, hv),
    op!("get", "/api/vms/pending/{id}/images", "VMs", "What a reservation can be installed from: ISO library + cloud images with `present` (owner or admin)", ADMIN_USER, hv),
    op!("post", "/api/vms/pending/{id}/setup", "VMs", "Finalize reserved VM (owner installs software)", ADMIN_USER, hv, body "{method, iso?, cloud?}"),
    op!("delete", "/api/vms/pending/{id}", "VMs", "Cancel reservation (owner or admin)", ADMIN_USER, hv),
    op!("post", "/api/vms/{name}/action", "VMs", "Power action (user: start/shutdown/reboot/suspend/resume on owned VMs)", ADMIN_USER, hv, body "{action}"),
    op!("post", "/api/vms/{name}/config", "VMs", "Set CPU/RAM (next boot)", ADMIN, hv, body "{cpu?, memory?}"),
    op!("get", "/api/vms/{name}/stats", "VMs", "Instant counters (domstats/dommemstat)", ALL, hv),
    op!("get", "/api/vms/{name}/history", "VMs", "Metrics history (?range=live|1h|24h|7d)", ALL, hv),
    op!("post", "/api/vms/{name}/stats-ticket", "VMs", "Ticket for /ws/stats", ADMIN_USER, hv),
    op!("post", "/api/vms/{name}/serial-ticket", "VMs", "Ticket for serial WS", ADMIN_USER, hv),
    op!("post", "/api/vms/{name}/console", "VMs", "Ephemeral noVNC/SPICE URL + token", ADMIN_USER, hv, body "{viewOnly?}"),
    op!("get", "/api/vms/{name}/schedule", "VMs", "Get HH:MM + days schedule", ADMIN, hv),
    op!("put", "/api/vms/{name}/schedule", "VMs", "Set HH:MM + days schedule", ADMIN, hv, body "{entries}"),
    op!("get", "/api/vms/{name}/xml", "VMs", "Raw dumpxml", ALL, hv),
    op!("post", "/api/vms/{name}/migrate", "VMs", "Live migration → tracked job", ADMIN, hv, body "{dest?}"),
    op!("put", "/api/vms/{name}/quota", "VMs", "Backup quota (0-100)", ADMIN, hv, body "{max}"),
    op!("put", "/api/vms/{name}/rename", "VMs", "Rename display name (unique)", ADMIN, hv, body "{display}"),
    op!("put", "/api/vms/{name}/meta", "VMs", "Edit description", ADMIN, hv, body "{description}"),
    op!("put", "/api/vms/{name}/ssh-user", "VMs", "Guest user of the SSH command (\"\" clears)", ADMIN_USER, hv, body "{sshUser}"),
    op!("put", "/api/vms/{name}/owner", "VMs", "Reassign owner (null = unassign)", ADMIN, hv, body "{owner}"),
    op!("get", "/api/vms/{name}/disks", "VMs", "File disks with virtual/used sizes", ADMIN, hv),
    op!("post", "/api/vms/{name}/disks/resize", "VMs", "Grow disk (shutoff VM, grow-only)", ADMIN, hv, body "{target?, size}"),
    op!("post", "/api/vms/{name}/reinstall", "VMs", "Destroy + reserve identical pending setup (owner reconfigures)", ADMIN_USER, hv),
    op!("delete", "/api/vms/{name}", "VMs", "Destroy + undefine (+disk unless ?deleteStorage=false; releases its public IP)", ADMIN, hv),
    op!("get", "/api/vms/{name}/public-ip", "Public IPs", "Public IP of this VM ({address, internal} or null; full row for admins)", ALL, hv),
    op!("post", "/api/vms/{name}/public-ip", "Public IPs", "Assign a free public IP to this VM (node of the edge only)", ADMIN, hv, body "{address, dedicated?, internal?}"),
    op!("delete", "/api/vms/{name}/public-ip", "Public IPs", "Release this VM's public IP (?force=1 when the edge is unreachable)", ADMIN, hv),
    // ---- Backups (user: owned VMs) ----
    op!("get", "/api/vms/{name}/backups", "Backups", "List qcow2 backups", ALL, hv),
    op!("post", "/api/vms/{name}/backups", "Backups", "Run backup (stopped VM, rotation)", ADMIN_USER, hv),
    op!("post", "/api/vms/{name}/backups/{f}/restore", "Backups", "Restore backup (stopped VM)", ADMIN_USER, hv),
    op!("delete", "/api/vms/{name}/backups/{f}", "Backups", "Delete backup", ADMIN_USER, hv),
    // ---- Snapshots (admin) ----
    op!("get", "/api/vms/{name}/snapshots", "Snapshots", "List snapshots", ADMIN, hv),
    op!("post", "/api/vms/{name}/snapshots", "Snapshots", "Create snapshot", ADMIN, hv, body "{name, diskOnly?}"),
    op!("post", "/api/vms/{name}/snapshots/{s}/revert", "Snapshots", "Revert snapshot", ADMIN, hv),
    op!("delete", "/api/vms/{name}/snapshots/{s}", "Snapshots", "Delete snapshot", ADMIN, hv),
    // ---- Containers (Incus / LXC; 503 on a node without Incus) ----
    op!("get", "/api/containers", "Containers", "List containers (scoped to owned containers for user role)", ALL, hv),
    op!("get", "/api/containers/images", "Containers", "Curated image catalog", ADMIN, hv),
    op!("post", "/api/containers", "Containers", "Create container (incus launch; SSH keys via cloud-init on /cloud images)", ADMIN, hv, body "{name, image, cpu, memory, disk, owner?, description?, expiresAt?, sshKeys?}"),
    op!("get", "/api/containers/{name}", "Containers", "Container + selected Incus config", ALL, hv),
    op!("post", "/api/containers/{name}/action", "Containers", "Power action (start/stop/restart/freeze/unfreeze/kill)", ADMIN_USER, hv, body "{action}"),
    op!("put", "/api/containers/{name}/limits", "Containers", "Live CPU/RAM limits, grow root disk", ADMIN, hv, body "{cpu?, memory?, disk?}"),
    op!("put", "/api/containers/{name}/owner", "Containers", "Reassign owner (null = unassign)", ADMIN, hv, body "{owner}"),
    op!("put", "/api/containers/{name}/meta", "Containers", "Edit description / expiry", ADMIN, hv, body "{description?, expiresAt?}"),
    op!("get", "/api/containers/{name}/snapshots", "Containers", "List snapshots", ALL, hv),
    op!("post", "/api/containers/{name}/snapshots", "Containers", "Create snapshot (user: limited by quota)", ADMIN_USER, hv, body "{name}"),
    op!("post", "/api/containers/{name}/snapshots/{s}/restore", "Containers", "Restore snapshot", ADMIN_USER, hv),
    op!("delete", "/api/containers/{name}/snapshots/{s}", "Containers", "Delete snapshot", ADMIN_USER, hv),
    op!("post", "/api/containers/{name}/shell-ticket", "Containers", "Ticket for /ws/ct-shell (incus exec)", ADMIN_USER, hv),
    op!("delete", "/api/containers/{name}", "Containers", "Force stop + delete (+ owner/name/meta rows)", ADMIN, hv),
    // ---- ISOs + cloud images (admin) ----
    op!("get", "/api/isos", "ISOs", "List ISOs on hypervisor", ADMIN, hv),
    op!("post", "/api/isos/upload", "ISOs", "Streamed upload (octet-stream + X-Filename)", ADMIN, hv),
    op!("post", "/api/isos/fetch", "ISOs", "Download .iso/.torrent/magnet URL (SSRF-guarded, aria2c for torrents)", ADMIN, hv, body "{url, filename?}"),
    op!("get", "/api/isos/downloads", "ISOs", "In-progress downloads", ADMIN, hv),
    op!("get", "/api/cloud-images", "ISOs", "Cloud base-image inventory", ADMIN, hv),
    op!("post", "/api/cloud-images/fetch", "ISOs", "Fetch cloud base image (checksum-verified)", ADMIN, hv, body "{distro, pool?}"),
    // ---- Networks + pools ----
    op!("get", "/api/networks", "Networks", "List virtual networks", KEY, hv),
    op!("post", "/api/networks", "Networks", "Create NAT network", ADMIN, hv, body "{name, subnet}"),
    op!("post", "/api/networks/{net}/{action}", "Networks", "start|destroy|autostart|noautostart", ADMIN, hv),
    op!("get", "/api/pools", "Networks", "Storage pools + usage", ADMIN, hv),
    // ---- Hypervisors ----
    op!("get", "/api/hypervisors", "Hypervisors", "List nodes (URIs admin-only)", ALL),
    op!("post", "/api/hypervisors", "Hypervisors", "Add node (inactive until trust)", ADMIN, body "{name, uri, ssh, pool}"),
    op!("get", "/api/hypervisors/{id}", "Hypervisors", "Node detail", ADMIN),
    op!("put", "/api/hypervisors/{id}", "Hypervisors", "Update node, or toggle it with {active} alone", ADMIN, body "{name?, uri?, ssh?, pool?} | {active}"),
    op!("delete", "/api/hypervisors/{id}", "Hypervisors", "Delete node (refused while it hosts domains)", ADMIN),
    op!("post", "/api/hypervisors/{id}/test", "Hypervisors", "Probe node (virsh + host key fingerprint)", ADMIN),
    op!("post", "/api/hypervisors/{id}/trust", "Hypervisors", "Pin host key + activate", ADMIN, body "{fingerprint}"),
    op!("post", "/api/hypervisors/reload", "Hypervisors", "Reload nodes from DB", ADMIN),
    // ---- Public IPs: edges (relay VPS) + addresses (global, admin) ----
    op!("get", "/api/edges", "Public IPs", "List edges (+ publicKey, counts, last sync)", ADMIN),
    op!("post", "/api/edges", "Public IPs", "Add edge (node network checked, SSH key generated, inactive until trust)", ADMIN, body "{name, ssh, node, subnet, network, outIface?, wgIface?}"),
    op!("get", "/api/edges/helper", "Public IPs", "Download the edge helper script (sha256 in GET /api/edges)", ADMIN),
    op!("get", "/api/edges/{id}", "Public IPs", "Edge detail", ADMIN),
    op!("put", "/api/edges/{id}", "Public IPs", "Update edge, or toggle it with {active} alone (node/subnet/network locked while addresses are assigned)", ADMIN, body "{name?, ssh?, node?, subnet?, network?, outIface?, wgIface?} | {active}"),
    op!("delete", "/api/edges/{id}", "Public IPs", "Delete edge (refused while it carries addresses)", ADMIN),
    op!("post", "/api/edges/{id}/test", "Public IPs", "Host key fingerprint + `kisavm-edge check` findings once trusted", ADMIN),
    op!("post", "/api/edges/{id}/trust", "Public IPs", "Pin the edge host key + activate", ADMIN, body "{fingerprint}"),
    op!("post", "/api/edges/{id}/sync", "Public IPs", "Push the desired state again (`kisavm-edge apply`)", ADMIN),
    op!("get", "/api/edges/{id}/status", "Public IPs", "`kisavm-edge status` (table loaded, managed addresses)", ADMIN),
    op!("get", "/api/public-ips", "Public IPs", "List public IPs (+ edgeName, vmName)", ADMIN),
    op!("post", "/api/public-ips", "Public IPs", "Register a public IPv4 on an edge", ADMIN, body "{address, edgeId, label?, notes?}"),
    op!("get", "/api/public-ips/{addr}", "Public IPs", "Public IP detail", ADMIN),
    op!("put", "/api/public-ips/{addr}", "Public IPs", "Label / notes, edge while free", ADMIN, body "{label?, notes?, edgeId?}"),
    op!("delete", "/api/public-ips/{addr}", "Public IPs", "Delete a free public IP", ADMIN),
    op!("post", "/api/public-ips/{addr}/assign", "Public IPs", "Assign to a VM: DHCP reservation, NIC on the edge network, edge state", ADMIN, body "{vm, dedicated?, internal?}"),
    op!("post", "/api/public-ips/{addr}/release", "Public IPs", "Release (edge first; refused if unreachable unless force)", ADMIN, body "{force?}"),
    // ---- Host / jobs / misc ----
    op!("get", "/api/host/stats", "Host", "CPU/RAM/pool/network/uptime", ADMIN, hv),
    op!("get", "/api/host/net-history", "Host", "Background interface throughput (?range=live|1h|24h|7d)", ADMIN, hv),
    op!("get", "/api/jobs/{id}", "Jobs", "Backup/migration job status", ALL),
    op!("get", "/api/audit", "Misc", "Server audit log (?limit=)", ADMIN),
    op!("get", "/api/tests/status", "Misc", "Test-suite health report", ADMIN),
    op!("post", "/api/live-ticket", "Misc", "Ticket for /ws/live inventory channel", ALL, hv),
];

const TAG_ORDER: [&str; 15] = ["Onboarding", "Auth", "Account", "Users", "VMs", "Backups", "Snapshots", "Containers", "ISOs", "Networks", "Public IPs", "Hypervisors", "Host", "Jobs", "Misc"];

/// `{name}` path parameters, in order.
fn path_params(path: &str) -> Vec<&str> {
    path.split('/').filter_map(|s| s.strip_prefix('{').and_then(|s| s.strip_suffix('}'))).collect()
}

const DESCRIPTION: &str = "Multi-host QEMU/KVM + LXC dashboard API.

## Authentication
`Authorization: Bearer <credential>`, one of:
- **session** - returned by `POST /api/auth/user-login` (account) or `POST /api/auth/login` (API key);
- **API key** - `vm_…` server key (`admin` or `reader`), plus the `X-TOTP` header when TOTP is enforced;
- **personal access token (PAT)** - `kvm_pat_<id>_<secret>`, created by an account in Settings → API tokens (shown once). No `X-TOTP`.

## Permissions of a personal access token
1. **Role** - the owner's *current* role, read on every request (`admin` or `user`). A disabled account's tokens stop working; a password reset or a disabled account revokes them.
2. **Scopes the role allows** - `user` accounts may hold the `user` scopes; admins may also hold the `admin:*` scopes (catalogue: `x-kisavm-scopes` at the root of this document, `GET /api/auth/scopes`).
3. **Effective scopes** = token scopes ∩ scopes the role allows: an admin token whose owner is demoted loses its `admin:*` scopes immediately.
4. **Operation** - each operation lists the scope a PAT needs (`x-kisavm-scopes`, `patAuth` requirement) and the roles that can hold it (`x-kisavm-roles`). Operations without a scope (credentials, sessions, token management) are session-only; anything else is refused to PATs (fail closed).
5. **Ownership** - unchanged: a `user` token only ever reaches the machines assigned to its account.

Denied scope → `403 token scope required: <scope>` (audited, rate-limited).";

pub fn document() -> Value {
    let mut paths: Map<String, Value> = Map::new();
    for op in OPS {
        let mut params: Vec<Value> = path_params(op.path)
            .into_iter()
            .map(|n| json!({ "name": n, "in": "path", "required": true, "schema": { "type": "string" }, "description": "Path parameter" }))
            .collect();
        if op.hv {
            params.push(json!({ "name": "hv", "in": "query", "required": false, "schema": { "type": "string" }, "description": "Hypervisor name (multi-node setups)" }));
        }
        let public = op.roles.contains(&"public");
        // PAT requirements come from scopes::ROUTES (an operation missing
        // there is session-only, like the gateway does).
        let access = crate::scopes::rule_of(op.m, op.path).map(|r| r.access).unwrap_or(crate::scopes::Access::Session);
        let (pat_scopes, security) = match access {
            _ if public => (vec![], json!([])),
            crate::scopes::Access::Scope(s) => (vec![s], json!([{ "sessionAuth": [] }, { "apiKeyAuth": [] }, { "patAuth": [s] }])),
            _ => (vec![], json!([{ "sessionAuth": [] }, { "apiKeyAuth": [] }])),
        };
        let mut o = json!({
            "tags": [op.tag],
            "summary": op.summary,
            "x-roles": op.roles,
            "x-kisavm-scopes": pat_scopes,
            "x-kisavm-roles": crate::scopes::pat_roles(access),
            "responses": {
                "200": { "description": "OK - {ok:true, …}" },
                "400": { "description": "Bad request - {ok:false, error}" },
                "401": { "description": "Missing/invalid bearer" },
                "403": { "description": "Role, ownership or token scope insufficient" },
                "429": { "description": "Rate-limited" },
            },
            "security": security,
        });
        if !params.is_empty() {
            o["parameters"] = Value::Array(params);
        }
        if let Some(b) = op.body {
            o["requestBody"] = json!({ "required": false, "content": { "application/json": { "schema": { "type": "object", "description": b } } } });
        }
        let entry = paths.entry(op.path.to_string()).or_insert_with(|| json!({}));
        entry[op.m] = o;
    }
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "KisaVM API",
            "version": crate::config::cfg().app_version,
            "description": DESCRIPTION,
        },
        "servers": [{ "url": "/", "description": "This panel" }],
        "tags": TAG_ORDER.iter().map(|n| json!({ "name": n })).collect::<Vec<_>>(),
        "paths": paths,
        "x-kisavm-scopes": crate::scopes::SCOPES.iter().map(crate::scopes::scope_json).collect::<Vec<_>>(),
        "components": {
            "securitySchemes": {
                "sessionAuth": { "type": "http", "scheme": "bearer", "description": "Account session token (sign-in); no X-TOTP needed" },
                "apiKeyAuth": { "type": "http", "scheme": "bearer", "description": "Server API key (vm_…, admin or reader), plus X-TOTP when TOTP is enforced" },
                "patAuth": { "type": "http", "scheme": "bearer", "bearerFormat": "kvm_pat_<id>_<secret>", "description": "Personal access token of an account; the requirement lists the scope it needs (x-kisavm-scopes)" },
                "totpHeader": { "type": "apiKey", "in": "header", "name": "X-TOTP", "description": "6-digit code when TOTP is enforced (API keys only)" },
            },
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn document_is_well_formed() {
        let d = document();
        assert_eq!(d["openapi"], "3.1.0");
        let text = serde_json::to_string(&d).unwrap();
        let back: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(back, d);
        let tags: HashSet<&str> = TAG_ORDER.iter().copied().collect();
        let paths = d["paths"].as_object().unwrap();
        assert!(paths.len() > 70);
        for (p, item) in paths {
            assert!(p.starts_with("/api/"), "{p}");
            let ops = item.as_object().unwrap();
            assert!(!ops.is_empty(), "{p} has no method");
            for (m, o) in ops {
                assert!(["get", "post", "put", "delete"].contains(&m.as_str()), "{p} {m}");
                assert!(tags.contains(o["tags"][0].as_str().unwrap()), "{p} {m}");
                assert!(!o["x-roles"].as_array().unwrap().is_empty());
                assert!(o["responses"]["200"].is_object());
                // Every {param} in the path is declared.
                for name in path_params(p) {
                    assert!(o["parameters"].as_array().unwrap().iter().any(|x| x["name"] == name && x["in"] == "path"), "{p} {m} {name}");
                }
            }
        }
    }

    #[test]
    fn no_duplicate_operations() {
        let mut seen = HashSet::new();
        for op in OPS {
            assert!(seen.insert((op.m, op.path)), "duplicate {} {}", op.m, op.path);
        }
    }

    #[test]
    fn documents_actual_contract() {
        let d = document();
        let p = &d["paths"];
        // A-19 drift fixes.
        assert_eq!(p["/api/auth/email-request"]["post"]["requestBody"]["content"]["application/json"]["schema"]["description"], "{email}");
        assert!(p["/api/openapi.json"]["get"].is_object());
        assert_eq!(p["/api/openapi.json"]["get"]["security"], json!([]));
        assert!(p["/api/auth/ssh-keys"]["get"]["x-roles"].as_array().unwrap().contains(&json!("admin")));
        // Public routes of http.rs are documented as public.
        for path in ["/api/auth/user-login", "/api/auth/set-password", "/api/auth/reset-request", "/api/onboarding/admin", "/api/onboarding/hypervisor", "/api/onboarding/finish"] {
            assert_eq!(p[path]["post"]["security"], json!([]), "{path}");
        }
        assert_eq!(p["/api/users"]["get"]["security"][0]["sessionAuth"], json!([]));
        assert!(p["/api/vms"]["get"]["parameters"].as_array().unwrap().iter().any(|x| x["name"] == "hv"));
    }

    /// The PAT route table and the documented operations are the same set:
    /// a new endpoint must say what a token needs (or that it is
    /// session-only), and a rule cannot outlive its endpoint.
    #[test]
    fn every_operation_has_a_scope_rule_and_vice_versa() {
        let ops: HashSet<(&str, &str)> = OPS.iter().map(|o| (o.m, o.path)).collect();
        let rules: HashSet<(&str, &str)> = crate::scopes::ROUTES.iter().map(|r| (r.m, r.path)).collect();
        let undocumented: Vec<_> = rules.difference(&ops).collect();
        let unruled: Vec<_> = ops.difference(&rules).collect();
        assert!(undocumented.is_empty(), "rules without an OpenAPI operation: {undocumented:?}");
        assert!(unruled.is_empty(), "operations without a scope rule in scopes::ROUTES: {unruled:?}");
        // Public operations agree on both sides.
        for op in OPS {
            let public = op.roles.contains(&"public") && op.roles.len() == 1;
            let rule = crate::scopes::rule_of(op.m, op.path).unwrap();
            if public {
                assert_eq!(rule.access, crate::scopes::Access::Public, "{} {}", op.m, op.path);
            }
        }
    }

    #[test]
    fn scopes_are_documented_per_operation() {
        let d = document();
        let p = &d["paths"];
        let vm = &p["/api/vms/{name}/action"]["post"];
        assert_eq!(vm["x-kisavm-scopes"], json!(["vms:power"]));
        assert_eq!(vm["x-kisavm-roles"], json!(["user", "admin"]));
        assert_eq!(vm["security"][2]["patAuth"], json!(["vms:power"]));
        let a = &p["/api/audit"]["get"];
        assert_eq!((a["x-kisavm-scopes"].clone(), a["x-kisavm-roles"].clone()), (json!(["admin:audit"]), json!(["admin"])));
        // Session-only: no patAuth requirement.
        let t = &p["/api/auth/tokens"]["post"];
        assert_eq!(t["x-kisavm-scopes"], json!([]));
        assert!(t["security"].as_array().unwrap().iter().all(|s| s.get("patAuth").is_none()));
        // Every non-public operation carries the session requirement; every
        // scope named in an operation exists in the root catalogue.
        let catalogue: HashSet<String> = d["x-kisavm-scopes"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap().to_string()).collect();
        assert_eq!(catalogue.len(), crate::scopes::SCOPES.len());
        for (path, item) in p.as_object().unwrap() {
            for (m, o) in item.as_object().unwrap() {
                for s in o["x-kisavm-scopes"].as_array().unwrap() {
                    assert!(catalogue.contains(s.as_str().unwrap()), "{m} {path}");
                }
            }
        }
        for k in ["sessionAuth", "apiKeyAuth", "patAuth"] {
            assert!(d["components"]["securitySchemes"][k].is_object(), "{k}");
        }
        assert!(d["info"]["description"].as_str().unwrap().contains("token scopes ∩"));
    }
}
