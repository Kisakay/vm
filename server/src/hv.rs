//! Hypervisor registry + per-request selection (port of `src/hv.ts`).
//!
//! The live list is a process-wide `RwLock<Vec<Hv>>` (replaced atomically by
//! `hv_mgmt::reload_hvs` once the DB-driven nodes are loaded).

use crate::config::{cfg, valid_name};
use crate::types::Hv;
use std::sync::{LazyLock, RwLock};

/// Nodes from the environment: `HYPERVISORS` JSON (NixOS module) or the
/// legacy single-node variables.
pub fn parse_hvs() -> Vec<Hv> {
    parse_hvs_from(&cfg().hypervisors_json)
}

pub fn legacy_hv() -> Hv {
    let c = cfg();
    Hv {
        id: "legacy".into(),
        name: "default".into(),
        uri: c.libvirt_uri.clone(),
        ssh: c.remote_ssh.clone(),
        pool: c.libvirt_pool.clone(),
        remote: c.remote,
    }
}

pub fn parse_hvs_from(raw: &str) -> Vec<Hv> {
    let raw = raw.trim();
    if !raw.is_empty() {
        match serde_json::from_str::<serde_json::Value>(raw) {
            Ok(serde_json::Value::Array(arr)) => {
                let mut out: Vec<Hv> = Vec::new();
                for e in arr {
                    let get = |k: &str| match e.get(k) {
                        Some(serde_json::Value::String(s)) => s.clone(),
                        Some(serde_json::Value::Null) | None => String::new(),
                        Some(v) => v.to_string(),
                    };
                    let name = get("name").trim().to_string();
                    if !valid_name(&name) || out.iter().any(|h| h.name == name) {
                        continue;
                    }
                    let uri = get("uri").trim().to_string();
                    let pool = get("pool").trim().to_string();
                    out.push(Hv {
                        id: format!("nix:{name}"),
                        remote: !uri.is_empty(),
                        name,
                        uri,
                        ssh: get("ssh").trim().to_string(),
                        pool: if pool.is_empty() { "default".into() } else { pool },
                    });
                }
                if !out.is_empty() {
                    return out;
                }
                // `[]` is how the NixOS module says "none": not an error.
                if raw != "[]" {
                    tracing::error!("[hv] HYPERVISORS has no valid node, legacy fallback");
                }
            }
            Ok(_) => tracing::error!("[hv] HYPERVISORS is not a JSON array, legacy fallback"),
            Err(e) => tracing::error!("[hv] invalid HYPERVISORS JSON, legacy fallback: {e}"),
        }
    }
    vec![legacy_hv()]
}

static HVS: LazyLock<RwLock<Vec<Hv>>> = LazyLock::new(|| RwLock::new(parse_hvs()));

/// Snapshot of the live node list (never empty).
pub fn hvs() -> Vec<Hv> {
    let g = HVS.read().unwrap_or_else(|e| e.into_inner());
    if g.is_empty() { vec![legacy_hv()] } else { g.clone() }
}

/// Replace the live list. An empty list is refused (the default node must
/// always exist, otherwise every `default_hv()` would panic in the TS port).
pub fn set_hvs(list: Vec<Hv>) {
    if list.is_empty() {
        return;
    }
    *HVS.write().unwrap_or_else(|e| e.into_inner()) = list;
}

pub fn default_hv() -> Hv {
    hvs().into_iter().next().unwrap_or_else(legacy_hv)
}

pub fn hv_count() -> usize {
    hvs().len()
}

pub fn hv_by_name(name: Option<&str>) -> Option<Hv> {
    match name {
        None | Some("") => Some(default_hv()),
        Some(n) => hvs().into_iter().find(|h| h.name == n),
    }
}

/// Routes that are not hypervisor-scoped (always the default node).
pub const HV_GLOBAL_ROUTES: [&str; 7] = ["/api/auth/", "/api/hypervisors", "/api/audit", "/api/jobs/", "/api/users", "/api/edges", "/api/public-ips"];

/// Per-request hv: global routes → default, otherwise `?hv=` (None = unknown).
pub fn hv_from_param(v: Option<&str>, path: &str) -> Option<Hv> {
    if is_global_route(path) {
        return Some(default_hv());
    }
    hv_by_name(v)
}

pub fn is_global_route(path: &str) -> bool {
    HV_GLOBAL_ROUTES.iter().any(|pre| {
        // Segment-aware: "/api/users" must not swallow "/api/usersfoo".
        if pre.ends_with('/') {
            path.starts_with(pre)
        } else {
            path == *pre || path.starts_with(&format!("{pre}/"))
        }
    })
}

/// Audit prefix "hv/" (empty in single-node).
pub fn audit_prefix(hv: &Hv) -> String {
    if hv_count() > 1 { format!("{}/", hv.name) } else { String::new() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_json_nodes() {
        let v = parse_hvs_from(r#"[{"name":"a","uri":"qemu+ssh://r@h/system","ssh":"r@h"},{"name":"a"},{"name":"b c"},{"name":"b","pool":""}]"#);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].id, "nix:a");
        assert!(v[0].remote);
        assert_eq!(v[1].name, "b");
        assert_eq!(v[1].pool, "default");
        assert!(!v[1].remote);
    }

    #[test]
    fn invalid_json_falls_back_to_legacy() {
        assert_eq!(parse_hvs_from("{nope")[0].id, "legacy");
        assert_eq!(parse_hvs_from(r#"{"name":"a"}"#)[0].id, "legacy");
        assert_eq!(parse_hvs_from("[]")[0].id, "legacy");
        assert_eq!(parse_hvs_from("")[0].id, "legacy");
    }

    #[test]
    fn global_routes_are_segment_aware() {
        assert!(is_global_route("/api/users"));
        assert!(is_global_route("/api/users/abc/vms"));
        assert!(is_global_route("/api/auth/login"));
        assert!(is_global_route("/api/jobs/x"));
        assert!(is_global_route("/api/hypervisors"));
        assert!(!is_global_route("/api/usersfoo"));
        assert!(!is_global_route("/api/vms"));
        assert!(is_global_route("/api/edges/0123/test"));
        assert!(is_global_route("/api/public-ips"));
        assert!(!is_global_route("/api/vms/web/public-ip"));
    }
}
