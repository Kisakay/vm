//! VM inventory & lifecycle helpers (port of `src/vms.ts`) - group B.
//!
//! Interface used by other groups (keep signatures):
//! - `parse_dominfo` (pure)
//! - `vms_payload(hv, role, user_id)` → `{ vms: [...], pending?: [...] }`

use crate::error::ApiError;
use crate::types::{Hv, Role};
use std::collections::HashMap;

/// `virsh dominfo` → key/value map (first ':' splits).
pub fn parse_dominfo(text: &str) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for line in text.lines() {
        if let Some((k, v)) = line.split_once(':') {
            m.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    m
}

/// VM inventory + pendings, filtered like `GET /api/vms` - TODO (group B).
pub async fn vms_payload(_hv: &Hv, _role: Role, _user_id: Option<&str>) -> Result<serde_json::Value, ApiError> {
    Ok(serde_json::json!({ "vms": [] }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dominfo() {
        let m = parse_dominfo("Id:             3\nName:           web\nState:          running\nCPU time:       1.2s\ngarbage\n");
        assert_eq!(m["State"], "running");
        assert_eq!(m["CPU time"], "1.2s");
        assert_eq!(m.len(), 4);
    }
}
