//! `/api/isos` + `/api/cloud-images` routes (port of `src/routes/isos.ts`).

use crate::audit::notify;
use crate::config::cfg;
use crate::ctx::{Ctx, jstr};
use crate::error::{ApiError, Handled, bad, done};
use crate::exec::{remote_writable_iso_dir, run, s, ssh_run, virsh};
use crate::jobs::{self, Sink};
use crate::parse::{cloud_image, cloud_images, detect_iso_distro, is_seed_iso, parse_ls_l, sanitize_iso_name};
use crate::storage;
use crate::types::Hv;
use axum::http::Method;
use serde_json::json;

pub async fn handle(c: &Ctx) -> Handled {
    let p = c.path.as_str();
    let m = &c.method;
    match (p, m) {
        ("/api/isos", &Method::GET) => list_isos(c).await,
        ("/api/isos/downloads", &Method::GET) => done(&json!({ "ok": true, "downloads": jobs::list_fetches() })),
        ("/api/isos/fetch", &Method::POST) => {
            c.require_admin()?;
            fetch_iso(c).await
        }
        ("/api/cloud-images", &Method::GET) => {
            c.require_admin()?;
            cloud_list(c).await
        }
        ("/api/cloud-images/fetch", &Method::POST) => {
            c.require_admin()?;
            cloud_fetch(c).await
        }
        ("/api/isos/upload", &Method::POST) => {
            c.require_admin()?;
            upload(c).await
        }
        _ => Ok(None),
    }
}

async fn list_isos(c: &Ctx) -> Handled {
    done(&json!({ "ok": true, "isos": iso_files(&c.hv).await }))
}

/// ISO library of a node: `[{path, size, distro}]` (cloud-init seeds left out).
pub async fn iso_files(hv: &Hv) -> Vec<serde_json::Value> {
    let dirs = if hv.remote { cfg().remote_iso_dirs.clone() } else { cfg().local_iso_dirs.clone() };
    let mut out = Vec::new();
    for d in &dirs {
        let args = ["ls", "-l", "--block-size=1", d.as_str()];
        let r = if hv.remote {
            match ssh_run(hv, &args).await {
                Ok(o) => o,
                Err(_) => continue,
            }
        } else {
            run(&s(&args)).await
        };
        if !r.ok() || r.out.is_empty() {
            continue;
        }
        for f in parse_ls_l(&r.out, d) {
            if is_seed_iso(&f.path) {
                continue; // cloud-init internal, not a library ISO
            }
            let base = f.path.rsplit('/').next().unwrap_or(&f.path).to_string();
            out.push(json!({ "path": f.path, "size": f.size, "distro": detect_iso_distro(&base) }));
        }
    }
    out
}

/// Writable ISO directory of the node.
async fn target_dir(hv: &Hv) -> Result<String, ApiError> {
    let d = if hv.remote { remote_writable_iso_dir(hv).await.map_err(|e| bad(e, 500))? } else { cfg().iso_dir.clone() };
    if d.is_empty() {
        return Err(bad("no ISO directory configured", 500));
    }
    Ok(d)
}

/// Display name of a magnet link (`dn`, never used for the filesystem).
pub fn magnet_display(source: &str) -> String {
    let q = source.split_once('?').map(|(_, q)| q).unwrap_or("");
    let dn = crate::ctx::parse_query(q).get("dn").map(|s| s.trim().to_string()).unwrap_or_default();
    if dn.is_empty() { "magnet-download".into() } else { dn.chars().take(80).collect() }
}

/// What a `POST /api/isos/fetch` URL is.
#[derive(Debug, Clone, PartialEq)]
pub enum FetchKind {
    Magnet,
    Torrent(reqwest::Url),
    Http(reqwest::Url),
}

pub fn classify_fetch_url(raw: &str) -> Result<FetchKind, &'static str> {
    if raw.is_empty() || raw.len() > 2048 {
        return Err("invalid URL");
    }
    if raw.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("magnet:?")) {
        return Ok(FetchKind::Magnet);
    }
    let u = reqwest::Url::parse(raw).map_err(|_| "invalid URL")?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("http(s) or magnet: only");
    }
    if u.path().to_ascii_lowercase().ends_with(".torrent") {
        return Ok(FetchKind::Torrent(u));
    }
    Ok(FetchKind::Http(u))
}

fn last_segment(u: &reqwest::Url) -> String {
    let seg = u.path_segments().and_then(|mut s| s.next_back()).unwrap_or("");
    crate::ctx::pct_decode(seg).unwrap_or_else(|| seg.to_string())
}

async fn fetch_iso(c: &Ctx) -> Handled {
    let hv = c.hv.clone();
    let b = c.json().await?;
    let target_url = jstr(&b, "url").trim().to_string();
    let kind = classify_fetch_url(&target_url).map_err(|e| bad(e, 400))?;
    let raw_fname = jstr(&b, "filename").trim().to_string();
    let fname_opt = if raw_fname.is_empty() {
        None
    } else if matches!(kind, FetchKind::Magnet) {
        let n = if raw_fname.to_lowercase().ends_with(".iso") { raw_fname.clone() } else { format!("{raw_fname}.iso") };
        Some(sanitize_iso_name(&n)?)
    } else {
        Some(sanitize_iso_name(&raw_fname)?)
    };
    let allow = cfg().fetch_allow.clone();
    let dir = target_dir(&hv).await?;
    let client = jobs::guarded_client(&allow);
    match kind {
        FetchKind::Magnet | FetchKind::Torrent(_) => {
            if let FetchKind::Torrent(u) = &kind {
                // the .torrent URL goes through the SSRF guard too.
                jobs::precheck_url(u, &allow).await.map_err(|e| bad(e, 403))?;
            }
            let disp = fname_opt.clone().unwrap_or_else(|| match &kind {
                FetchKind::Torrent(u) => Some(last_segment(u)).filter(|s| !s.is_empty()).unwrap_or_else(|| "torrent-download".into()),
                _ => magnet_display(&target_url),
            });
            let id = jobs::new_fetch(&disp, &target_url);
            c.audit("iso-torrent", &format!("{}{disp}", c.t), &target_url);
            tokio::spawn(jobs::run_torrent_fetch(id.clone(), target_url, dir, fname_opt, hv, client));
            done(&json!({ "ok": true, "job": id, "message": format!("torrent download '{disp}' started (aria2c, no seeding)") }))
        }
        FetchKind::Http(u) => {
            let fname = match fname_opt {
                Some(f) => f,
                None => sanitize_iso_name(&last_segment(&u))?,
            };
            // SSRF guard on the first URL here (403 before any job); every
            // redirect hop is checked by the guarded client.
            jobs::precheck_url(&u, &allow).await.map_err(|e| bad(e, 403))?;
            let final_p = format!("{dir}/{fname}");
            if jobs::exists_on(&hv, &final_p).await {
                return Err(bad("this ISO already exists", 409));
            }
            let id = jobs::new_fetch(&fname, &target_url);
            c.audit("iso-fetch", &format!("{}{fname}", c.t), &target_url);
            tokio::spawn(jobs::run_fetch(id.clone(), target_url, final_p, hv, client));
            done(&json!({ "ok": true, "job": id, "message": format!("downloading '{fname}' started") }))
        }
    }
}

async fn cloud_list(c: &Ctx) -> Handled {
    let hv = &c.hv;
    let rp = storage::resolve_pool(hv, c.q("pool")).await;
    let (pool, auto) = match &rp {
        Ok(p) => (p.pool.clone(), p.auto),
        Err(_) => (hv.pool.clone(), false),
    };
    let mut images = Vec::new();
    for img in cloud_images().values() {
        let present = virsh(hv, &["vol-info", "--pool", &pool, &img.vol]).await.ok();
        images.push(json!({ "id": img.id, "label": img.label, "vol": img.vol, "url": img.url, "pool": pool, "present": present }));
    }
    let downloads: Vec<_> = jobs::list_fetches().into_iter().filter(|f| cloud_images().values().any(|i| i.vol == f.name)).collect();
    done(&json!({ "ok": true, "pool": pool, "poolAuto": auto, "images": images, "downloads": downloads }))
}

async fn cloud_fetch(c: &Ctx) -> Handled {
    let hv = c.hv.clone();
    let b = c.json().await?;
    let img = cloud_image(jstr(&b, "distro").trim()).ok_or_else(|| {
        let choices: Vec<&str> = cloud_images().keys().map(String::as_str).collect();
        bad(format!("unknown distro (choices: {})", choices.join(", ")), 400)
    })?;
    let u = reqwest::Url::parse(&img.url).map_err(|_| bad("invalid URL", 400))?;
    if u.scheme() != "https" {
        return Err(bad("https only", 400));
    }
    let allow = cfg().fetch_allow.clone();
    if !jobs::host_allowlisted(u.host_str().unwrap_or(""), &allow) {
        return Err(bad("mirror not allowed (see FETCH_ALLOW_HOSTS)", 403));
    }
    let want = b.get("pool").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
    let rp = storage::resolve_pool(&hv, want).await.map_err(|e| bad(e, 400))?;
    let pool = rp.pool;
    let pool_dir = storage::pool_dir_path(&hv, &pool).await.ok_or_else(|| bad(format!("pool '{pool}' has no path (dir/fs type required for cache)"), 400))?;
    let final_p = format!("{pool_dir}/{}", img.vol);
    if jobs::exists_on(&hv, &final_p).await {
        // Already on disk but maybe invisible to libvirt: rescan synchronously.
        storage::refresh_pool(&hv, &pool).await;
        if virsh(&hv, &["vol-info", "--pool", &pool, &img.vol]).await.ok() {
            return done(&json!({ "ok": true, "cached": true, "message": format!("image '{}' already cached (pool '{pool}')", img.label) }));
        }
        return Err(bad(format!("image '{}' already cached (pool '{pool}')", img.label), 409));
    }
    // Writability BEFORE downloading 300+ MB.
    if hv.remote {
        let mk = ssh_run(&hv, &["mkdir", "-p", &pool_dir]).await?;
        if !mk.ok() {
            return Err(bad(format!("pool directory '{pool_dir}' cannot be created on hypervisor: {}", if mk.err.is_empty() { format!("exit {}", mk.code) } else { mk.err }), 500));
        }
        if !ssh_run(&hv, &["test", "-w", &pool_dir]).await?.ok() {
            let user = hv.ssh.split('@').next().map(str::trim).filter(|u| !u.is_empty() && hv.ssh.contains('@')).unwrap_or("user");
            return Err(bad(
                format!("pool '{pool}' not writable for '{}' ({pool_dir}). On the hypervisor, as root: chown {user}:libvirtd {pool_dir} && chmod 775 {pool_dir}", hv.ssh),
                500,
            ));
        }
    } else if !local_writable(&pool_dir).await {
        return Err(bad(format!("pool '{pool}' not writable ({pool_dir}): check host directory owner/permissions"), 500));
    }
    let id = jobs::new_fetch(&img.vol, &img.url);
    c.audit("cloud-fetch", &format!("{}{}", c.t, img.vol), &img.url);
    let client = jobs::guarded_client(&allow);
    tokio::spawn(crate::cloud::run_cloud_fetch(id.clone(), img, final_p, pool, hv, client));
    let algo = match img.sums_algo {
        crate::parse::SumsAlgo::Sha256 => "sha256",
        crate::parse::SumsAlgo::Sha512 => "sha512",
    };
    done(&json!({ "ok": true, "job": id, "message": format!("downloading '{}' started ({algo} checksum verified at the end)", img.label) }))
}

async fn local_writable(dir: &str) -> bool {
    if tokio::fs::create_dir_all(dir).await.is_err() {
        return false;
    }
    let probe = format!("{dir}/.wtest-{}", jobs::short_id());
    let ok = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&probe).await.is_ok();
    let _ = tokio::fs::remove_file(&probe).await;
    ok
}

/// Raw upload (octet-stream + `X-Filename`): streamed chunk by chunk to the
/// node (ssh `cat >` stdin) or the local ISO dir, never buffered.
async fn upload(c: &Ctx) -> Handled {
    use futures_util::StreamExt;
    let hv = c.hv.clone();
    let fname = sanitize_iso_name(c.header("x-filename").unwrap_or(""))?;
    let dir = target_dir(&hv).await?;
    let final_p = format!("{dir}/{fname}");
    if jobs::exists_on(&hv, &final_p).await {
        return Err(bad("this ISO already exists", 409));
    }
    let body = c.take_body().await.ok_or_else(|| bad("empty body", 400))?;
    let part = jobs::part_path(&final_p, &jobs::short_id());
    let mut sink = Sink::open(&hv, &part).await.map_err(|e| bad(e, 500))?;
    let mut stream = body.into_data_stream();
    let mut received: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(b) => b,
            Err(e) => {
                sink.abort(&hv).await;
                return Err(bad(format!("upload interrupted: {e}"), 400));
            }
        };
        if let Err(e) = sink.write(&chunk).await {
            sink.abort(&hv).await;
            return Err(bad(e, 500));
        }
        received += chunk.len() as u64;
    }
    if received == 0 {
        sink.abort(&hv).await;
        return Err(bad("empty body", 400));
    }
    let part = sink.finish(&hv).await.map_err(|e| bad(e, 500))?;
    jobs::finalize(&hv, &part, &final_p).await.map_err(|e| { let st = if e.contains("already exists") { 409 } else { 500 }; bad(e, st) })?;
    c.audit("upload", &final_p, &format!("{received} B"));
    notify("iso.uploaded", json!({ "hv": hv.name, "path": final_p, "size": received }));
    done(&json!({ "ok": true, "path": final_p, "size": received }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fetch_url_classification() {
        assert_eq!(classify_fetch_url("magnet:?xt=urn:btih:abc&dn=x"), Ok(FetchKind::Magnet));
        assert_eq!(classify_fetch_url("MAGNET:?xt=1"), Ok(FetchKind::Magnet));
        assert!(matches!(classify_fetch_url("https://h/a/x.torrent"), Ok(FetchKind::Torrent(_))));
        assert!(matches!(classify_fetch_url("https://h/a/x.TORRENT"), Ok(FetchKind::Torrent(_))));
        assert!(matches!(classify_fetch_url("https://h/a/x.iso?y=1"), Ok(FetchKind::Http(_))));
        assert_eq!(classify_fetch_url("ftp://h/x.iso"), Err("http(s) or magnet: only"));
        assert_eq!(classify_fetch_url("-o/etc/passwd"), Err("invalid URL"));
        assert_eq!(classify_fetch_url(""), Err("invalid URL"));
        assert_eq!(classify_fetch_url(&format!("https://h/{}", "a".repeat(2048))), Err("invalid URL"));
    }

    #[test]
    fn magnet_names() {
        assert_eq!(magnet_display("magnet:?xt=urn:btih:abc&dn=Debian%2013"), "Debian 13");
        assert_eq!(magnet_display("magnet:?xt=urn:btih:abc"), "magnet-download");
        assert_eq!(magnet_display(&format!("magnet:?dn={}", "a".repeat(100))).len(), 80);
    }

    #[test]
    fn url_file_names() {
        let u = reqwest::Url::parse("https://h/pub/debian%2013.iso?x=1").unwrap();
        assert_eq!(last_segment(&u), "debian 13.iso");
        assert!(sanitize_iso_name(&last_segment(&reqwest::Url::parse("https://h/").unwrap())).is_err());
    }
}
