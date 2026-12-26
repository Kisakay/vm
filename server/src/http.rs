//! HTTP entry point: static files, WebSocket upgrades, API gateway
//! (port of the `Bun.serve` fetch handler + `handleApi` in `src/app.ts`).

use crate::auth;
use crate::config::{cfg, valid_name};
use crate::ctx::{Ctx, Req, parse_query, pct_decode};
use crate::db::udb;
use crate::error::{ApiError, Handled, bad, json};
use crate::hv;
use crate::routes;
use crate::tickets;
use crate::types::Role;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, FromRequestParts, Request};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub fn router() -> axum::Router {
    axum::Router::new().fallback(entry)
}

/// MIME type by extension.
pub fn mime_of(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// Relative path safe to join under a static root (no traversal, no
/// absolute path, no backslash/NUL, no hidden dot-files segments "..").
pub fn safe_rel(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.contains('\\')
        && !rel.contains('\0')
        && rel.split('/').all(|s| !s.is_empty() && s != "." && s != "..")
}

fn no_store(mut r: Response) -> Response {
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store, max-age=0"));
    r
}

/// Serve `root/rel` (decoded) with its MIME type, no-store.
pub async fn serve_file(root: &Path, rel_raw: &str) -> Response {
    let Some(rel) = pct_decode(rel_raw) else { return bad("invalid path", 400).into_response() };
    if !safe_rel(&rel) {
        return bad("invalid path", 400).into_response();
    }
    let p: PathBuf = root.join(&rel);
    match tokio::fs::read(&p).await {
        Ok(bytes) => no_store(([(header::CONTENT_TYPE, mime_of(&rel))], bytes).into_response()),
        Err(_) => bad("not found", 404).into_response(),
    }
}

/// Serve an asset of `public/` (`prefix` = its folder, e.g. `"css/"`): from
/// `disk` when a dev override folder is configured, else the copy embedded
/// in the binary at build time.
pub async fn serve_asset(disk: Option<PathBuf>, prefix: &str, rel_raw: &str) -> Response {
    if let Some(root) = disk {
        return serve_file(&root, rel_raw).await;
    }
    let Some(rel) = pct_decode(rel_raw) else { return bad("invalid path", 400).into_response() };
    if !safe_rel(&rel) {
        return bad("invalid path", 400).into_response();
    }
    match crate::assets::get(&format!("{prefix}{rel}")) {
        Some(bytes) => no_store(([(header::CONTENT_TYPE, mime_of(&rel))], bytes).into_response()),
        None => bad("not found", 404).into_response(),
    }
}

/// Dev override for a `public/` sub-folder (`PUBLIC_DIR`).
fn public_sub(sub: &str) -> Option<PathBuf> {
    cfg().public_dir.as_ref().map(|p| if sub.is_empty() { p.clone() } else { p.join(sub) })
}

static INDEX: OnceLock<String> = OnceLock::new();

/// index.html with the version meta + CSS cache-busting (cached).
pub fn render_index(raw: &str, version: &str) -> String {
    let mut html = raw.replace(r#"name="app-version" content="dev""#, &format!(r#"name="app-version" content="{version}""#));
    for dir in ["css", "xterm"] {
        let re = regex::Regex::new(&format!(r#""/{dir}/([\w-]+\.css)""#)).expect("re");
        html = re.replace_all(&html, format!(r#""/{dir}/$1?v={version}""#).as_str()).into_owned();
    }
    // Same for the entry module: a deploy must never mix new HTML with old JS.
    html.replace(r#"src="/js/app.js""#, &format!(r#"src="/js/app.js?v={version}""#))
}

async fn index() -> Response {
    let html = match INDEX.get() {
        Some(h) => h.clone(),
        None => {
            let raw = match &cfg().public_dir {
                Some(dir) => tokio::fs::read_to_string(dir.join("index.html")).await.ok(),
                None => crate::assets::get("index.html").map(|b| String::from_utf8_lossy(b).into_owned()),
            };
            let Some(raw) = raw else { return bad("index.html missing (PUBLIC_DIR?)", 500).into_response() };
            let h = render_index(&raw, &cfg().app_version);
            // Dev override: re-read on every request so HTML edits show up.
            if cfg().public_dir.is_none() {
                let _ = INDEX.set(h.clone());
            }
            h
        }
    };
    let mut r = no_store(([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response());
    r.headers_mut().insert("x-frame-options", HeaderValue::from_static("SAMEORIGIN"));
    r
}

fn health() -> Response {
    let c = cfg();
    // Cached capability (never blocks the health check on a slow node).
    let incus = crate::incus::available_now(&hv::default_hv());
    let totp = auth::keys().totp_on();
    json(&serde_json::json!({
        "ok": true,
        "version": c.app_version,
        "mode": if hv::default_hv().remote { "remote" } else { "local" },
        "hypervisors": hv::hv_count(),
        "console": !c.novnc_dir.is_empty(),
        "incus": incus,
        "totpRequired": totp,
        "serialSsh": if c.serial_ssh_port > 0 && !c.serial_ssh_public.is_empty() { serde_json::Value::String(c.serial_ssh_public.clone()) } else { serde_json::Value::Null },
    }))
}

fn forbidden() -> Response {
    (StatusCode::FORBIDDEN, "forbidden").into_response()
}

/// Every request lands here.
pub async fn entry(req: Request) -> Response {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
    let mut r = dispatch(req, peer).await;
    let h = r.headers_mut();
    h.entry("x-content-type-options").or_insert(HeaderValue::from_static("nosniff"));
    h.entry("referrer-policy").or_insert(HeaderValue::from_static("same-origin"));
    r
}

async fn upgrade(req: Request) -> Result<WebSocketUpgrade, Response> {
    let (mut parts, _) = req.into_parts();
    WebSocketUpgrade::from_request_parts(&mut parts, &()).await.map_err(|e| e.into_response())
}

async fn dispatch(req: Request, peer: Option<std::net::IpAddr>) -> Response {
    let c = cfg();
    let path = req.uri().path().to_string();
    let query = parse_query(req.uri().query().unwrap_or(""));
    let p = path.as_str();

    if p == "/" || p == "/index.html" {
        return index().await;
    }
    if p == "/health" {
        return health();
    }
    if p == "/docs" || p == "/docs/" {
        return serve_asset(public_sub(""), "", "docs.html").await;
    }
    if let Some(rel) = p.strip_prefix("/console/") {
        if c.novnc_dir.is_empty() {
            return bad("console disabled (empty NOVNC_DIR)", 404).into_response();
        }
        if rel == "defaults.json" || rel == "mandatory.json" {
            return no_store(([(header::CONTENT_TYPE, "application/json")], "{}").into_response());
        }
        // The console token is in this page's URL: with `same-origin` every
        // noVNC asset request carried it in its Referer (nginx access log).
        let mut r = serve_file(Path::new(&c.novnc_dir), rel).await;
        r.headers_mut().insert("referrer-policy", HeaderValue::from_static("no-referrer"));
        return r;
    }
    if let Some(rel) = p.strip_prefix("/spice/") {
        return serve_asset(public_sub("spice"), "spice/", rel).await;
    }
    if let Some(rel) = p.strip_prefix("/css/") {
        return serve_asset(public_sub("css"), "css/", rel).await;
    }
    if let Some(rel) = p.strip_prefix("/xterm/") {
        return serve_asset(public_sub("xterm"), "xterm/", rel).await;
    }
    if let Some(rel) = p.strip_prefix("/js/") {
        if !rel.ends_with(".js") && !rel.ends_with(".js.map") {
            return bad("not found", 404).into_response();
        }
        return serve_asset(c.js_dir.clone(), "js/", rel).await;
    }
    if p == "/websockify" || p == "/websockify/" {
        if c.novnc_dir.is_empty() {
            return (StatusCode::NOT_FOUND, "console disabled").into_response();
        }
        // Single use: a token seen once (browser history, a Referer, nginx
        // logs) no longer opens the console for the rest of its lifetime.
        let Some(target) = query.get("token").and_then(|t| tickets::CONSOLE.take(t)) else { return forbidden() };
        if !target.grant.valid() {
            return forbidden();
        }
        return match upgrade(req).await {
            Ok(ws) => ws.protocols(["binary"]).on_upgrade(move |s| crate::ws::vnc_bridge(s, target)),
            Err(r) => r,
        };
    }
    if p == "/ws/serial" || p == "/ws/stats" {
        let name = query.get("name").cloned().unwrap_or_default();
        let map = if p == "/ws/serial" { &*tickets::SERIAL } else { &*tickets::STATS };
        // Peek first so a ticket for another VM is not burnt by a probe.
        let ok = query.get("ticket").and_then(|t| map.peek(t)).is_some_and(|s| s.name == name) && valid_name(&name);
        if !ok {
            return forbidden();
        }
        let Some(t) = query.get("ticket").and_then(|t| map.take(t)) else { return forbidden() };
        let Some(node) = hv::hv_by_name(Some(&t.hv)) else { return forbidden() };
        if !t.grant.valid() {
            return forbidden();
        }
        let serial = p == "/ws/serial";
        return match upgrade(req).await {
            Ok(ws) => ws.on_upgrade(move |s| async move {
                if serial {
                    crate::ws::serial(s, name, node, t.grant).await
                } else {
                    crate::ws::stats(s, name, node).await
                }
            }),
            Err(r) => r,
        };
    }
    if p == "/ws/ct-shell" {
        let name = query.get("name").cloned().unwrap_or_default();
        // Peek first so a ticket for another container is not burnt by a probe.
        let ok = query.get("ticket").and_then(|t| tickets::SHELL.peek(t)).is_some_and(|s| s.name == name) && valid_name(&name);
        if !ok {
            return forbidden();
        }
        let Some(t) = query.get("ticket").and_then(|t| tickets::SHELL.take(t)) else { return forbidden() };
        let Some(node) = hv::hv_by_name(Some(&t.hv)) else { return forbidden() };
        if !t.grant.valid() {
            return forbidden();
        }
        return match upgrade(req).await {
            Ok(ws) => ws.on_upgrade(move |s| crate::ws::ct_shell(s, name, node, t.grant)),
            Err(r) => r,
        };
    }
    if p == "/ws/live" {
        let Some(t) = query.get("ticket").and_then(|t| tickets::LIVE.take(t)) else { return forbidden() };
        return match upgrade(req).await {
            Ok(ws) => ws.on_upgrade(move |s| crate::ws::live(s, t)),
            Err(r) => r,
        };
    }
    if let Some(tok) = p.strip_prefix("/r/") {
        let tok = tok.trim_end_matches('/');
        if (16..=64).contains(&tok.len()) && tok.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            let mut r = (StatusCode::FOUND, [(header::LOCATION, format!("/#/set-password?token={tok}"))]).into_response();
            r = no_store(r);
            return r;
        }
    }
    if p.starts_with("/api/") {
        let (parts, body) = req.into_parts();
        let ip = auth::client_ip(&parts.headers, peer);
        let r = Req::new(parts.method, path, query, parts.headers, ip, body);
        return handle_api(r).await;
    }
    bad("not found", 404).into_response()
}

/// Paths a "user" (account) session may never touch.
pub fn user_forbidden(method: &Method, p: &str) -> bool {
    let pre = |x: &str| p == x || p.starts_with(&format!("{x}/"));
    (p == "/api/vms" && method == Method::POST)
        || (p == "/api/containers" && method == Method::POST)
        || p == "/api/containers/images"
        || p == "/api/vms/define"
        || p == "/api/pools"
        || pre("/api/isos")
        || pre("/api/cloud-images")
        || pre("/api/networks")
        || pre("/api/edges")
        || pre("/api/public-ips")
        || p == "/api/host/stats"
        || p == "/api/host/net-history"
}

const PUBLIC_POSTS: [&str; 6] = [
    "/api/auth/user-login",
    "/api/auth/set-password",
    "/api/auth/reset-request",
    "/api/onboarding/admin",
    "/api/onboarding/hypervisor",
    "/api/onboarding/finish",
];

pub async fn handle_api(r: Req) -> Response {
    match handle_api_inner(r).await {
        Ok(resp) => resp,
        Err(e) => e.into_response(),
    }
}

async fn handle_api_inner(r: Req) -> Result<Response, ApiError> {
    let p = r.path.clone();
    if p == "/api/openapi.json" && r.method == Method::GET {
        let mut resp = json(&crate::openapi::document());
        resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=60"));
        return Ok(resp);
    }
    if r.method == Method::POST && PUBLIC_POSTS.contains(&p.as_str()) {
        if auth::is_banned(&r.ip) {
            return Err(bad("too many attempts, try again later", 429));
        }
        let out = if p.starts_with("/api/onboarding/") { crate::onboarding::route(&r).await? } else { crate::accounts::public_route(&r).await? };
        return Ok(out.unwrap_or_else(|| bad("not found", 404).into_response()));
    }
    if p == "/api/onboarding" && r.method == Method::GET {
        let d0 = hv::parse_hvs().into_iter().next();
        return Ok(json(&serde_json::json!({
            "ok": true,
            "needed": crate::onboarding::needed(),
            "defaults": d0.map(|d| serde_json::json!({ "name": d.name, "uri": d.uri, "ssh": d.ssh, "pool": d.pool })),
        })));
    }
    if let Some(id) = p.strip_prefix("/api/avatar/")
        && r.method == Method::GET && !id.is_empty() && id.bytes().all(|b| b.is_ascii_hexdigit()) {
            let d = udb().ok_or_else(|| bad("accounts disabled", 503))?;
            let u = d.get_user_by_id(id)?;
            let f = u.and_then(|u| crate::avatars::file_of(&u.id, &u.avatar));
            let Some(f) = f else { return Err(bad("no avatar", 404)) };
            let bytes = tokio::fs::read(&f).await.map_err(|_| bad("no avatar", 404))?;
            let ct = mime_of(&f.to_string_lossy());
            return Ok(([(header::CONTENT_TYPE, ct), (header::CACHE_CONTROL, "private, max-age=3600")], bytes).into_response());
        }

    // Personal access token (`kvm_pat_…`, see pat.rs): owner's current
    // role, token scopes ∩ role checked below against `scopes::ROUTES`.
    let pat = match auth::bearer_of(&r.headers).filter(|b| crate::pat::is_pat(b)) {
        Some(b) => Some(crate::pat::gate(&b, &r.ip)?),
        None => None,
    };
    if pat.is_none() && !auth::is_authorized(&r.headers, &r.ip) {
        if auth::is_banned(&r.ip) {
            return Err(bad("too many attempts, try again later", 429));
        }
        return Err(bad("unauthorized", 401));
    }
    let bearer = auth::bearer_of(&r.headers);
    let (role, me) = match &pat {
        Some(t) => (t.role, Some(t.session(&r.ip))),
        None => (auth::role_of(bearer.as_deref()).ok_or_else(|| bad("unauthorized", 401))?, auth::session_of(bearer.as_deref())),
    };
    if let (Some(_), Some(b)) = (&me, bearer.as_deref()) {
        auth::touch_session(b);
    }
    let is_user_session = role == Role::User && me.as_ref().is_some_and(|m| m.user_id.is_some());
    if role != Role::Admin && r.method != Method::GET && r.method != Method::HEAD && !is_user_session {
        return Err(bad("read-only role", 403));
    }
    if role == Role::User && user_forbidden(&r.method, &p) {
        return Err(bad("admin required", 403));
    }
    // TOTP on every API-key request (sessions verified it at login).
    if auth::keys().totp_on() && me.is_none() {
        let code = r.header("x-totp").unwrap_or("").to_string();
        if !auth::totp_check("api", &auth::keys().totp_secret, &code) {
            auth::note_fail(&r.ip);
            return Err(bad("invalid TOTP code", 401));
        }
    }
    if let Some(t) = &pat {
        crate::pat::check_scope(t, r.method.as_str(), &p, &r.ip)?;
    }
    let node = hv::hv_from_param(r.q("hv"), &p).ok_or_else(|| bad("unknown hypervisor", 400))?;
    let t = hv::audit_prefix(&node);
    let ctx = Ctx { req: r, role, me, bearer, is_user_session, hv: node, t };
    let out = dispatch_routes(&ctx).await?;
    Ok(out.unwrap_or_else(|| bad("unknown route", 404).into_response()))
}

async fn dispatch_routes(c: &Ctx) -> Handled {
    if let Some(r) = routes::tokens::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::hypervisors::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::auth::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::users::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::self_::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::pubip::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::misc::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::vms::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::containers::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::isos::handle(c).await? {
        return Ok(Some(r));
    }
    if let Some(r) = routes::networks::handle(c).await? {
        return Ok(Some(r));
    }
    routes::host::handle(c).await
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_paths() {
        assert!(safe_rel("app.js"));
        assert!(safe_rel("views/detail.js"));
        assert!(!safe_rel(""));
        assert!(!safe_rel("../etc/passwd"));
        assert!(!safe_rel("a/../../b"));
        assert!(!safe_rel("/etc/passwd"));
        assert!(!safe_rel("a\\b"));
        assert!(!safe_rel("a//b"));
        assert!(!safe_rel("./a"));
    }

    #[test]
    fn mimes() {
        assert_eq!(mime_of("a.JS"), "text/javascript; charset=utf-8");
        assert_eq!(mime_of("x/y.woff2"), "font/woff2");
        assert_eq!(mime_of("noext"), "application/octet-stream");
    }

    #[test]
    fn index_rendering() {
        let raw = r#"<meta name="app-version" content="dev"><link href="/css/base.css"><link href="/xterm/xterm.css"><script type="module" src="/js/app.js"></script>"#;
        let h = render_index(raw, "2.0.0");
        assert!(h.contains(r#"content="2.0.0""#));
        assert!(h.contains(r#""/css/base.css?v=2.0.0""#));
        assert!(h.contains(r#""/xterm/xterm.css?v=2.0.0""#));
        assert!(h.contains(r#"src="/js/app.js?v=2.0.0""#));
    }

    #[test]
    fn user_scope() {
        assert!(user_forbidden(&Method::POST, "/api/vms"));
        assert!(!user_forbidden(&Method::GET, "/api/vms"));
        assert!(user_forbidden(&Method::GET, "/api/isos"));
        assert!(user_forbidden(&Method::GET, "/api/isos/fetch"));
        assert!(user_forbidden(&Method::GET, "/api/networks/default"));
        assert!(!user_forbidden(&Method::GET, "/api/isosx"));
        assert!(user_forbidden(&Method::GET, "/api/host/stats"));
        assert!(user_forbidden(&Method::POST, "/api/containers"));
        assert!(!user_forbidden(&Method::GET, "/api/containers"));
        assert!(user_forbidden(&Method::GET, "/api/containers/images"));
        assert!(!user_forbidden(&Method::POST, "/api/containers/web/action"));
        assert!(user_forbidden(&Method::GET, "/api/edges"));
        assert!(user_forbidden(&Method::POST, "/api/public-ips/11.22.33.34/assign"));
        assert!(!user_forbidden(&Method::GET, "/api/vms/web/public-ip"));
    }
}
