//! HTTP error type: every failure becomes `{ "ok": false, "error": "…" }`
//! with the right status (port of `src/respond.ts`).

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Serialize;

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub msg: String,
}

impl ApiError {
    pub fn new(msg: impl Into<String>, status: u16) -> Self {
        ApiError { status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), msg: msg.into() }
    }
}

/// `bad("msg", 400)` - same shape as the TS helper.
pub fn bad(msg: impl Into<String>, status: u16) -> ApiError {
    ApiError::new(msg, status)
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.status.as_u16(), self.msg)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, axum::Json(serde_json::json!({ "ok": false, "error": self.msg }))).into_response()
    }
}

macro_rules! internal_from {
    ($($t:ty),*) => {$(
        impl From<$t> for ApiError {
            fn from(e: $t) -> Self { ApiError::new(e.to_string(), 500) }
        }
    )*};
}
internal_from!(anyhow::Error, rusqlite::Error, std::io::Error, serde_json::Error);

/// Result of a handler that always answers.
pub type ApiResult = Result<Response, ApiError>;
/// Result of a route group: `Ok(None)` = path not mine, try the next group.
pub type Handled = Result<Option<Response>, ApiError>;

/// 200 JSON response.
pub fn json<T: Serialize>(v: &T) -> Response {
    axum::Json(v).into_response()
}

/// `Ok(Some(json))` shortcut for route groups.
pub fn done<T: Serialize>(v: &T) -> Handled {
    Ok(Some(json(v)))
}

/// JSON with an explicit status.
pub fn json_status<T: Serialize>(status: u16, v: &T) -> Response {
    (StatusCode::from_u16(status).unwrap_or(StatusCode::OK), axum::Json(v)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bad_shape() {
        let r = bad("nope", 403).into_response();
        assert_eq!(r.status(), StatusCode::FORBIDDEN);
    }
    #[test]
    fn invalid_status_falls_back() {
        assert_eq!(ApiError::new("x", 42).status, StatusCode::INTERNAL_SERVER_ERROR);
    }
}
