//! Host statistics (port of `src/host.ts`) - group C.

use crate::error::ApiError;
use crate::types::Hv;

/// Host stats payload (same JSON as `GET /api/host/stats`) - TODO (group C).
pub async fn get_host_stats(_hv: &Hv) -> Result<serde_json::Value, ApiError> {
    Ok(serde_json::json!({}))
}
