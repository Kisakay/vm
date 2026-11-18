//! Personal access token (PAT) permissions - the single source of truth.
//!
//! * [`SCOPES`]: the scope catalogue (id, level, FR/EN label + description).
//!   `user`-level scopes can be held by any account; `admin`-level scopes
//!   only by an account whose CURRENT role is admin. There is no wildcard:
//!   the panel's "select all" button just ticks every allowed scope.
//! * [`ROUTES`]: every API operation → what a PAT needs to call it
//!   ([`Access::Scope`]), or [`Access::Session`] (never reachable with a
//!   PAT: credentials, sessions, token management) or [`Access::Public`].
//!   The gateway (`http.rs` → `pat::check_scope`) denies any request that
//!   matches no entry (fail closed), and the OpenAPI document derives
//!   `security`, `x-kisavm-scopes` and `x-kisavm-roles` from this table -
//!   a test asserts it covers exactly the documented operations.
//!
//! Permission logic for a PAT request:
//! role (fresh from the DB) → scopes that role may hold → token scopes ∩
//! those → required scope of the route → ownership checks of the route
//! (unchanged: a `user` token only ever reaches the account's machines).

use crate::types::Role;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    User,
    Admin,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::User => "user",
            Level::Admin => "admin",
        }
    }
}

pub struct ScopeDef {
    pub id: &'static str,
    pub level: Level,
    pub fr: (&'static str, &'static str),
    pub en: (&'static str, &'static str),
}

macro_rules! scope {
    ($id:literal, $lvl:ident, $fr:literal, $frd:literal, $en:literal, $end:literal) => {
        ScopeDef { id: $id, level: Level::$lvl, fr: ($fr, $frd), en: ($en, $end) }
    };
}

/// The catalogue, in display order (user scopes first).
pub const SCOPES: &[ScopeDef] = &[
    scope!("account:read", User, "Account (read)", "Profile, role, SSH keys, node list and the account's tokens.", "Account (read)", "Profile, role, SSH keys, node list and the account's tokens."),
    scope!("vms:read", User, "VMs (read)", "Inventory, reservations, counters, history, XML and job tracking.", "VMs (read)", "Inventory, reservations, counters, history, XML and job tracking."),
    scope!("vms:power", User, "VMs (power)", "Start, shut down, reboot, suspend, resume.", "VMs (power)", "Start, shut down, reboot, suspend, resume."),
    scope!("vms:install", User, "VMs (install)", "List a reservation's images, finish or cancel it, reinstall a VM (wipes its disk).", "VMs (install)", "List a reservation's images, finish or cancel it, reinstall a VM (wipes its disk)."),
    scope!("vms:console", User, "VMs (console)", "Graphical console (noVNC/SPICE) and serial console.", "VMs (console)", "Graphical console (noVNC/SPICE) and serial console."),
    scope!("vms:backups", User, "VMs (backups)", "List, run, restore and delete backups.", "VMs (backups)", "List, run, restore and delete backups."),
    scope!("containers:read", User, "Containers (read)", "Container inventory and configuration.", "Containers (read)", "Container inventory and configuration."),
    scope!("containers:power", User, "Containers (power)", "Start, stop, restart, freeze, unfreeze.", "Containers (power)", "Start, stop, restart, freeze, unfreeze."),
    scope!("containers:shell", User, "Containers (shell)", "Open a shell inside a container.", "Containers (shell)", "Open a shell inside a container."),
    scope!("containers:snapshots", User, "Containers (snapshots)", "List, take, restore and delete snapshots.", "Containers (snapshots)", "List, take, restore and delete snapshots."),
    scope!("admin:vms", Admin, "Admin · VMs", "Create, adopt, configure, reassign, migrate, resize and delete VMs; snapshots and schedules.", "Admin · VMs", "Create, adopt, configure, reassign, migrate, resize and delete VMs; snapshots and schedules."),
    scope!("admin:containers", Admin, "Admin · containers", "Create, limit, reassign and delete containers.", "Admin · containers", "Create, limit, reassign and delete containers."),
    scope!("admin:users", Admin, "Admin · accounts", "Manage accounts, their machines and SSH keys; list their tokens.", "Admin · accounts", "Manage accounts, their machines and SSH keys; list their tokens."),
    scope!("admin:nodes", Admin, "Admin · nodes", "Add, probe, trust, edit and remove hypervisors.", "Admin · nodes", "Add, probe, trust, edit and remove hypervisors."),
    scope!("admin:isos", Admin, "Admin · ISOs", "ISO library, uploads, downloads and cloud images.", "Admin · ISOs", "ISO library, uploads, downloads and cloud images."),
    scope!("admin:networks", Admin, "Admin · networks", "Virtual networks and storage pools.", "Admin · networks", "Virtual networks and storage pools."),
    scope!("admin:public-ips", Admin, "Admin · public IPs", "Edges (relay VPSes), public addresses, assigning and releasing them on VMs.", "Admin · public IPs", "Edges (relay VPSes), public addresses, assigning and releasing them on VMs."),
    scope!("admin:audit", Admin, "Admin · log", "Read the audit log.", "Admin · audit", "Read the audit log."),
    scope!("admin:host", Admin, "Admin · host", "Host statistics, network throughput, test status.", "Admin · host", "Host statistics, network throughput, test status."),
    scope!("admin:settings", Admin, "Admin · settings", "Server settings (mail test).", "Admin · settings", "Server settings (mail test)."),
];

pub fn scope_def(id: &str) -> Option<&'static ScopeDef> {
    SCOPES.iter().find(|s| s.id == id)
}

/// Highest scope level a role may hold (None: no PAT for this role -
/// PATs belong to accounts, which are `admin` or `user`).
pub fn max_level(role: Role) -> Option<Level> {
    match role {
        Role::Admin => Some(Level::Admin),
        Role::User => Some(Level::User),
        Role::Reader => None,
    }
}

pub fn role_allows(role: Role, scope: &str) -> bool {
    match (max_level(role), scope_def(scope)) {
        (Some(max), Some(d)) => d.level <= max,
        _ => false,
    }
}

/// Scopes a role may hold, in catalogue order.
pub fn allowed_for(role: Role) -> Vec<&'static ScopeDef> {
    SCOPES.iter().filter(|s| role_allows(role, s.id)).collect()
}

/// Effective permissions of a token: its scopes ∩ what the owner's current
/// role allows (an admin token whose owner was demoted loses its admin
/// scopes on the next request). Unknown ids are dropped.
pub fn effective(token_scopes: &[String], role: Role) -> Vec<&'static str> {
    SCOPES.iter().filter(|s| token_scopes.iter().any(|t| t == s.id) && role_allows(role, s.id)).map(|s| s.id).collect()
}

/// Validate the scopes requested at creation: non-empty, known, allowed
/// for `role`; returned deduplicated in catalogue order.
pub fn check_requested(req: &[String], role: Role) -> Result<Vec<String>, String> {
    if req.is_empty() {
        return Err("at least one scope required".into());
    }
    for s in req {
        let Some(d) = scope_def(s) else { return Err(format!("unknown scope '{s}'")) };
        if !role_allows(role, d.id) {
            return Err(format!("scope '{s}' requires the admin role"));
        }
    }
    Ok(SCOPES.iter().filter(|d| req.iter().any(|r| r == d.id)).map(|d| d.id.to_string()).collect())
}

// ------------------------------------------------------------ route table

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// No authentication at all (handled before the gateway).
    Public,
    /// Session / API key only: a PAT is always refused.
    Session,
    /// A PAT needs this scope (on top of the route's own role/ownership rules).
    Scope(&'static str),
}

pub struct Rule {
    /// Lower-case method, as in the OpenAPI document.
    pub m: &'static str,
    /// OpenAPI-style path (`{param}` = one non-empty segment).
    pub path: &'static str,
    pub access: Access,
}

const fn r(m: &'static str, path: &'static str, access: Access) -> Rule {
    Rule { m, path, access }
}
use Access::{Public as P, Scope as S, Session as X};

/// Every API operation (same set as `openapi::OPS`, checked by a test).
pub const ROUTES: &[Rule] = &[
    // ---- public (before the gateway)
    r("get", "/api/openapi.json", P),
    r("get", "/api/onboarding", P),
    r("post", "/api/onboarding/admin", P),
    r("post", "/api/onboarding/hypervisor", P),
    r("post", "/api/onboarding/finish", P),
    r("post", "/api/auth/user-login", P),
    r("post", "/api/auth/set-password", P),
    r("post", "/api/auth/reset-request", P),
    r("get", "/api/avatar/{id}", P),
    // ---- auth & own account: credentials stay session-only
    r("post", "/api/auth/login", X),
    r("get", "/api/auth/verify", S("account:read")),
    r("delete", "/api/auth/session", X),
    r("post", "/api/auth/claim-admin", X),
    r("put", "/api/auth/profile", X),
    r("post", "/api/auth/password", X),
    r("get", "/api/auth/totp-setup", X),
    r("post", "/api/auth/totp-enable", X),
    r("post", "/api/auth/totp-disable", X),
    r("post", "/api/auth/email-request", X),
    r("post", "/api/auth/email-confirm", X),
    r("get", "/api/auth/ssh-keys", S("account:read")),
    r("post", "/api/auth/ssh-keys", X),
    r("delete", "/api/auth/ssh-keys/{id}", X),
    r("get", "/api/auth/sessions", X),
    r("delete", "/api/auth/sessions", X),
    r("put", "/api/auth/sessions/{id}", X),
    r("delete", "/api/auth/sessions/{id}", X),
    r("post", "/api/auth/avatar", X),
    r("delete", "/api/auth/avatar", X),
    r("get", "/api/avatar/me", S("account:read")),
    // ---- personal access tokens (creation / revocation: session only)
    r("get", "/api/auth/scopes", S("account:read")),
    r("get", "/api/auth/tokens", S("account:read")),
    r("post", "/api/auth/tokens", X),
    r("delete", "/api/auth/tokens/{id}", X),
    r("get", "/api/users/{id}/tokens", S("admin:users")),
    r("delete", "/api/users/{id}/tokens/{tokenId}", X),
    // ---- users
    r("get", "/api/users", S("admin:users")),
    r("post", "/api/users", S("admin:users")),
    r("put", "/api/users/{id}", S("admin:users")),
    r("post", "/api/users/{id}/reset", S("admin:users")),
    r("post", "/api/users/{id}/invite", S("admin:users")),
    r("post", "/api/users/{id}/enable", S("admin:users")),
    r("delete", "/api/users/{id}", S("admin:users")),
    r("put", "/api/users/{id}/vms", S("admin:users")),
    r("get", "/api/users/{id}/ssh-keys", S("admin:users")),
    r("post", "/api/users/{id}/ssh-keys", S("admin:users")),
    r("delete", "/api/users/{id}/ssh-keys/{keyId}", S("admin:users")),
    r("post", "/api/smtp-test", S("admin:settings")),
    // ---- VMs
    r("get", "/api/vms", S("vms:read")),
    r("post", "/api/vms", S("admin:vms")),
    r("post", "/api/vms/define", S("admin:vms")),
    r("get", "/api/vms/pending", S("vms:read")),
    r("get", "/api/vms/pending/{id}/images", S("vms:install")),
    r("post", "/api/vms/pending/{id}/setup", S("vms:install")),
    r("delete", "/api/vms/pending/{id}", S("vms:install")),
    r("post", "/api/vms/{name}/action", S("vms:power")),
    r("post", "/api/vms/{name}/config", S("admin:vms")),
    r("get", "/api/vms/{name}/stats", S("vms:read")),
    r("get", "/api/vms/{name}/history", S("vms:read")),
    r("post", "/api/vms/{name}/stats-ticket", S("vms:read")),
    r("post", "/api/vms/{name}/serial-ticket", S("vms:console")),
    r("post", "/api/vms/{name}/console", S("vms:console")),
    r("get", "/api/vms/{name}/schedule", S("admin:vms")),
    r("put", "/api/vms/{name}/schedule", S("admin:vms")),
    r("get", "/api/vms/{name}/xml", S("vms:read")),
    r("post", "/api/vms/{name}/migrate", S("admin:vms")),
    r("put", "/api/vms/{name}/quota", S("admin:vms")),
    r("put", "/api/vms/{name}/rename", S("admin:vms")),
    r("put", "/api/vms/{name}/meta", S("admin:vms")),
    r("put", "/api/vms/{name}/owner", S("admin:vms")),
    r("get", "/api/vms/{name}/disks", S("admin:vms")),
    r("post", "/api/vms/{name}/disks/resize", S("admin:vms")),
    r("post", "/api/vms/{name}/reinstall", S("vms:install")),
    r("delete", "/api/vms/{name}", S("admin:vms")),
    r("get", "/api/vms/{name}/backups", S("vms:backups")),
    r("post", "/api/vms/{name}/backups", S("vms:backups")),
    r("post", "/api/vms/{name}/backups/{f}/restore", S("vms:backups")),
    r("delete", "/api/vms/{name}/backups/{f}", S("vms:backups")),
    r("get", "/api/vms/{name}/snapshots", S("admin:vms")),
    r("post", "/api/vms/{name}/snapshots", S("admin:vms")),
    r("post", "/api/vms/{name}/snapshots/{s}/revert", S("admin:vms")),
    r("delete", "/api/vms/{name}/snapshots/{s}", S("admin:vms")),
    // ---- containers
    r("get", "/api/containers", S("containers:read")),
    r("get", "/api/containers/images", S("admin:containers")),
    r("post", "/api/containers", S("admin:containers")),
    r("get", "/api/containers/{name}", S("containers:read")),
    r("post", "/api/containers/{name}/action", S("containers:power")),
    r("put", "/api/containers/{name}/limits", S("admin:containers")),
    r("put", "/api/containers/{name}/owner", S("admin:containers")),
    r("put", "/api/containers/{name}/meta", S("admin:containers")),
    r("get", "/api/containers/{name}/snapshots", S("containers:snapshots")),
    r("post", "/api/containers/{name}/snapshots", S("containers:snapshots")),
    r("post", "/api/containers/{name}/snapshots/{s}/restore", S("containers:snapshots")),
    r("delete", "/api/containers/{name}/snapshots/{s}", S("containers:snapshots")),
    r("post", "/api/containers/{name}/shell-ticket", S("containers:shell")),
    r("delete", "/api/containers/{name}", S("admin:containers")),
    // ---- ISOs, cloud images
    r("get", "/api/isos", S("admin:isos")),
    r("post", "/api/isos/upload", S("admin:isos")),
    r("post", "/api/isos/fetch", S("admin:isos")),
    r("get", "/api/isos/downloads", S("admin:isos")),
    r("get", "/api/cloud-images", S("admin:isos")),
    r("post", "/api/cloud-images/fetch", S("admin:isos")),
    // ---- networks, pools
    r("get", "/api/networks", S("admin:networks")),
    r("post", "/api/networks", S("admin:networks")),
    r("post", "/api/networks/{net}/{action}", S("admin:networks")),
    r("get", "/api/pools", S("admin:networks")),
    // ---- public IPs (edges + addresses; VM-level view/assign/release)
    r("get", "/api/edges", S("admin:public-ips")),
    r("post", "/api/edges", S("admin:public-ips")),
    r("get", "/api/edges/helper", S("admin:public-ips")),
    r("get", "/api/edges/{id}", S("admin:public-ips")),
    r("put", "/api/edges/{id}", S("admin:public-ips")),
    r("delete", "/api/edges/{id}", S("admin:public-ips")),
    r("post", "/api/edges/{id}/test", S("admin:public-ips")),
    r("post", "/api/edges/{id}/trust", S("admin:public-ips")),
    r("post", "/api/edges/{id}/sync", S("admin:public-ips")),
    r("get", "/api/edges/{id}/status", S("admin:public-ips")),
    r("get", "/api/public-ips", S("admin:public-ips")),
    r("post", "/api/public-ips", S("admin:public-ips")),
    r("get", "/api/public-ips/{addr}", S("admin:public-ips")),
    r("put", "/api/public-ips/{addr}", S("admin:public-ips")),
    r("delete", "/api/public-ips/{addr}", S("admin:public-ips")),
    r("post", "/api/public-ips/{addr}/assign", S("admin:public-ips")),
    r("post", "/api/public-ips/{addr}/release", S("admin:public-ips")),
    r("get", "/api/vms/{name}/public-ip", S("vms:read")),
    r("post", "/api/vms/{name}/public-ip", S("admin:public-ips")),
    r("delete", "/api/vms/{name}/public-ip", S("admin:public-ips")),
    // ---- nodes
    r("get", "/api/hypervisors", S("account:read")),
    r("post", "/api/hypervisors", S("admin:nodes")),
    r("get", "/api/hypervisors/{id}", S("admin:nodes")),
    r("put", "/api/hypervisors/{id}", S("admin:nodes")),
    r("delete", "/api/hypervisors/{id}", S("admin:nodes")),
    r("post", "/api/hypervisors/{id}/test", S("admin:nodes")),
    r("post", "/api/hypervisors/{id}/trust", S("admin:nodes")),
    r("post", "/api/hypervisors/reload", S("admin:nodes")),
    // ---- host, jobs, misc
    r("get", "/api/host/stats", S("admin:host")),
    r("get", "/api/host/net-history", S("admin:host")),
    r("get", "/api/jobs/{id}", S("vms:read")),
    r("get", "/api/audit", S("admin:audit")),
    r("get", "/api/tests/status", S("admin:host")),
    r("post", "/api/live-ticket", S("vms:read")),
];

/// Number of literal segments of `pattern` when it matches `path`.
fn match_score(pattern: &str, path: &str) -> Option<usize> {
    let pp: Vec<&str> = pattern.trim_matches('/').split('/').collect();
    let xs: Vec<&str> = path.trim_matches('/').split('/').collect();
    if pp.len() != xs.len() {
        return None;
    }
    let mut lit = 0;
    for (p, x) in pp.iter().zip(&xs) {
        if p.starts_with('{') && p.ends_with('}') {
            if x.is_empty() {
                return None;
            }
        } else if p == x {
            lit += 1;
        } else {
            return None;
        }
    }
    Some(lit)
}

/// Rule of a request (`GET /api/containers/images` prefers the literal
/// entry over `/api/containers/{name}`). None = unknown operation.
pub fn rule_for(method: &str, path: &str) -> Option<&'static Rule> {
    let m = method.to_ascii_lowercase();
    let m = if m == "head" { "get".to_string() } else { m };
    ROUTES
        .iter()
        .filter(|r| r.m == m)
        .filter_map(|r| match_score(r.path, path).map(|s| (s, r)))
        .max_by_key(|(s, _)| *s)
        .map(|(_, r)| r)
}

/// Rule of a documented operation (exact pattern).
pub fn rule_of(method: &str, path: &str) -> Option<&'static Rule> {
    ROUTES.iter().find(|r| r.m == method && r.path == path)
}

/// Roles that may call an operation with a PAT (`x-kisavm-roles`).
pub fn pat_roles(a: Access) -> &'static [&'static str] {
    match a {
        Access::Scope(s) => match scope_def(s).map(|d| d.level) {
            Some(Level::User) => &["user", "admin"],
            Some(Level::Admin) => &["admin"],
            None => &[],
        },
        _ => &[],
    }
}

/// Catalogue as JSON (`GET /api/auth/scopes`, OpenAPI `x-kisavm-scopes`).
pub fn scope_json(d: &ScopeDef) -> serde_json::Value {
    serde_json::json!({
        "id": d.id,
        "level": d.level.as_str(),
        "label": { "fr": d.fr.0, "en": d.en.0 },
        "description": { "fr": d.fr.1, "en": d.en.1 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn catalogue_is_consistent() {
        let mut seen = HashSet::new();
        for s in SCOPES {
            assert!(seen.insert(s.id), "duplicate scope {}", s.id);
            assert!(!s.id.contains('*'), "no wildcard scope");
            let (area, verb) = s.id.split_once(':').expect("area:verb");
            assert!(!area.is_empty() && !verb.is_empty());
            assert_eq!(area == "admin", s.level == Level::Admin, "{}: admin:* ⇔ admin level", s.id);
            for t in [s.fr.0, s.fr.1, s.en.0, s.en.1] {
                assert!(!t.trim().is_empty(), "{}: empty label", s.id);
            }
        }
        // User scopes come first (display order).
        let first_admin = SCOPES.iter().position(|s| s.level == Level::Admin).unwrap();
        assert!(SCOPES[first_admin..].iter().all(|s| s.level == Level::Admin));
    }

    #[test]
    fn every_scope_is_used_and_every_rule_scope_exists() {
        for r in ROUTES {
            if let Access::Scope(s) = r.access {
                assert!(scope_def(s).is_some(), "{} {}: unknown scope {s}", r.m, r.path);
            }
        }
        for s in SCOPES {
            assert!(ROUTES.iter().any(|r| r.access == Access::Scope(s.id)), "scope {} grants nothing", s.id);
        }
    }

    #[test]
    fn no_duplicate_rules() {
        let mut seen = HashSet::new();
        for r in ROUTES {
            assert!(seen.insert((r.m, r.path)), "duplicate {} {}", r.m, r.path);
        }
    }

    #[test]
    fn roles_and_intersection() {
        assert!(role_allows(Role::Admin, "admin:vms"));
        assert!(role_allows(Role::Admin, "vms:read"));
        assert!(role_allows(Role::User, "vms:read"));
        assert!(!role_allows(Role::User, "admin:vms"));
        assert!(!role_allows(Role::Reader, "vms:read"));
        assert!(!role_allows(Role::Admin, "nope:x"));
        assert_eq!(allowed_for(Role::User).len(), SCOPES.iter().filter(|s| s.level == Level::User).count());
        assert_eq!(allowed_for(Role::Admin).len(), SCOPES.len());
        assert!(allowed_for(Role::Reader).is_empty());
        let tok: Vec<String> = ["admin:vms", "vms:read", "ghost:scope"].iter().map(|s| s.to_string()).collect();
        assert_eq!(effective(&tok, Role::Admin), vec!["vms:read", "admin:vms"]);
        // Demotion: admin scopes vanish, user scopes stay.
        assert_eq!(effective(&tok, Role::User), vec!["vms:read"]);
        assert!(effective(&tok, Role::Reader).is_empty());
    }

    #[test]
    fn requested_scopes_validation() {
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(check_requested(&[], Role::Admin).is_err());
        assert!(check_requested(&v(&["vms:*"]), Role::Admin).unwrap_err().contains("unknown"));
        assert!(check_requested(&v(&["admin:users"]), Role::User).unwrap_err().contains("admin role"));
        assert_eq!(check_requested(&v(&["vms:power", "account:read", "vms:power"]), Role::User).unwrap(), v(&["account:read", "vms:power"]));
        assert_eq!(check_requested(&v(&["admin:audit"]), Role::Admin).unwrap(), v(&["admin:audit"]));
    }

    #[test]
    fn route_matching() {
        let a = |m: &str, p: &str| rule_for(m, p).map(|r| r.access);
        assert_eq!(a("GET", "/api/vms"), Some(Access::Scope("vms:read")));
        assert_eq!(a("HEAD", "/api/vms"), Some(Access::Scope("vms:read")));
        assert_eq!(a("POST", "/api/vms/web/action"), Some(Access::Scope("vms:power")));
        assert_eq!(a("GET", "/api/containers/images"), Some(Access::Scope("admin:containers")));
        assert_eq!(a("GET", "/api/containers/web"), Some(Access::Scope("containers:read")));
        assert_eq!(a("GET", "/api/vms/pending"), Some(Access::Scope("vms:read")));
        assert_eq!(a("DELETE", "/api/vms/pending/abc"), Some(Access::Scope("vms:install")));
        assert_eq!(a("DELETE", "/api/vms/web"), Some(Access::Scope("admin:vms")));
        assert_eq!(a("POST", "/api/vms/define"), Some(Access::Scope("admin:vms")));
        assert_eq!(a("GET", "/api/avatar/me"), Some(Access::Scope("account:read")));
        assert_eq!(a("POST", "/api/auth/tokens"), Some(Access::Session));
        assert_eq!(a("DELETE", "/api/users/ab/tokens/cd"), Some(Access::Session));
        assert_eq!(a("POST", "/api/hypervisors/reload"), Some(Access::Scope("admin:nodes")));
        // Unknown operations: no rule (the gateway denies PATs).
        assert!(a("GET", "/api/nothing").is_none());
        assert!(a("PATCH", "/api/vms").is_none());
        assert!(a("GET", "/api/vms//stats").is_none());
        assert!(a("POST", "/api/vms/web/action/extra").is_none());
    }

    /// docs/api.md lists exactly the catalogue, with the right level.
    #[test]
    fn api_doc_lists_every_scope() {
        let doc = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../docs/api.md"));
        let section = doc.split("### Scopes").nth(1).expect("### Scopes section").split("\n### ").next().unwrap();
        let rows: Vec<(String, String)> = section
            .lines()
            .filter_map(|l| {
                let cells: Vec<&str> = l.split('|').map(str::trim).collect();
                let id = cells.get(1)?.strip_prefix('`')?.strip_suffix('`')?;
                Some((id.to_string(), cells.get(2)?.to_string()))
            })
            .collect();
        assert_eq!(rows.len(), SCOPES.len(), "docs/api.md scope table: {rows:?}");
        for (s, (id, level)) in SCOPES.iter().zip(&rows) {
            assert_eq!((s.id, s.level.as_str()), (id.as_str(), level.as_str()), "docs/api.md row order / level");
        }
    }

    #[test]
    fn pat_roles_follow_levels() {
        assert_eq!(pat_roles(Access::Scope("vms:read")), &["user", "admin"]);
        assert_eq!(pat_roles(Access::Scope("admin:vms")), &["admin"]);
        assert!(pat_roles(Access::Session).is_empty());
    }
}
