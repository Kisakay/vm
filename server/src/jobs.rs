//! Async jobs + downloads (port of `src/jobs.ts`).
//!
//! - [`Job`] map: backups, restores, migrations, snapshot reverts. Polled by
//!   `GET /api/jobs/:id` (routes/misc.rs → [`get`]).
//! - [`FetchJob`] map: ISO / cloud-image / torrent downloads
//!   (`GET /api/isos/downloads`, `GET /api/cloud-images`).
//!
//! HTTP(S) downloads use `reqwest` streaming instead of `curl -L`:
//! every hop of a redirect chain goes through the same
//! SSRF guard - a DNS resolver that only returns globally routable addresses
//! for non-allowlisted hosts (no rebinding window, no `--resolve` pin that only
//! covered the first host) and a redirect policy that rejects internal IP
//! literals and non-http(s) schemes. Torrents and magnets still use `aria2c`
//! on the panel host.

use crate::audit::{audit, notify};
use crate::exec::{sq, ssh_base, ssh_run};
use crate::tickets::now_ms;
use crate::types::Hv;
use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

// ---------------------------------------------------------------- job maps

/// Finished entries are kept this long for polling, then purged.
pub const DONE_TTL_MS: i64 = 3_600_000;
/// Soft cap: beyond it, the oldest FINISHED entries are evicted first.
pub const SOFT_CAP: usize = 200;
/// Hard cap (pathological flood): oldest entries evicted whatever their state.
pub const HARD_CAP: usize = 2_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Job {
    pub label: String,
    pub started: i64,
    pub done: bool,
    pub ok: bool,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip)]
    pub finished_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FetchJob {
    pub id: String,
    pub name: String,
    pub url: String,
    pub received: u64,
    pub total: u64,
    pub started: i64,
    pub done: bool,
    pub ok: bool,
    pub error: String,
    #[serde(skip)]
    pub finished_at: i64,
}

trait Entry {
    fn started(&self) -> i64;
    fn finished(&self) -> Option<i64>;
}
impl Entry for Job {
    fn started(&self) -> i64 {
        self.started
    }
    fn finished(&self) -> Option<i64> {
        self.done.then_some(self.finished_at)
    }
}
impl Entry for FetchJob {
    fn started(&self) -> i64 {
        self.started
    }
    fn finished(&self) -> Option<i64> {
        self.done.then_some(self.finished_at)
    }
}

/// Eviction policy: finished entries older than the TTL go first,
/// then the oldest finished ones above the soft cap; a running entry is only
/// evicted above the hard cap. The TS map dropped its *first inserted* job
/// once 50 existed - possibly a backup still running, whose poll then
/// answered 404 "unknown job" - and the fetch map was only purged when
/// someone opened the downloads list.
fn prune<T: Entry>(m: &mut HashMap<String, T>, now: i64) {
    m.retain(|_, e| e.finished().is_none_or(|f| now - f <= DONE_TTL_MS));
    if m.len() > SOFT_CAP {
        let mut done: Vec<(i64, String)> = m.iter().filter_map(|(k, e)| e.finished().map(|_| (e.started(), k.clone()))).collect();
        done.sort();
        let excess = m.len() - SOFT_CAP;
        for (_, k) in done.into_iter().take(excess) {
            m.remove(&k);
        }
    }
    if m.len() > HARD_CAP {
        let mut all: Vec<(i64, String)> = m.iter().map(|(k, e)| (e.started(), k.clone())).collect();
        all.sort();
        let excess = m.len() - HARD_CAP;
        for (_, k) in all.into_iter().take(excess) {
            m.remove(&k);
        }
    }
}

static JOBS: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static FETCHES: LazyLock<Mutex<HashMap<String, FetchJob>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn jobs() -> std::sync::MutexGuard<'static, HashMap<String, Job>> {
    JOBS.lock().unwrap_or_else(|e| e.into_inner())
}
fn fetches() -> std::sync::MutexGuard<'static, HashMap<String, FetchJob>> {
    FETCHES.lock().unwrap_or_else(|e| e.into_inner())
}

/// 8 random bytes, hex (same id format as the TS).
pub fn short_id() -> String {
    crate::tickets::random_token()[..16].to_string()
}

pub fn new_job(label: &str) -> String {
    let id = short_id();
    let now = now_ms();
    let mut m = jobs();
    m.insert(id.clone(), Job { label: label.into(), started: now, done: false, ok: false, error: String::new(), result: None, finished_at: 0 });
    prune(&mut m, now);
    id
}

/// Job snapshot (`GET /api/jobs/:id`, served by routes/misc.rs).
#[allow(dead_code)]
/// Job as JSON (`GET /api/jobs/:id`).
pub fn job_json(id: &str) -> Option<serde_json::Value> {
    get(id).and_then(|j| serde_json::to_value(j).ok())
}

pub fn get(id: &str) -> Option<Job> {
    jobs().get(id).cloned()
}

/// Mark a job finished: `Ok(result)` or `Err(error)`.
pub fn finish(id: &str, r: Result<Option<serde_json::Value>, String>) {
    match r {
        Ok(v) => finish_with(id, true, String::new(), v),
        Err(e) => finish_with(id, false, e, None),
    }
}

/// Finish with explicit fields (migration keeps `{dest}` even on failure).
pub fn finish_with(id: &str, ok: bool, error: String, result: Option<serde_json::Value>) {
    if let Some(j) = jobs().get_mut(id) {
        j.done = true;
        j.finished_at = now_ms();
        j.ok = ok;
        j.error = error;
        if result.is_some() {
            j.result = result;
        }
    }
}

pub fn new_fetch(name: &str, url: &str) -> String {
    let id = short_id();
    let now = now_ms();
    let mut m = fetches();
    m.insert(
        id.clone(),
        FetchJob { id: id.clone(), name: name.into(), url: url.into(), received: 0, total: 0, started: now, done: false, ok: false, error: String::new(), finished_at: 0 },
    );
    prune(&mut m, now);
    id
}

pub fn fetch_get(id: &str) -> Option<FetchJob> {
    fetches().get(id).cloned()
}

fn fetch_update(id: &str, f: impl FnOnce(&mut FetchJob)) {
    if let Some(j) = fetches().get_mut(id) {
        f(j);
    }
}

pub fn fetch_set_total(id: &str, total: u64) {
    fetch_update(id, |j| j.total = total);
}
pub fn fetch_add(id: &str, n: u64) {
    fetch_update(id, |j| j.received += n);
}
pub fn fetch_set_received(id: &str, n: u64) {
    fetch_update(id, |j| {
        if !j.done {
            j.received = n
        }
    });
}
pub fn fetch_finish(id: &str, r: Result<(), String>) {
    fetch_update(id, |j| {
        j.done = true;
        j.finished_at = now_ms();
        match r {
            Ok(()) => {
                j.ok = true;
                j.error.clear();
            }
            Err(e) => {
                j.ok = false;
                j.error = e;
            }
        }
    });
}

/// All downloads, newest first (finished ones older than 1 h purged).
pub fn list_fetches() -> Vec<FetchJob> {
    let mut m = fetches();
    prune(&mut m, now_ms());
    let mut v: Vec<FetchJob> = m.values().cloned().collect();
    v.sort_by(|a, b| b.started.cmp(&a.started).then_with(|| b.id.cmp(&a.id)));
    v
}

// ---------------------------------------------------------------- SSRF guard

/// True only for globally routable addresses (SSRF guard for admin-pasted URLs).
pub fn ip_is_global(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !(o[0] == 0
                || o[0] == 10
                || o[0] == 127
                || o[0] >= 224
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
                || (o[0] == 169 && o[1] == 254)
                || (o[0] == 100 && (64..=127).contains(&o[1]))
                || (o[0] == 192 && o[1] == 0 && (o[2] == 0 || o[2] == 2))
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
                || (o[0] == 198 && o[1] == 51 && o[2] == 100)
                || (o[0] == 203 && o[1] == 0 && o[2] == 113))
        }
        IpAddr::V6(v) => {
            if let Some(m) = v.to_ipv4_mapped() {
                return ip_is_global(IpAddr::V4(m));
            }
            let s = v.segments();
            !(v.is_unspecified()
                || v.is_loopback()
                || (s[0] & 0xfe00) == 0xfc00 // fc00::/7
                || (s[0] & 0xffc0) == 0xfe80 // fe80::/10
                || (s[0] & 0xff00) == 0xff00 // multicast
                || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation
                || (s[0] == 0x0064 && s[1] == 0xff9b) // NAT64 → may map to an internal v4
                || s[..6].iter().all(|x| *x == 0)) // ::/96 (v4-compatible)
        }
    }
}

pub fn host_allowlisted(host: &str, allow: &[String]) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    allow.iter().any(|a| *a == h)
}

/// Static checks on one URL of a chain (initial URL and every redirect
/// target): http(s) only, a host, and IP literals must be global unless
/// allowlisted (IP literals never reach the DNS resolver). Domain names are
/// checked at connection time by [`GuardedResolver`].
pub fn url_allowed(u: &reqwest::Url, allow: &[String]) -> Result<(), String> {
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(format!("'{}:' URL refused (http(s) only)", u.scheme()));
    }
    let Some(host) = u.host_str() else { return Err("URL without host".into()) };
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if !ip_is_global(ip) && !host_allowlisted(bare, allow) {
            return Err(format!("{host} is not a public address (SSRF guard - allowlist: FETCH_ALLOW_HOSTS)"));
        }
    }
    Ok(())
}

/// Resolver: allowlisted hosts resolve normally; any other host only to its
/// globally routable addresses (error when none). Applied on every
/// connection, including redirect hops.
pub struct GuardedResolver {
    pub allow: Vec<String>,
}

impl reqwest::dns::Resolve for GuardedResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        let allowed = host_allowlisted(&host, &self.allow);
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            let ok: Vec<SocketAddr> = if allowed { addrs } else { addrs.into_iter().filter(|a| ip_is_global(a.ip())).collect() };
            if ok.is_empty() {
                return Err(format!("{host} does not resolve to a public IP (SSRF guard - allowlist: FETCH_ALLOW_HOSTS)").into());
            }
            Ok(Box::new(ok.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

pub const MAX_REDIRECTS: usize = 10;

/// HTTP client for downloads: guarded resolver + redirect policy, no proxy
/// (a proxy would resolve names itself and bypass the guard), 120 s read
/// timeout (`curl --max-time 0` on a stalled transfer kept the job
/// "running" forever).
pub fn guarded_client(allow: &[String]) -> reqwest::Client {
    let allow_r = allow.to_vec();
    let allow_p = allow.to_vec();
    reqwest::Client::builder()
        .user_agent(concat!("KisaVM/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(120))
        .no_proxy()
        .dns_resolver(GuardedResolver { allow: allow_r })
        .redirect(reqwest::redirect::Policy::custom(move |a| {
            if a.previous().len() >= MAX_REDIRECTS {
                return a.error("too many redirects");
            }
            match url_allowed(a.url(), &allow_p) {
                Ok(()) => a.follow(),
                Err(e) => a.error(e),
            }
        }))
        .build()
        .expect("http client")
}

/// Pre-check used by the routes (403 before any job is created): static URL
/// checks + "resolves to at least one public address" for non-allowlisted names.
pub async fn precheck_url(u: &reqwest::Url, allow: &[String]) -> Result<(), String> {
    url_allowed(u, allow)?;
    let host = u.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').to_string();
    if host.parse::<IpAddr>().is_ok() || host_allowlisted(&host, allow) {
        return Ok(());
    }
    let ok = tokio::net::lookup_host((host.as_str(), 0)).await.map(|mut i| i.any(|a| ip_is_global(a.ip()))).unwrap_or(false);
    if ok { Ok(()) } else { Err("URL host does not resolve to a public IP (SSRF guard - allowlist: FETCH_ALLOW_HOSTS)".into()) }
}

// ---------------------------------------------------------------- sinks

/// Unique temporary name next to the final file (two concurrent
/// downloads/uploads of the same name used to share `<final>.part` and
/// interleave their bytes).
pub fn part_path(final_p: &str, id: &str) -> String {
    format!("{final_p}.{id}.part")
}

pub fn dirname(p: &str) -> String {
    match p.rfind('/') {
        Some(0) => "/".into(),
        Some(i) => p[..i].to_string(),
        None => ".".into(),
    }
}

/// Destination of a streamed file: local file or `ssh cat > part` stdin.
pub enum Sink {
    Local { file: tokio::fs::File, part: String },
    Remote { child: tokio::process::Child, stdin: tokio::process::ChildStdin, err: tokio::task::JoinHandle<String>, part: String },
}

impl Sink {
    pub async fn open(hv: &Hv, part: &str) -> Result<Sink, String> {
        if hv.remote {
            if hv.ssh.is_empty() {
                return Err("REMOTE_SSH not configured (required in remote mode)".into());
            }
            let mk = ssh_run(hv, &["mkdir", "-p", &dirname(part)]).await.map_err(|e| e.msg)?;
            if !mk.ok() {
                return Err(format!("remote directory creation failed: {}", mk.msg()));
            }
            let mut argv = ssh_base(hv);
            argv.push(hv.ssh.clone());
            argv.push("--".into());
            argv.push(format!("cat > {}", sq(part)));
            let mut child = tokio::process::Command::new(&argv[0])
                .args(&argv[1..])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| format!("ssh: {e}"))?;
            let stdin = child.stdin.take().ok_or("ssh stdin unavailable")?;
            let mut se = child.stderr.take();
            let err = tokio::spawn(async move {
                let mut s = String::new();
                if let Some(e) = se.as_mut() {
                    use tokio::io::AsyncReadExt;
                    let _ = e.read_to_string(&mut s).await;
                }
                s.trim().to_string()
            });
            Ok(Sink::Remote { child, stdin, err, part: part.into() })
        } else {
            if let Some(parent) = std::path::Path::new(part).parent() {
                tokio::fs::create_dir_all(parent).await.map_err(|e| format!("directory creation failed: {e}"))?;
            }
            let file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(part).await.map_err(|e| format!("{part}: {e}"))?;
            Ok(Sink::Local { file, part: part.into() })
        }
    }

    pub async fn write(&mut self, b: &[u8]) -> Result<(), String> {
        match self {
            Sink::Local { file, .. } => file.write_all(b).await.map_err(|e| format!("write failed: {e}")),
            Sink::Remote { stdin, .. } => stdin.write_all(b).await.map_err(|e| format!("remote write failed: {e}")),
        }
    }

    /// Flush/close and check the remote writer's exit code. Returns the part path.
    pub async fn finish(self, hv: &Hv) -> Result<String, String> {
        match self {
            Sink::Local { mut file, part } => {
                let r = async {
                    file.flush().await?;
                    file.sync_all().await
                }
                .await;
                if let Err(e) = r {
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(format!("write failed: {e}"));
                }
                Ok(part)
            }
            Sink::Remote { mut child, mut stdin, err, part } => {
                let _ = stdin.shutdown().await;
                drop(stdin);
                let st = child.wait().await;
                let e = err.await.unwrap_or_default();
                match st {
                    Ok(s) if s.success() => Ok(part),
                    Ok(s) => {
                        rm_part(hv, &part).await;
                        Err(format!("remote write failed: {}", if e.is_empty() { format!("exit {}", s.code().unwrap_or(-1)) } else { e }))
                    }
                    Err(x) => {
                        rm_part(hv, &part).await;
                        Err(format!("remote write failed: {x}"))
                    }
                }
            }
        }
    }

    /// Abort: kill the writer, remove the partial file (an aborted
    /// upload left the ssh process waiting on stdin forever and the part
    /// file on the hypervisor).
    pub async fn abort(self, hv: &Hv) {
        match self {
            Sink::Local { file, part } => {
                drop(file);
                let _ = tokio::fs::remove_file(&part).await;
            }
            Sink::Remote { mut child, stdin, err, part } => {
                drop(stdin);
                let _ = child.kill().await;
                err.abort();
                rm_part(hv, &part).await;
            }
        }
    }
}

pub async fn rm_part(hv: &Hv, part: &str) {
    if hv.remote {
        let _ = ssh_run(hv, &["rm", "-f", part]).await;
    } else {
        let _ = tokio::fs::remove_file(part).await;
    }
}

pub async fn exists_on(hv: &Hv, path: &str) -> bool {
    if hv.remote {
        matches!(ssh_run(hv, &["test", "-e", path]).await, Ok(o) if o.ok())
    } else {
        tokio::fs::try_exists(path).await.unwrap_or(false)
    }
}

/// part → final (refused if the final name appeared meanwhile).
pub async fn finalize(hv: &Hv, part: &str, final_p: &str) -> Result<(), String> {
    if exists_on(hv, final_p).await {
        rm_part(hv, part).await;
        return Err("this ISO already exists".into());
    }
    if hv.remote {
        let mv = ssh_run(hv, &["mv", part, final_p]).await.map_err(|e| e.msg)?;
        if !mv.ok() {
            rm_part(hv, part).await;
            return Err(format!("finalize failed: {}", mv.err));
        }
        Ok(())
    } else if let Err(e) = move_file(part, final_p).await {
        let _ = tokio::fs::remove_file(part).await;
        Err(format!("finalize failed: {e}"))
    } else {
        Ok(())
    }
}

/// rename, falling back to copy + remove across filesystems (the
/// torrent path renamed from /tmp - often a tmpfs - into ISO_DIR, which
/// fails with EXDEV, so local torrent downloads always failed there).
pub async fn move_file(from: &str, to: &str) -> std::io::Result<()> {
    match tokio::fs::rename(from, to).await {
        Ok(()) => Ok(()),
        Err(e) if e.raw_os_error() == Some(libc::EXDEV) => {
            let tmp = format!("{to}.{}.part", short_id());
            if let Err(e) = tokio::fs::copy(from, &tmp).await {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(e);
            }
            tokio::fs::rename(&tmp, to).await?;
            let _ = tokio::fs::remove_file(from).await;
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// reqwest errors hide the interesting part (SSRF refusal) in `source()`.
pub fn err_chain(e: &dyn std::error::Error) -> String {
    let mut s = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        let m = c.to_string();
        if !s.contains(&m) {
            s.push_str(": ");
            s.push_str(&m);
        }
        cur = c.source();
    }
    s
}

/// Stream `url` into `part` on `hv`, updating the fetch job's progress.
pub async fn download_to(id: &str, client: &reqwest::Client, url: &str, hv: &Hv, part: &str) -> Result<u64, String> {
    use futures_util::StreamExt;
    let resp = client.get(url).send().await.map_err(|e| format!("download: {}", err_chain(&e)))?;
    let resp = resp.error_for_status().map_err(|e| format!("download: {}", err_chain(&e)))?;
    if let Some(n) = resp.content_length() {
        fetch_set_total(id, n);
    }
    let mut sink = Sink::open(hv, part).await?;
    let mut body = resp.bytes_stream();
    let mut n: u64 = 0;
    while let Some(chunk) = body.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                sink.abort(hv).await;
                return Err(format!("download: {}", err_chain(&e)));
            }
        };
        if let Err(e) = sink.write(&chunk).await {
            sink.abort(hv).await;
            return Err(e);
        }
        n += chunk.len() as u64;
        fetch_add(id, chunk.len() as u64);
    }
    sink.finish(hv).await?;
    Ok(n)
}

/// ISO download job: stream to a unique part file, then publish.
pub async fn run_fetch(id: String, url: String, final_p: String, hv: Hv, client: reqwest::Client) {
    let name = fetch_get(&id).map(|f| f.name).unwrap_or_else(|| id.clone());
    let part = part_path(&final_p, &id);
    let r = async {
        let n = download_to(&id, &client, &url, &hv, &part).await?;
        finalize(&hv, &part, &final_p).await?;
        Ok::<u64, String>(n)
    }
    .await;
    match r {
        Ok(n) => {
            fetch_finish(&id, Ok(()));
            audit("iso-fetch", &name, &format!("{n} bytes ok"), None);
            notify("iso.fetched", serde_json::json!({ "file": name, "ok": true, "size": n }));
        }
        Err(e) => {
            fetch_finish(&id, Err(e.clone()));
            audit("iso-fetch", &name, &format!("failed: {e}"), None);
            notify("iso.fetched", serde_json::json!({ "file": name, "ok": false, "error": e }));
        }
    }
}

// ---------------------------------------------------------------- torrents

fn dir_bytes(dir: &std::path::Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .map(|e| match e.metadata() {
            Ok(m) if m.is_dir() => dir_bytes(&e.path()),
            Ok(m) => m.len(),
            Err(_) => 0,
        })
        .sum()
}

/// Largest `.iso` file under `dir` (recursive).
pub fn largest_iso(dir: &std::path::Path) -> Option<(std::path::PathBuf, u64)> {
    let mut best: Option<(std::path::PathBuf, u64)> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let Ok(m) = e.metadata() else { continue };
        let cand = if m.is_dir() {
            largest_iso(&e.path())
        } else if e.file_name().to_string_lossy().to_lowercase().ends_with(".iso") {
            Some((e.path(), m.len()))
        } else {
            None
        };
        if let Some(c) = cand {
            if best.as_ref().is_none_or(|b| c.1 > b.1) {
                best = Some(c);
            }
        }
    }
    best
}

/// aria2c argv. `source` is a magnet link or a LOCAL .torrent file already
/// fetched through the SSRF guard; anything else (e.g. a value starting
/// with `-`, which aria2c would parse as an option) is refused.
pub fn aria2_args(dir: &str, source: &str) -> Result<Vec<String>, String> {
    let mut a: Vec<String> = ["aria2c", "--seed-time=0", "--summary-interval=0", "--console-log-level=warn", "--allow-overwrite=true", "--follow-torrent=mem"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    a.push(format!("--dir={dir}"));
    if source.to_ascii_lowercase().starts_with("magnet:?") {
        a.push(source.to_string());
    } else if source.starts_with('/') && source.ends_with(".torrent") {
        a.push(format!("--torrent-file={source}"));
    } else {
        return Err("torrent source must be a magnet link or a fetched .torrent".into());
    }
    Ok(a)
}

/// Max size of a `.torrent` metadata file.
const TORRENT_MAX: u64 = 10 * 1024 * 1024;

/// Torrent or magnet download via aria2c (panel host), then library move
/// (local move, remote SSH stream). Progress = bytes on disk.
pub async fn run_torrent_fetch(id: String, source: String, target_dir: String, fname_opt: Option<String>, hv: Hv, client: reqwest::Client) {
    let disp = fetch_get(&id).map(|f| f.name).unwrap_or_else(|| id.clone());
    let tmp = std::env::temp_dir().join(format!("kisavm-torrent-{id}"));
    let r = torrent_inner(&id, &source, &target_dir, fname_opt, &hv, &client, &tmp).await;
    let _ = tokio::fs::remove_dir_all(&tmp).await;
    match r {
        Ok((fname, n)) => {
            fetch_set_received(&id, n);
            fetch_finish(&id, Ok(()));
            audit("iso-torrent", &fname, &format!("{n} bytes ok"), None);
            notify("iso.fetched", serde_json::json!({ "file": fname, "ok": true, "size": n }));
        }
        Err(e) => {
            fetch_finish(&id, Err(e.clone()));
            audit("iso-torrent", &disp, &format!("failed: {e}"), None);
            notify("iso.fetched", serde_json::json!({ "file": disp, "ok": false, "error": e }));
        }
    }
}

async fn torrent_inner(
    id: &str,
    source: &str,
    target_dir: &str,
    fname_opt: Option<String>,
    hv: &Hv,
    client: &reqwest::Client,
    tmp: &std::path::Path,
) -> Result<(String, u64), String> {
    let chk = crate::exec::run(&crate::exec::s(&["sh", "-c", "command -v aria2c"])).await;
    if !chk.ok() {
        return Err("torrent/magnet requires 'aria2c' on the panel host (not installed)".into());
    }
    tokio::fs::create_dir_all(tmp).await.map_err(|e| format!("temp dir: {e}"))?;
    let tmp_s = tmp.to_string_lossy().to_string();
    // a `.torrent` URL used to go straight to aria2c, skipping the SSRF
    // guard entirely. It is now fetched through the guarded client.
    let src = if source.to_ascii_lowercase().starts_with("magnet:?") {
        source.to_string()
    } else {
        let resp = client.get(source).send().await.map_err(|e| format!("torrent metadata: {}", err_chain(&e)))?;
        let resp = resp.error_for_status().map_err(|e| format!("torrent metadata: {}", err_chain(&e)))?;
        if resp.content_length().is_some_and(|n| n > TORRENT_MAX) {
            return Err("torrent metadata too large".into());
        }
        let b = resp.bytes().await.map_err(|e| format!("torrent metadata: {}", err_chain(&e)))?;
        if b.len() as u64 > TORRENT_MAX {
            return Err("torrent metadata too large".into());
        }
        let meta = format!("{tmp_s}/meta-{id}.torrent");
        tokio::fs::write(&meta, &b).await.map_err(|e| format!("temp dir: {e}"))?;
        meta
    };
    let dl_dir = format!("{tmp_s}/dl");
    tokio::fs::create_dir_all(&dl_dir).await.map_err(|e| format!("temp dir: {e}"))?;
    let argv = aria2_args(&dl_dir, &src)?;
    let mut child = tokio::process::Command::new(&argv[0])
        .args(&argv[1..])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("aria2c: {e}"))?;
    let mut se = child.stderr.take();
    let err_task = tokio::spawn(async move {
        let mut s = String::new();
        if let Some(e) = se.as_mut() {
            use tokio::io::AsyncReadExt;
            let _ = e.read_to_string(&mut s).await;
        }
        s
    });
    let dl_path = std::path::PathBuf::from(&dl_dir);
    let code = loop {
        tokio::select! {
            st = child.wait() => break st.map(|s| s.code().unwrap_or(-1)).unwrap_or(-1),
            _ = tokio::time::sleep(Duration::from_secs(2)) => {
                let p = dl_path.clone();
                if let Ok(n) = tokio::task::spawn_blocking(move || dir_bytes(&p)).await {
                    fetch_set_received(id, n);
                }
            }
        }
    };
    let err_text = err_task.await.unwrap_or_default();
    if code != 0 {
        let lines: Vec<&str> = err_text.trim().lines().collect();
        let tail = lines[lines.len().saturating_sub(3)..].join(" | ");
        return Err(format!("aria2c exit {code}{}", if tail.is_empty() { String::new() } else { format!(": {tail}") }));
    }
    let p = dl_path.clone();
    let produced = tokio::task::spawn_blocking(move || largest_iso(&p)).await.ok().flatten();
    let Some((produced, _)) = produced else { return Err("torrent finished but produced no .iso file".into()) };
    let base = fname_opt.unwrap_or_else(|| produced.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default());
    let base = if base.to_lowercase().ends_with(".iso") { base } else { format!("{base}.iso") };
    let fname = crate::parse::sanitize_iso_name(&base).map_err(|e| format!("unusable torrent file name ({e}) - set an explicit 'filename'"))?;
    let final_p = format!("{target_dir}/{fname}");
    if exists_on(hv, &final_p).await {
        return Err("this ISO already exists".into());
    }
    let part = part_path(&final_p, id);
    if hv.remote {
        fetch_set_received(id, 0);
        let mut sink = Sink::open(hv, &part).await?;
        let mut f = tokio::fs::File::open(&produced).await.map_err(|e| format!("local read failed: {e}"))?;
        let mut buf = vec![0u8; 1 << 20];
        let mut n: u64 = 0;
        loop {
            use tokio::io::AsyncReadExt;
            let k = match f.read(&mut buf).await {
                Ok(0) => break,
                Ok(k) => k,
                Err(e) => {
                    sink.abort(hv).await;
                    return Err(format!("local read failed: {e}"));
                }
            };
            if let Err(e) = sink.write(&buf[..k]).await {
                sink.abort(hv).await;
                return Err(e);
            }
            n += k as u64;
            fetch_add(id, k as u64);
        }
        sink.finish(hv).await?;
        finalize(hv, &part, &final_p).await?;
        Ok((fname, n))
    } else {
        tokio::fs::create_dir_all(target_dir).await.map_err(|e| e.to_string())?;
        let n = tokio::fs::metadata(&produced).await.map(|m| m.len()).unwrap_or(0);
        move_file(&produced.to_string_lossy(), &part).await.map_err(|e| e.to_string())?;
        finalize(hv, &part, &final_p).await?;
        Ok((fname, n))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allow() -> Vec<String> {
        vec!["cloud.debian.org".into(), "10.0.0.5".into()]
    }

    #[test]
    fn global_ips() {
        for ip in ["8.8.8.8", "1.1.1.1", "2606:4700::1111", "2a01:4f8::1"] {
            assert!(ip_is_global(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
            "198.18.0.1", "192.0.2.1", "::1", "::", "fe80::1", "fd00::1", "fc00::1", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1",
            "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "::127.0.0.1",
        ] {
            assert!(!ip_is_global(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn url_checks_cover_literals_and_schemes() {
        let a = allow();
        let ok = |s: &str| url_allowed(&reqwest::Url::parse(s).unwrap(), &a);
        assert!(ok("https://cdimage.debian.org/x.iso").is_ok());
        assert!(ok("http://8.8.8.8/x.iso").is_ok());
        assert!(ok("http://127.0.0.1:8080/").is_err());
        assert!(ok("http://[::1]/").is_err());
        assert!(ok("http://[::ffff:127.0.0.1]/").is_err());
        assert!(ok("http://169.254.169.254/latest/meta-data/").is_err());
        assert!(ok("http://2130706433/").is_err(), "decimal IPv4 is normalized by the URL parser");
        assert!(ok("http://0x7f.1/").is_err());
        assert!(ok("file:///etc/passwd").is_err());
        assert!(ok("ftp://example.org/x").is_err());
        assert!(ok("http://10.0.0.5/x.iso").is_ok(), "allowlisted literal");
    }

    #[tokio::test]
    async fn redirect_to_internal_host_is_refused() {
        // A server that redirects to the metadata endpoint: the TS
        // `curl -L --resolve host:port:pin` followed it.
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                use tokio::io::AsyncReadExt;
                let mut b = [0u8; 1024];
                let _ = s.read(&mut b).await;
                let _ = s.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\n\r\n").await;
            }
        });
        // 127.0.0.1 allowlisted so the first hop is reachable in the test.
        let c = guarded_client(&["127.0.0.1".to_string()]);
        let e = c.get(format!("http://127.0.0.1:{port}/x.iso")).send().await.unwrap_err();
        assert!(err_chain(&e).contains("not a public address"), "{}", err_chain(&e));
        // Same with a redirect to a NAME resolving to loopback.
        let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port2 = l2.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l2.accept().await {
                use tokio::io::AsyncReadExt;
                let mut b = [0u8; 1024];
                let _ = s.read(&mut b).await;
                let _ = s.write_all(format!("HTTP/1.1 302 Found\r\nLocation: http://localhost:{port2}/x\r\nContent-Length: 0\r\n\r\n").as_bytes()).await;
            }
        });
        let e = c.get(format!("http://127.0.0.1:{port2}/x.iso")).send().await.unwrap_err();
        assert!(err_chain(&e).contains("public IP"), "{}", err_chain(&e));
    }

    #[tokio::test]
    async fn resolver_filters_internal_names() {
        use reqwest::dns::Resolve;
        let r = GuardedResolver { allow: vec![] };
        assert!(r.resolve("localhost".parse().unwrap()).await.is_err());
        let r = GuardedResolver { allow: vec!["localhost".into()] };
        assert!(r.resolve("localhost".parse().unwrap()).await.is_ok());
    }

    #[test]
    fn aria2_argv_never_takes_option_like_sources() {
        let a = aria2_args("/tmp/x", "magnet:?xt=urn:btih:abc").unwrap();
        assert_eq!(a.last().unwrap(), "magnet:?xt=urn:btih:abc");
        assert!(a.contains(&"--dir=/tmp/x".to_string()));
        let t = aria2_args("/tmp/x", "/tmp/x/meta.torrent").unwrap();
        assert_eq!(t.last().unwrap(), "--torrent-file=/tmp/x/meta.torrent");
        assert!(aria2_args("/tmp/x", "--on-download-complete=/bin/sh").is_err());
        assert!(aria2_args("/tmp/x", "http://internal/x.torrent").is_err());
    }

    #[test]
    fn running_jobs_survive_eviction() {
        let mut m: HashMap<String, Job> = HashMap::new();
        let mk = |started, done: bool, fin| Job { label: "x".into(), started, done, ok: done, error: String::new(), result: None, finished_at: fin };
        m.insert("running-oldest".into(), mk(0, false, 0));
        for i in 1..=(SOFT_CAP as i64 + 20) {
            m.insert(format!("d{i}"), mk(i, true, 1_000_000));
        }
        prune(&mut m, 1_000_000);
        assert!(m.len() <= SOFT_CAP);
        assert!(m.contains_key("running-oldest"));
        // TTL: finished > 1h ago are dropped, running kept.
        prune(&mut m, 1_000_000 + DONE_TTL_MS + 1);
        assert_eq!(m.len(), 1);
    }

    #[test]
    fn job_lifecycle_and_json() {
        let id = new_job("backup x");
        assert_eq!(id.len(), 16);
        let j = get(&id).unwrap();
        assert!(!j.done);
        let v = serde_json::to_value(&j).unwrap();
        assert!(v.get("result").is_none() && v.get("finished_at").is_none());
        finish(&id, Ok(Some(serde_json::json!({"file":"a"}))));
        let j = get(&id).unwrap();
        assert!(j.done && j.ok);
        assert_eq!(serde_json::to_value(&j).unwrap()["result"]["file"], "a");
        let f = new_fetch("a.iso", "https://x/a.iso");
        fetch_add(&f, 10);
        fetch_add(&f, 5);
        fetch_finish(&f, Err("boom".into()));
        let fj = fetch_get(&f).unwrap();
        assert_eq!((fj.received, fj.done, fj.ok, fj.error.as_str()), (15, true, false, "boom"));
        assert!(list_fetches().iter().any(|x| x.id == f));
    }

    #[tokio::test]
    async fn move_file_works_across_directories() {
        // /tmp is often a tmpfs: rename(2) → EXDEV; move_file falls back to copy.
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
        let from = a.path().join("x.iso");
        std::fs::write(&from, b"iso").unwrap();
        let to = b.path().join("x.iso");
        move_file(&from.to_string_lossy(), &to.to_string_lossy()).await.unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"iso");
        assert!(!from.exists());
    }

    #[test]
    fn paths() {
        assert_eq!(part_path("/isos/a.iso", "ab"), "/isos/a.iso.ab.part");
        assert_eq!(dirname("/isos/a.iso"), "/isos");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("a"), ".");
    }

    #[tokio::test]
    async fn local_sink_and_finalize() {
        let d = tempfile::tempdir().unwrap();
        let hv = Hv { id: "l".into(), name: "l".into(), uri: String::new(), ssh: String::new(), pool: "default".into(), remote: false };
        let fin = format!("{}/a.iso", d.path().display());
        let part = part_path(&fin, "x1");
        let mut s = Sink::open(&hv, &part).await.unwrap();
        s.write(b"hello").await.unwrap();
        let p = s.finish(&hv).await.unwrap();
        finalize(&hv, &p, &fin).await.unwrap();
        assert_eq!(std::fs::read(&fin).unwrap(), b"hello");
        // Finalize refuses to clobber.
        let part2 = part_path(&fin, "x2");
        let mut s = Sink::open(&hv, &part2).await.unwrap();
        s.write(b"other").await.unwrap();
        let p2 = s.finish(&hv).await.unwrap();
        assert!(finalize(&hv, &p2, &fin).await.is_err());
        assert_eq!(std::fs::read(&fin).unwrap(), b"hello");
        assert!(!std::path::Path::new(&p2).exists());
        // Abort removes the part.
        let part3 = part_path(&fin, "x3");
        let mut s = Sink::open(&hv, &part3).await.unwrap();
        s.write(b"zz").await.unwrap();
        s.abort(&hv).await;
        assert!(!std::path::Path::new(&part3).exists());
    }
}
