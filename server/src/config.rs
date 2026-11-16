//! Configuration: every environment variable read by KisaVM, parsed once.
//!
//! Port of `src/config.ts`. Access through [`cfg()`] (process-wide, immutable).
//! Numeric variables that fail to parse fall back to their default instead of
//! becoming `NaN` (the Bun version silently propagated `NaN`: a typo such as
//! `STATS_INTERVAL_MS=10s` made `NaN > 0` false and disabled metric recording
//! without any log line).

use std::path::PathBuf;
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct Config {
    pub port: u16,
    pub host: String,
    pub image_dir: String,
    pub iso_dir: String,
    pub libvirt_uri: String,
    pub remote_ssh: String,
    pub libvirt_pool: String,
    pub ssh_key_file: String,
    pub ssh_known_hosts_file: String,
    pub ssh_strict: String,
    pub remote_iso_dirs: Vec<String>,
    pub local_iso_dirs: Vec<String>,
    pub remote: bool,
    pub libvirt_known_hosts_verify: String,
    pub novnc_dir: String,
    pub console_url_base: String,
    pub vnc_listen: String,
    pub host_iface: String,
    pub api_keys_file: String,
    pub totp_file: String,
    pub webhook_url: String,
    pub migrate_dest: String,
    pub backup_dir: String,
    pub backup_keep: u32,
    pub pool_alert_pct: f64,
    pub stats_db: String,
    pub stats_interval_ms: u64,
    pub stats_retention_days: u64,
    pub audit_file: String,
    pub schedule_file: String,
    pub fetch_allow: Vec<String>,
    pub users_db: String,
    pub serial_ssh_port: u16,
    pub serial_ssh_host: String,
    pub serial_ssh_host_key_file: String,
    pub serial_ssh_public: String,
    pub app_url: String,
    pub invite_ttl_ms: i64,
    pub reset_ttl_ms: i64,
    pub avatar_dir: String,
    pub test_status_file: String,
    /// Raw `HYPERVISORS` JSON (multi-node, from the NixOS module).
    pub hypervisors_json: String,
    pub api_key_env: String,
    pub api_key_file: String,
    /// Root of the repository `public/` folder (static assets).
    pub public_dir: PathBuf,
    /// Compiled frontend JS (`npm run build:front` → `dist/js`).
    pub js_dir: PathBuf,
    /// Number of reverse proxies in front of KisaVM whose `X-Forwarded-For`
    /// is trusted (0 = ignore the header, use the socket address).
    pub trusted_proxies: usize,
    pub app_version: String,
}

pub const CONSOLE_TOKEN_TTL_MS: i64 = 90_000;
pub const ACTIONS: [&str; 8] = ["start", "shutdown", "reboot", "destroy", "suspend", "resume", "autostart", "noautostart"];

/// `^[a-zA-Z0-9._-]+$` (libvirt/display names), without the regex engine.
/// Also rejects `.`/`..` (the TS regex accepted them, which made `..` a valid
/// VM name reaching path joins).
pub fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= 128
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok()
}
fn env_or(k: &str, d: &str) -> String {
    env(k).unwrap_or_else(|| d.to_string())
}
fn env_num<T: std::str::FromStr>(k: &str, d: T) -> T {
    env(k).and_then(|v| v.trim().parse::<T>().ok()).unwrap_or(d)
}
fn csv(s: &str) -> Vec<String> {
    s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()
}

/// Human TTL for mail copy ("7 days", "24 hours").
pub fn ttl_label(ms: i64, days: bool) -> String {
    let unit = if days { 86_400_000f64 } else { 3_600_000f64 };
    let n = ((ms as f64) / unit).round().max(1.0) as i64;
    let word = match (days, n == 1) {
        (true, true) => "day",
        (true, false) => "days",
        (false, true) => "hour",
        (false, false) => "hours",
    };
    format!("{n} {word}")
}

impl Config {
    pub fn from_env() -> Config {
        let libvirt_uri = env_or("LIBVIRT_URI", "");
        let remote = !libvirt_uri.is_empty();
        let iso_dir = env_or("ISO_DIR", "/var/lib/libvirt/isos");
        let image_dir = env_or("IMAGE_DIR", "/var/lib/libvirt/images");
        let port: u16 = env_num("PORT", 13501);
        let host = env_or("HOST", "127.0.0.1");
        let console_url_base = env_or("CONSOLE_URL_BASE", "").trim().to_string();
        let app_url = if console_url_base.is_empty() { format!("http://{host}:{port}") } else { console_url_base.clone() }
            .trim()
            .trim_end_matches('/')
            .to_string();
        let invite_days: f64 = env_num("INVITE_TTL_DAYS", 7.0);
        let reset_hours: f64 = env_num("RESET_TTL_HOURS", 24.0);
        let invite_days = if invite_days.is_finite() && invite_days > 0.0 { invite_days } else { 7.0 };
        let reset_hours = if reset_hours.is_finite() && reset_hours > 0.0 { reset_hours } else { 24.0 };
        let root = env("KISAVM_ROOT").map(PathBuf::from).unwrap_or_else(default_root);
        let public_dir = env("PUBLIC_DIR").map(PathBuf::from).unwrap_or_else(|| root.join("public"));
        let js_dir = env("JS_DIR").map(PathBuf::from).unwrap_or_else(|| root.join("dist/js"));
        let serial_public = env_or("SERIAL_SSH_PUBLIC", "").trim().to_string();
        let serial_public = if serial_public.to_ascii_lowercase().starts_with("hg-proxy.soren.com") {
            format!("vm-ssh.soren.com{}", &serial_public["hg-proxy.soren.com".len()..])
        } else {
            serial_public
        };
        Config {
            port,
            host,
            image_dir: image_dir.clone(),
            iso_dir: iso_dir.clone(),
            libvirt_uri,
            remote_ssh: env_or("REMOTE_SSH", ""),
            libvirt_pool: env_or("LIBVIRT_POOL", "default"),
            ssh_key_file: env_or("SSH_KEY_FILE", ""),
            ssh_known_hosts_file: env_or("SSH_KNOWN_HOSTS_FILE", ""),
            ssh_strict: env_or("SSH_STRICT_HOST_CHECK", "accept-new"),
            remote_iso_dirs: csv(&env_or("REMOTE_ISO_DIRS", "/var/lib/libvirt/isos,/var/lib/libvirt/images,/srv/isos")),
            local_iso_dirs: vec![iso_dir, image_dir, "/srv/isos".into()],
            remote,
            libvirt_known_hosts_verify: env_or("LIBVIRT_KNOWN_HOSTS_VERIFY", "normal"),
            novnc_dir: env_or("NOVNC_DIR", ""),
            console_url_base,
            vnc_listen: env_or("VNC_LISTEN", if remote { "0.0.0.0" } else { "127.0.0.1" }),
            host_iface: env_or("HOST_IFACE", "").trim().to_string(),
            api_keys_file: env_or("API_KEYS_FILE", ""),
            totp_file: env_or("TOTP_FILE", ""),
            webhook_url: env_or("WEBHOOK_URL", ""),
            migrate_dest: env_or("MIGRATE_DEST", ""),
            backup_dir: env_or("BACKUP_DIR", "/var/lib/libvirt/backups"),
            backup_keep: env_num("BACKUP_KEEP", 3u32),
            pool_alert_pct: env_num("POOL_ALERT_PCT", 90.0),
            stats_db: env_or("STATS_DB_FILE", ""),
            stats_interval_ms: env_num("STATS_INTERVAL_MS", 10_000u64).max(1000),
            stats_retention_days: env_num("STATS_RETENTION_DAYS", 7u64).max(1),
            audit_file: env_or("AUDIT_FILE", ""),
            schedule_file: env_or("SCHEDULE_FILE", "./data/schedules.json"),
            fetch_allow: csv(&env_or(
                "FETCH_ALLOW_HOSTS",
                "cdimage.debian.org,releases.ubuntu.com,cdimages.ubuntu.com,download.rockylinux.org,repo.almalinux.org,download.fedoraproject.org,geo.mirror.pkgbuild.com,mirror.pkgbuild.com,cloud.debian.org,cloud-images.ubuntu.com",
            ))
            .into_iter()
            .map(|h| h.to_ascii_lowercase())
            .collect(),
            users_db: env_or("USERS_DB_FILE", &default_users_db()),
            serial_ssh_port: env_num("SERIAL_SSH_PORT", 0u16),
            serial_ssh_host: env_or("SERIAL_SSH_HOST", "127.0.0.1"),
            serial_ssh_host_key_file: env_or("SERIAL_SSH_HOST_KEY_FILE", ""),
            serial_ssh_public: serial_public,
            app_url,
            invite_ttl_ms: (invite_days * 86_400_000.0) as i64,
            reset_ttl_ms: (reset_hours * 3_600_000.0) as i64,
            avatar_dir: env_or("AVATAR_DIR", "/var/lib/kisavm/avatars"),
            test_status_file: env_or("TEST_STATUS_FILE", "/var/lib/kisavm/test-status.json"),
            hypervisors_json: env_or("HYPERVISORS", "").trim().to_string(),
            api_key_env: env_or("VM_API_KEY", "").trim().to_string(),
            api_key_file: env_or("VM_API_KEY_FILE", "./data/api.key"),
            public_dir,
            js_dir,
            trusted_proxies: env_num("TRUSTED_PROXIES", 1usize),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }

    pub fn invite_ttl_label(&self) -> String {
        ttl_label(self.invite_ttl_ms, true)
    }
    pub fn reset_ttl_label(&self) -> String {
        ttl_label(self.reset_ttl_ms, false)
    }
}

/// Asset root (holds `public/` and `dist/js`): `$KISAVM_ROOT`, else next to
/// the executable (`<prefix>/bin/kisavm` → `<prefix>`, the Nix package
/// layout), else the source tree it was built from (dev), else the current
/// directory.
fn default_root() -> PathBuf {
    let exe_prefix = std::env::current_exe().ok().and_then(|e| e.parent()?.parent().map(PathBuf::from));
    let built = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    exe_prefix
        .into_iter()
        .chain(std::iter::once(built))
        .find(|p| p.join("public/index.html").exists())
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

/// `./data/users.db`; unit tests use a per-process temp path so that
/// `cargo test` never creates `server/data/users.db` in the tree.
fn default_users_db() -> String {
    if cfg!(test) {
        std::env::temp_dir().join(format!("kisavm-test-{}", std::process::id())).join("users.db").to_string_lossy().into_owned()
    } else {
        "./data/users.db".into()
    }
}

static CFG: OnceLock<Config> = OnceLock::new();

/// Process-wide configuration (lazily parsed from the environment).
pub fn cfg() -> &'static Config {
    CFG.get_or_init(Config::from_env)
}

/// Install an explicit config (tests / embedding). Returns false if already set.
#[allow(dead_code)] // embedding / integration tests
pub fn set_cfg(c: Config) -> bool {
    CFG.set(c).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ttl_labels() {
        assert_eq!(ttl_label(7 * 86_400_000, true), "7 days");
        assert_eq!(ttl_label(86_400_000, true), "1 day");
        assert_eq!(ttl_label(24 * 3_600_000, false), "24 hours");
        assert_eq!(ttl_label(1, false), "1 hour");
    }

    #[test]
    fn names() {
        assert!(valid_name("debian-12_a.b"));
        assert!(!valid_name(""));
        assert!(!valid_name(".."));
        assert!(!valid_name("."));
        assert!(!valid_name("a/b"));
        assert!(!valid_name("a b"));
        assert!(!valid_name(&"a".repeat(129)));
    }

    #[test]
    fn csv_trims() {
        assert_eq!(csv(" a, b ,,c"), vec!["a", "b", "c"]);
    }
}
