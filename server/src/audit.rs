//! Audit log (JSON lines, 5 MB rotation) + outgoing webhook (port of `src/audit.ts`).

use crate::config::cfg;
use std::io::Write;
use std::sync::{LazyLock, Mutex};

/// Serializes writers: the TS version was single-threaded; with tokio's
/// multi-threaded runtime two appends + a rotation could interleave.
static LOCK: Mutex<()> = Mutex::new(());
pub const ROTATE_BYTES: u64 = 5 * 1024 * 1024;

pub fn iso_now() -> String {
    iso_of_ms(crate::tickets::now_ms())
}

/// RFC 3339 UTC with milliseconds (same shape as JS `toISOString()`).
pub fn iso_of_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z", sod / 3600, (sod / 60) % 60, sod % 60)
}

/// Howard Hinnant's days → (y, m, d).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Append one entry. `ip` = client address (None for internal actors).
pub fn audit(action: &str, target: &str, detail: &str, ip: Option<&str>) {
    let file = &cfg().audit_file;
    if file.is_empty() {
        return;
    }
    audit_to(file, action, target, detail, ip);
}

pub fn audit_to(file: &str, action: &str, target: &str, detail: &str, ip: Option<&str>) {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Ok(md) = std::fs::metadata(file)
        && md.len() > ROTATE_BYTES {
            let _ = std::fs::rename(file, format!("{file}.old"));
        }
    let mut entry = serde_json::json!({ "t": iso_now(), "action": action, "target": target, "detail": detail });
    if let Some(ip) = ip {
        entry["ip"] = serde_json::Value::String(ip.to_string());
    }
    // Emails, client addresses, key fingerprints: owner-only (0644 with the
    // service umask made it world-readable, audit 2026-12-25). Existing
    // files are tightened too.
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let res = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(file)
        .and_then(|mut f| {
            if f.metadata().is_ok_and(|m| m.permissions().mode() & 0o077 != 0) {
                let _ = f.set_permissions(std::fs::Permissions::from_mode(0o600));
                let _ = std::fs::set_permissions(format!("{file}.old"), std::fs::Permissions::from_mode(0o600));
            }
            writeln!(f, "{entry}")
        });
    if let Err(e) = res {
        tracing::error!("[audit] write failed: {e}");
    }
}

/// Last `limit` entries, newest first (unparsable lines → `{raw}`).
pub fn read_tail(file: &str, limit: usize) -> Vec<serde_json::Value> {
    let Ok(text) = std::fs::read_to_string(file) else { return vec![] };
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(limit);
    lines[start..]
        .iter()
        .rev()
        .map(|l| serde_json::from_str(l).unwrap_or_else(|_| serde_json::json!({ "raw": l })))
        .collect()
}

/// Install ring as the process-wide rustls provider (idempotent). Must run
/// before any reqwest client is built (`rustls-no-provider` feature).
pub fn tls_init() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    tls_init();
    reqwest::Client::builder()
        .user_agent(concat!("KisaVM/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .expect("http client")
});

/// Best-effort webhook POST (5 s), fire-and-forget.
pub fn notify(event: &str, data: serde_json::Value) {
    let url = cfg().webhook_url.clone();
    if url.is_empty() {
        return;
    }
    let body = webhook_body(event, &crate::audit::iso_now(), data);
    tokio::spawn(async move {
        let _ = HTTP.post(&url).timeout(std::time::Duration::from_secs(5)).json(&body).send().await;
    });
}

/// `{event, t, ...data}` - `event`/`t` are reserved: a data field named
/// `event` used to overwrite the event name in the TS object spread.
pub fn webhook_body(event: &str, t: &str, data: serde_json::Value) -> serde_json::Value {
    let mut body = serde_json::json!({ "event": event, "t": t });
    if let (Some(obj), serde_json::Value::Object(extra)) = (body.as_object_mut(), data) {
        for (k, v) in extra {
            obj.entry(k).or_insert(v);
        }
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_format() {
        assert_eq!(iso_of_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_of_ms(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_of_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn webhook_reserved_keys() {
        let b = webhook_body("vm.start", "T", serde_json::json!({ "event": "evil", "vm": "a" }));
        assert_eq!(b["event"], "vm.start");
        assert_eq!(b["vm"], "a");
        assert_eq!(b["t"], "T");
    }

    #[test]
    fn write_rotate_and_tail() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("audit.log");
        let fs = f.to_str().unwrap();
        audit_to(fs, "start", "vm1", "ok", Some("1.2.3.4"));
        audit_to(fs, "stop", "vm2", "ok", None);
        std::fs::OpenOptions::new().append(true).open(&f).unwrap().write_all(b"garbage\n").unwrap();
        let t = read_tail(fs, 10);
        assert_eq!(t.len(), 3);
        assert_eq!(t[0]["raw"], "garbage");
        assert_eq!(t[1]["action"], "stop");
        assert!(t[1].get("ip").is_none());
        assert_eq!(t[2]["ip"], "1.2.3.4");
        assert_eq!(read_tail(fs, 1).len(), 1);
        std::fs::write(&f, vec![b'x'; (ROTATE_BYTES + 1) as usize]).unwrap();
        audit_to(fs, "a", "b", "c", None);
        assert!(dir.path().join("audit.log.old").exists());
        assert_eq!(read_tail(fs, 10).len(), 1);
    }
}
