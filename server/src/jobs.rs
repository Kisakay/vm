//! Background jobs (port of `src/jobs.ts`) - owned by the VM group.
//!
//! STUB for the `port/live` branch: only the signature used by
//! `routes/misc.rs` (`GET /api/jobs/:id`). The VM group provides the real
//! job map with this exact signature.

/// Public JSON of job `id` (None = unknown).
pub fn job_json(_id: &str) -> Option<serde_json::Value> {
    None
}
