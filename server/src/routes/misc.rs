//! Audit, test status and job routes (port of `src/routes/misc.ts`).

use crate::config::cfg;
use crate::ctx::Ctx;
use crate::error::{Handled, bad, done};
use serde_json::json;

/// `?limit=` of the audit route: 1..=500, default 100 (TS: `Number(x) || 100`).
pub fn audit_limit(q: Option<&str>) -> usize {
    let n = q.map(|s| s.trim()).filter(|s| !s.is_empty()).and_then(|s| s.parse::<f64>().ok()).filter(|f| f.is_finite() && *f != 0.0).unwrap_or(100.0);
    n.clamp(1.0, 500.0) as usize
}

pub fn valid_job_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub async fn handle(c: &Ctx) -> Handled {
    if c.get("/api/audit") {
        c.require_admin()?;
        let file = &cfg().audit_file;
        if file.is_empty() || !std::path::Path::new(file).exists() {
            return done(&json!({ "ok": true, "entries": [] }));
        }
        let lim = audit_limit(c.q("limit"));
        let f = file.clone();
        let entries = tokio::task::spawn_blocking(move || crate::audit::read_tail(&f, lim)).await.unwrap_or_default();
        return done(&json!({ "ok": true, "entries": entries }));
    }
    // Round-the-clock test health (vm-tests timer): last run + per-suite detail.
    if c.get("/api/tests/status") {
        c.require_admin()?;
        let f = &cfg().test_status_file;
        let raw = match tokio::fs::read_to_string(f).await {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return done(&json!({ "ok": true, "status": null })),
            Err(_) => return Err(bad("unreadable status file", 500)),
        };
        let status: serde_json::Value = serde_json::from_str(&raw).map_err(|_| bad("unreadable status file", 500))?;
        return done(&json!({ "ok": true, "status": status }));
    }
    if let Some(id) = c.path.strip_prefix("/api/jobs/") {
        if c.method == axum::http::Method::GET && valid_job_id(id) {
            let job = crate::jobs::job_json(id).ok_or_else(|| bad("unknown job", 404))?;
            return done(&json!({ "ok": true, "job": job }));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits() {
        assert_eq!(audit_limit(None), 100);
        assert_eq!(audit_limit(Some("abc")), 100);
        assert_eq!(audit_limit(Some("0")), 100);
        assert_eq!(audit_limit(Some("-5")), 1);
        assert_eq!(audit_limit(Some("1e3")), 500);
        assert_eq!(audit_limit(Some("42")), 42);
    }

    #[test]
    fn job_ids() {
        assert!(valid_job_id("a1_b-2"));
        assert!(!valid_job_id(""));
        assert!(!valid_job_id("a/b"));
        assert!(!valid_job_id("../x"));
    }
}
