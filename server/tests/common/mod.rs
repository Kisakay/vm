//! Shared harness of the end-to-end tests: spawns the real `kisavm` binary
//! (fake `virsh`/`ssh`/… first in `PATH`), waits for `/health`, and offers
//! small HTTP / WebSocket / SSH / SQLite helpers.
//!
//! Every server runs in its own temp dir, on its own free port, with a
//! cleared environment (no SMTP, no libvirt URI leaking from the developer's
//! shell). Dropping [`Server`] SIGKILLs its whole process group and reaps it,
//! so no process survives a failing test.
#![allow(dead_code)]

use std::io::Write as _;
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;

/// Repository root (holds `public/`, `tests/fakebin*`).
pub const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
pub const BIN: &str = env!("CARGO_BIN_EXE_kisavm");
/// Frozen users.db schema of KisaVM 1.x.
pub const USERS_1X_SQL: &str = include_str!("../fixtures/users-1x.sql");
pub const PASSWORD: &str = "GoodPassword123";

pub fn root() -> PathBuf {
    PathBuf::from(ROOT)
}

pub fn fakebin(name: &str) -> PathBuf {
    root().join("tests").join(name)
}

pub fn tempdir(prefix: &str) -> tempfile::TempDir {
    tempfile::Builder::new().prefix(prefix).tempdir().expect("tempdir")
}

/// A free TCP port on 127.0.0.1 (bound then released; the caller retries if
/// another process grabs it in between).
pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").expect("bind :0").local_addr().unwrap().port()
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

// ------------------------------------------------------------------ checks

/// `ok - …` / `FAIL- …` checks that keep going after a failure (like the TS
/// suites), then fail the test at [`Checks::finish`].
#[derive(Default)]
pub struct Checks {
    fails: Vec<String>,
}

impl Checks {
    pub fn new() -> Checks {
        Checks::default()
    }
    pub fn ok(&mut self, cond: bool, label: impl AsRef<str>) {
        let label = label.as_ref();
        println!("{}{label}", if cond { "ok  - " } else { "FAIL- " });
        if !cond {
            self.fails.push(label.to_string());
        }
    }
    pub fn finish(self, suite: &str) {
        if !self.fails.is_empty() {
            panic!("{suite}: {} failure(s):\n  - {}", self.fails.len(), self.fails.join("\n  - "));
        }
        println!("{suite} OK");
    }
}

// ------------------------------------------------------------------ server

pub struct ServerOpts {
    /// `tests/<fakebin>` put first in `PATH`.
    pub fakebin: Option<&'static str>,
    pub api_key: String,
    /// Serve the SSH serial proxy on a free port (host key generated in the dir).
    pub ssh: bool,
    pub users_db: Option<PathBuf>,
    /// Extra / overriding variables (an empty value is passed as such).
    pub env: Vec<(String, String)>,
}

impl ServerOpts {
    pub fn new(api_key: impl Into<String>) -> ServerOpts {
        ServerOpts { fakebin: None, api_key: api_key.into(), ssh: false, users_db: None, env: Vec::new() }
    }
    pub fn fakebin(mut self, f: &'static str) -> Self {
        self.fakebin = Some(f);
        self
    }
    pub fn ssh(mut self) -> Self {
        self.ssh = true;
        self
    }
    pub fn users_db(mut self, p: impl Into<PathBuf>) -> Self {
        self.users_db = Some(p.into());
        self
    }
    pub fn env(mut self, k: &str, v: impl AsRef<Path>) -> Self {
        self.env.push((k.to_string(), v.as_ref().to_string_lossy().into_owned()));
        self
    }
}

pub struct Server {
    child: Option<Child>,
    pub port: u16,
    pub ssh_port: Option<u16>,
    pub base: String,
    pub api_key: String,
    pub http: Http,
    log: PathBuf,
}

impl Server {
    /// Spawn the server in `dir` (state + log live there) and wait until
    /// `/health` answers (and the SSH proxy accepts TCP when enabled).
    pub async fn start(dir: &Path, opts: ServerOpts) -> Server {
        let mut last_err = String::new();
        for attempt in 0..4 {
            match Self::try_start(dir, &opts, attempt).await {
                Ok(s) => return s,
                Err(e) => last_err = e,
            }
        }
        panic!("server not started: {last_err}");
    }

    async fn try_start(dir: &Path, o: &ServerOpts, attempt: u32) -> Result<Server, String> {
        let port = free_port();
        let ssh_port = o.ssh.then(free_port);
        let log = dir.join(format!("server-{port}.log"));
        let logf = std::fs::File::create(&log).map_err(|e| e.to_string())?;
        let path = match o.fakebin {
            Some(f) => format!("{}:{}", fakebin(f).display(), std::env::var("PATH").unwrap_or_default()),
            None => std::env::var("PATH").unwrap_or_default(),
        };
        let d = |s: &str| dir.join(s).to_string_lossy().into_owned();
        let mut env: Vec<(String, String)> = vec![
            ("PATH".into(), path),
            ("HOME".into(), d("home")),
            ("KISAVM_ROOT".into(), ROOT.into()),
            ("HOST".into(), "127.0.0.1".into()),
            ("PORT".into(), port.to_string()),
            ("VM_API_KEY".into(), o.api_key.clone()),
            ("VM_API_KEY_FILE".into(), d("api.key")),
            ("USERS_DB_FILE".into(), o.users_db.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| d("users.db"))),
            ("AUDIT_FILE".into(), String::new()),
            ("AVATAR_DIR".into(), d("avatars")),
            ("SCHEDULE_FILE".into(), d("schedules.json")),
            ("TEST_STATUS_FILE".into(), d("test-status.json")),
            ("BACKUP_DIR".into(), d("backups")),
            ("STATS_DB_FILE".into(), String::new()),
            // Defaults point at /var/lib/kisavm/ssh: never touch the host's.
            ("SSH_KEY_FILE".into(), d("ssh/id_hv")),
            ("SSH_KNOWN_HOSTS_FILE".into(), d("ssh/known_hosts")),
        ];
        if let Ok(t) = std::env::var("TMPDIR") {
            env.push(("TMPDIR".into(), t));
        }
        if let Some(sp) = ssh_port {
            let hk = dir.join("ssh_host_ed25519");
            if !hk.exists() {
                write_private_key(&hk, &gen_key());
            }
            env.push(("SERIAL_SSH_PORT".into(), sp.to_string()));
            env.push(("SERIAL_SSH_HOST".into(), "127.0.0.1".into()));
            env.push(("SERIAL_SSH_HOST_KEY_FILE".into(), hk.to_string_lossy().into_owned()));
        }
        for (k, v) in &o.env {
            env.retain(|(x, _)| x != k);
            env.push((k.clone(), v.clone()));
        }
        for sub in ["home", "ssh"] {
            std::fs::create_dir_all(dir.join(sub)).map_err(|e| e.to_string())?;
        }
        let child = Command::new(BIN)
            .arg("serve")
            .env_clear()
            .envs(env)
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(logf.try_clone().map_err(|e| e.to_string())?)
            .stderr(logf)
            // Own process group: Drop kills the server AND its children
            // (script/virsh/ssh fakes) in one signal.
            .process_group(0)
            .spawn()
            .map_err(|e| format!("spawn {BIN}: {e}"))?;
        let base = format!("http://127.0.0.1:{port}");
        let mut srv = Server { child: Some(child), port, ssh_port, base: base.clone(), api_key: o.api_key.clone(), http: Http::new(&base), log };
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Ok(Some(st)) = srv.child.as_mut().unwrap().try_wait() {
                let msg = format!("exit={st} (attempt {attempt})\n{}", srv.log_text());
                srv.child = None;
                return Err(msg);
            }
            let http_ok = matches!(srv.http.client.get(format!("{base}/health")).send().await, Ok(r) if r.status().is_success());
            let ssh_ok = match ssh_port {
                Some(p) => tokio::net::TcpStream::connect(("127.0.0.1", p)).await.is_ok(),
                None => true,
            };
            if http_ok && ssh_ok {
                return Ok(srv);
            }
            if Instant::now() > deadline {
                return Err(format!("startup timeout\n{}", srv.log_text()));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub fn log_text(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }

    pub fn ws_base(&self) -> String {
        self.base.replacen("http", "ws", 1)
    }

    /// `J(method, path, body, key)` of the TS suites: JSON in, JSON out,
    /// always `Authorization: Bearer <key>`.
    pub async fn j(&self, m: &str, p: &str, b: Option<Value>, key: &str) -> Value {
        self.http.j(m, p, b, key).await
    }
    /// Same with the server API key.
    pub async fn k(&self, m: &str, p: &str, b: Option<Value>) -> Value {
        self.http.j(m, p, b, &self.api_key).await
    }

    pub fn stop(&mut self) {
        if let Some(mut c) = self.child.take() {
            // SAFETY: kill(2) on the process group we created (pgid = pid).
            unsafe {
                libc::kill(-(c.id() as libc::pid_t), libc::SIGKILL);
            }
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if self.child.is_some() && std::thread::panicking() {
            eprintln!("---- server log {} ----\n{}", self.base, self.log_text());
        }
        self.stop();
    }
}

// ------------------------------------------------------------------ HTTP

pub fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

#[derive(Clone)]
pub struct Http {
    pub base: String,
    pub client: reqwest::Client,
}

impl Http {
    pub fn new(base: &str) -> Http {
        install_crypto();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(60))
            .build()
            .expect("reqwest client");
        Http { base: base.to_string(), client }
    }

    pub async fn j(&self, m: &str, p: &str, b: Option<Value>, key: &str) -> Value {
        let method = reqwest::Method::from_bytes(m.as_bytes()).expect("method");
        let mut rb = self
            .client
            .request(method, format!("{}{p}", self.base))
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {key}"));
        if let Some(b) = b {
            rb = rb.body(b.to_string());
        }
        let r = rb.send().await.unwrap_or_else(|e| panic!("{m} {p}: {e}"));
        let st = r.status();
        let t = r.text().await.unwrap_or_default();
        serde_json::from_str(&t).unwrap_or_else(|e| panic!("{m} {p} → {st}: non-JSON response ({e}): {t:.200}"))
    }

    pub async fn status(&self, p: &str, key: Option<&str>) -> u16 {
        let mut rb = self.client.get(format!("{}{p}", self.base));
        if let Some(k) = key {
            rb = rb.header("Authorization", format!("Bearer {k}"));
        }
        rb.send().await.unwrap_or_else(|e| panic!("GET {p}: {e}")).status().as_u16()
    }
}

/// Hand-built `multipart/form-data` body with a single file field.
pub fn multipart_file(field: &str, filename: &str, ctype: &str, data: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("----kisavm-e2e-{}", now_ms());
    let mut body = Vec::new();
    write!(
        body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{filename}\"\r\nContent-Type: {ctype}\r\n\r\n"
    )
    .unwrap();
    body.extend_from_slice(data);
    write!(body, "\r\n--{boundary}--\r\n").unwrap();
    (format!("multipart/form-data; boundary={boundary}"), body)
}

// ------------------------------------------------------------------ WebSocket

pub type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

pub async fn ws_connect(url: &str, protocol: Option<&str>) -> Result<Ws, String> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    if let Some(p) = protocol {
        req.headers_mut().insert("Sec-WebSocket-Protocol", p.parse().unwrap());
    }
    let (ws, _) = tokio_tungstenite::connect_async(req).await.map_err(|e| e.to_string())?;
    Ok(ws)
}

/// Read frames (text or binary, concatenated as UTF-8) until `pred(&got)` or
/// `timeout`; returns everything received.
pub async fn ws_read_until(ws: &mut Ws, timeout: Duration, pred: impl Fn(&str) -> bool) -> String {
    use futures_util::StreamExt as _;
    use tokio_tungstenite::tungstenite::Message;
    let mut got = String::new();
    let _ = tokio::time::timeout(timeout, async {
        while let Some(m) = ws.next().await {
            match m {
                Ok(Message::Text(t)) => got.push_str(t.as_str()),
                Ok(Message::Binary(b)) => got.push_str(&String::from_utf8_lossy(&b)),
                Ok(Message::Close(_)) | Err(_) => break,
                Ok(_) => continue,
            }
            if pred(&got) {
                break;
            }
        }
    })
    .await;
    got
}

// ------------------------------------------------------------------ keys

pub fn gen_key() -> russh::keys::PrivateKey {
    russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).expect("ed25519")
}

pub fn write_private_key(path: &Path, k: &russh::keys::PrivateKey) {
    let pem = k.to_openssh(russh::keys::ssh_key::LineEnding::LF).expect("openssh pem");
    std::fs::write(path, pem.as_bytes()).expect("write key");
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

/// OpenSSH public line `<type> <b64> <comment>`.
pub fn pub_line(k: &russh::keys::PrivateKey, comment: &str) -> String {
    let mut p = k.public_key().clone();
    p.set_comment(comment);
    p.to_openssh().expect("openssh pub")
}

/// `SHA256:<base64 without padding>` (same as `ssh-keygen -l` and the server).
pub fn fingerprint(k: &russh::keys::PrivateKey) -> String {
    k.public_key().fingerprint(russh::keys::HashAlg::Sha256).to_string()
}

// ------------------------------------------------------------------ users.db (1.x)

pub struct Seed {
    pub conn: rusqlite::Connection,
}

pub fn new_id() -> String {
    let b: [u8; 8] = rand::random();
    hex::encode(b)
}

pub fn argon2_hash(pw: &str) -> String {
    use argon2::PasswordHasher as _;
    let a = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, argon2::Params::new(65536, 2, 1, None).unwrap());
    a.hash_password(pw.as_bytes()).expect("argon2").to_string()
}

impl Seed {
    /// Create `path` with the frozen 1.x schema.
    pub fn create(path: &Path) -> Seed {
        let conn = rusqlite::Connection::open(path).expect("open users.db");
        conn.busy_timeout(Duration::from_secs(5)).unwrap();
        conn.execute_batch(USERS_1X_SQL).expect("1.x schema");
        Seed { conn }
    }

    /// Open an existing database (e.g. while the server runs, WAL).
    pub fn open(path: &Path) -> Seed {
        let conn = rusqlite::Connection::open(path).expect("open users.db");
        conn.busy_timeout(Duration::from_secs(5)).unwrap();
        Seed { conn }
    }

    /// `createUser(email)` + `setUserPassword(id, argon2id(pw))` of 1.x.
    pub fn user(&self, email: &str, pw: &str) -> String {
        let id = new_id();
        let now = now_ms();
        self.conn
            .execute(
                "INSERT INTO users(id, email, pass_hash, role, totp_secret, active, created_at, first_name, last_name, avatar, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                rusqlite::params![id, email.trim().to_lowercase(), argon2_hash(pw), "user", Option::<String>::None, 1, now, "", "", "", now],
            )
            .expect("insert user");
        id
    }

    pub fn assign_vm(&self, vm: &str, user: &str) {
        self.conn
            .execute(
                "INSERT INTO vm_owners(vm, user_id, assigned_at) VALUES(?,?,?) ON CONFLICT(vm) DO UPDATE SET user_id = excluded.user_id, assigned_at = excluded.assigned_at",
                rusqlite::params![vm, user, now_ms()],
            )
            .expect("assign vm");
    }

    pub fn add_key(&self, user: &str, label: &str, k: &russh::keys::PrivateKey) {
        let line = pub_line(k, "e2e");
        let mut it = line.split_whitespace();
        let (ty, b64) = (it.next().unwrap(), it.next().unwrap());
        self.conn
            .execute(
                "INSERT INTO user_ssh_keys(id, user_id, label, key_type, key_b64, fingerprint, created_at) VALUES(?,?,?,?,?,?,?)",
                rusqlite::params![new_id(), user, label, ty, b64, fingerprint(k), now_ms()],
            )
            .expect("add key");
    }
}

/// Shared handle so a temp dir can outlive several servers.
pub type Dir = Arc<tempfile::TempDir>;

// ------------------------------------------------------------------ SSH client

pub struct AcceptAny;

impl russh::client::Handler for AcceptAny {
    type Error = russh::Error;
    async fn check_server_key(&mut self, _k: &russh::keys::PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

pub type SshHandle = russh::client::Handle<AcceptAny>;

/// Connect + public-key auth as `user`. Err = connection or auth refused.
pub async fn ssh_connect(port: u16, user: &str, key: &russh::keys::PrivateKey) -> Result<SshHandle, String> {
    let fut = async {
        let cfg = std::sync::Arc::new(russh::client::Config::default());
        let mut h = russh::client::connect(cfg, ("127.0.0.1", port), AcceptAny).await.map_err(|e| format!("connect: {e}"))?;
        let k = russh::keys::PrivateKeyWithHashAlg::new(std::sync::Arc::new(key.clone()), None);
        let r = h.authenticate_publickey(user, k).await.map_err(|e| format!("auth: {e}"))?;
        if !r.success() {
            return Err("auth refused".to_string());
        }
        Ok(h)
    };
    tokio::time::timeout(Duration::from_secs(8), fut).await.map_err(|_| "timeout ssh".to_string())?
}

/// Interactive shell like the `ssh2` client of the TS suites: pty + shell,
/// writes `line` after 300 ms, closes the channel after 2.5 s and returns
/// everything received (banner + echo).
pub async fn ssh_shell(port: u16, user: &str, key: &russh::keys::PrivateKey, line: &str) -> Result<String, String> {
    use russh::ChannelMsg;
    let h = ssh_connect(port, user, key).await?;
    let mut ch = h.channel_open_session().await.map_err(|e| format!("session: {e}"))?;
    ch.request_pty(true, "xterm", 80, 24, 0, 0, &[]).await.map_err(|e| format!("pty: {e}"))?;
    ch.request_shell(true).await.map_err(|e| format!("shell: {e}"))?;
    let mut got = Vec::new();
    let start = Instant::now();
    let mut sent = false;
    let mut closed = false;
    while start.elapsed() < Duration::from_millis(2500) {
        if !sent && start.elapsed() >= Duration::from_millis(300) {
            ch.data_bytes(line.as_bytes().to_vec()).await.map_err(|e| format!("write: {e}"))?;
            sent = true;
        }
        let left = Duration::from_millis(if sent { 2500 } else { 300 }).saturating_sub(start.elapsed());
        match tokio::time::timeout(left.max(Duration::from_millis(1)), ch.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => got.extend_from_slice(&data),
            Ok(Some(ChannelMsg::ExtendedData { data, .. })) => got.extend_from_slice(&data),
            Ok(Some(ChannelMsg::Close)) | Ok(None) => {
                closed = true;
                break;
            }
            Ok(Some(_)) | Err(_) => {}
        }
    }
    if !closed {
        let _ = ch.close().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(m) = ch.wait().await {
                match m {
                    ChannelMsg::Data { data } => got.extend_from_slice(&data),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
        })
        .await;
    }
    let _ = h.disconnect(russh::Disconnect::ByApplication, "", "").await;
    Ok(String::from_utf8_lossy(&got).into_owned())
}

/// `exec` request: Ok(true) if the server refused it (channel failure /
/// closed), Ok(false) if accepted.
pub async fn ssh_exec_refused(port: u16, user: &str, key: &russh::keys::PrivateKey, cmd: &str) -> Result<bool, String> {
    use russh::ChannelMsg;
    let h = ssh_connect(port, user, key).await?;
    let mut ch = h.channel_open_session().await.map_err(|e| format!("session: {e}"))?;
    ch.exec(true, cmd).await.map_err(|e| format!("exec: {e}"))?;
    let r = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            match ch.wait().await {
                Some(ChannelMsg::Success) => return Ok(false),
                Some(ChannelMsg::Failure) | Some(ChannelMsg::Close) | Some(ChannelMsg::Eof) | None => return Ok(true),
                Some(_) => continue,
            }
        }
    })
    .await
    .map_err(|_| "timeout exec".to_string())?;
    let _ = h.disconnect(russh::Disconnect::ByApplication, "", "").await;
    r
}
