//! Request context handed to route handlers (port of `RouteCtx`).
//!
//! [`Req`] = raw request data (public routes); [`Ctx`] = authenticated
//! request (role, session, hypervisor) and derefs to [`Req`].

use crate::auth::SessRec;
use crate::error::{ApiError, bad};
use crate::types::{Hv, Role};
use axum::body::Body;
use axum::http::{HeaderMap, Method};
use bytes::Bytes;
use std::collections::HashMap;
use tokio::sync::Mutex;

/// Default cap for JSON bodies (the Bun version buffered anything).
pub const JSON_LIMIT: usize = 1024 * 1024;

pub struct Req {
    pub method: Method,
    pub path: String,
    pub query: HashMap<String, String>,
    pub headers: HeaderMap,
    pub ip: String,
    body: Mutex<Option<Body>>,
}

impl Req {
    pub fn new(method: Method, path: String, query: HashMap<String, String>, headers: HeaderMap, ip: String, body: Body) -> Req {
        Req { method, path, query, headers, ip, body: Mutex::new(Some(body)) }
    }

    /// Test helper: build a request with a JSON/string body.
    pub fn for_test(method: &str, path: &str, body: &str) -> Req {
        Req::new(
            method.parse().unwrap_or(Method::GET),
            path.into(),
            HashMap::new(),
            HeaderMap::new(),
            "127.0.0.1".into(),
            Body::from(body.to_string()),
        )
    }

    pub fn q(&self, k: &str) -> Option<&str> {
        self.query.get(k).map(String::as_str)
    }

    pub fn header(&self, k: &str) -> Option<&str> {
        self.headers.get(k).and_then(|v| v.to_str().ok())
    }

    pub fn is(&self, method: Method, path: &str) -> bool {
        self.method == method && self.path == path
    }
    pub fn get(&self, path: &str) -> bool {
        self.is(Method::GET, path)
    }
    pub fn post(&self, path: &str) -> bool {
        self.is(Method::POST, path)
    }

    /// Take the raw body stream (uploads). Second call → None.
    pub async fn take_body(&self) -> Option<Body> {
        self.body.lock().await.take()
    }

    /// Whole body, at most `limit` bytes (413 beyond).
    pub async fn bytes(&self, limit: usize) -> Result<Bytes, ApiError> {
        let Some(b) = self.take_body().await else { return Ok(Bytes::new()) };
        axum::body::to_bytes(b, limit).await.map_err(|_| bad("request body too large", 413))
    }

    /// JSON object body. Empty body → `{}`; invalid JSON → 400 (the TS
    /// `.catch(() => ({}))` turned malformed JSON into confusing validation
    /// errors such as "name required").
    pub async fn json(&self) -> Result<serde_json::Value, ApiError> {
        let b = self.bytes(JSON_LIMIT).await?;
        if b.iter().all(u8::is_ascii_whitespace) {
            return Ok(serde_json::json!({}));
        }
        match serde_json::from_slice::<serde_json::Value>(&b) {
            Ok(v @ serde_json::Value::Object(_)) => Ok(v),
            Ok(_) => Err(bad("JSON body must be an object", 400)),
            Err(_) => Err(bad("invalid JSON body", 400)),
        }
    }

    /// Typed JSON body.
    pub async fn json_as<T: serde::de::DeserializeOwned>(&self) -> Result<T, ApiError> {
        let v = self.json().await?;
        serde_json::from_value(v).map_err(|e| bad(format!("invalid body: {e}"), 400))
    }
}

pub struct Ctx {
    pub req: Req,
    pub role: Role,
    /// Session record (None for API keys).
    pub me: Option<SessRec>,
    pub bearer: Option<String>,
    pub is_user_session: bool,
    pub hv: Hv,
    /// Audit prefix "hv/" (empty in single-node).
    pub t: String,
}

impl std::ops::Deref for Ctx {
    type Target = Req;
    fn deref(&self) -> &Req {
        &self.req
    }
}

impl Ctx {
    pub fn is_admin(&self) -> bool {
        self.role == Role::Admin
    }
    pub fn user_id(&self) -> Option<&str> {
        self.me.as_ref().and_then(|m| m.user_id.as_deref())
    }
    pub fn require_admin(&self) -> Result<(), ApiError> {
        if self.is_admin() { Ok(()) } else { Err(bad("admin required", 403)) }
    }
    /// Audit with this request's IP.
    pub fn audit(&self, action: &str, target: &str, detail: &str) {
        crate::audit::audit(action, target, detail, Some(&self.ip));
    }
}

/// Match `path` against a pattern with `:param` segments and an optional
/// trailing `*` (rest). Returns captured params in order.
///
/// `seg("/api/vms/:name/start", "/api/vms/web/start") == Some(vec!["web"])`
pub fn seg(pattern: &str, path: &str) -> Option<Vec<String>> {
    let pp: Vec<&str> = pattern.trim_matches('/').split('/').collect();
    let xs: Vec<&str> = path.trim_matches('/').split('/').collect();
    let mut out = Vec::new();
    for (i, p) in pp.iter().enumerate() {
        if *p == "*" {
            out.push(xs.get(i..).map(|r| r.join("/")).unwrap_or_default());
            return Some(out);
        }
        let x = xs.get(i)?;
        if let Some(_name) = p.strip_prefix(':') {
            if x.is_empty() {
                return None;
            }
            out.push(pct_decode(x)?);
        } else if p != x {
            return None;
        }
    }
    if xs.len() != pp.len() {
        return None;
    }
    Some(out)
}

/// Strict percent-decoding (None on malformed escapes or invalid UTF-8).
/// The TS `decodeURIComponent` threw on "%E0%A4%A" and turned the request
/// into an unhandled exception.
pub fn pct_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = b.get(i + 1..i + 3)?;
            let v = u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()?;
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Parse a query string (`a=1&b=x%20y`, `+` = space).
pub fn parse_query(q: &str) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for pair in q.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let k = pct_decode(&k.replace('+', " "));
        let v = pct_decode(&v.replace('+', " "));
        if let (Some(k), Some(v)) = (k, v) {
            m.entry(k).or_insert(v);
        }
    }
    m
}

/// String field of a JSON body ("" when absent / not a string). Numbers
/// and bools are stringified like the TS `String(b.x ?? "")`.
pub fn jstr(v: &serde_json::Value, k: &str) -> String {
    match v.get(k) {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        Some(serde_json::Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

/// Numeric field (accepts numeric strings); None when absent/invalid.
pub fn jnum(v: &serde_json::Value, k: &str) -> Option<f64> {
    match v.get(k) {
        Some(serde_json::Value::Number(n)) => n.as_f64(),
        Some(serde_json::Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|f| f.is_finite())
}

pub fn jbool(v: &serde_json::Value, k: &str) -> bool {
    matches!(v.get(k), Some(serde_json::Value::Bool(true)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seg_matching() {
        assert_eq!(seg("/api/vms/:name/start", "/api/vms/web/start"), Some(vec!["web".to_string()]));
        assert_eq!(seg("/api/vms/:name", "/api/vms/web/start"), None);
        assert_eq!(seg("/api/vms/:name/start", "/api/vms//start"), None);
        assert_eq!(seg("/api/vms/:name/*", "/api/vms/a/b/c"), Some(vec!["a".into(), "b/c".into()]));
        assert_eq!(seg("/api/vms/:name", "/api/vms/a%20b"), Some(vec!["a b".into()]));
        assert_eq!(seg("/api/vms/:name", "/api/vms/%E0%A4%A"), None);
        assert_eq!(seg("/api/x", "/api/x"), Some(vec![]));
    }

    #[test]
    fn query_parsing() {
        let q = parse_query("hv=node%201&a=1&a=2&flag&x=a+b&bad=%zz");
        assert_eq!(q["hv"], "node 1");
        assert_eq!(q["a"], "1");
        assert_eq!(q["flag"], "");
        assert_eq!(q["x"], "a b");
        assert!(!q.contains_key("bad"));
    }

    #[test]
    fn json_helpers() {
        let v = serde_json::json!({"s":"a","n":3,"ns":" 4.5 ","b":true,"nan":"x"});
        assert_eq!(jstr(&v, "s"), "a");
        assert_eq!(jstr(&v, "n"), "3");
        assert_eq!(jstr(&v, "missing"), "");
        assert_eq!(jnum(&v, "n"), Some(3.0));
        assert_eq!(jnum(&v, "ns"), Some(4.5));
        assert_eq!(jnum(&v, "nan"), None);
        assert!(jbool(&v, "b"));
        assert!(!jbool(&v, "s"));
    }

    #[tokio::test]
    async fn body_json() {
        assert_eq!(Req::for_test("POST", "/", "").json().await.unwrap(), serde_json::json!({}));
        assert_eq!(Req::for_test("POST", "/", "{\"a\":1}").json().await.unwrap()["a"], 1);
        assert_eq!(Req::for_test("POST", "/", "{nope").json().await.unwrap_err().status.as_u16(), 400);
        assert_eq!(Req::for_test("POST", "/", "[1]").json().await.unwrap_err().status.as_u16(), 400);
        let big = format!("{{\"a\":\"{}\"}}", "x".repeat(JSON_LIMIT));
        assert_eq!(Req::for_test("POST", "/", &big).json().await.unwrap_err().status.as_u16(), 413);
    }
}
