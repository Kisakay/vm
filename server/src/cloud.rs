//! Cloud-init: validation, password hashing, NoCloud seeds, base images
//! (port of `src/cloud.ts`).

use crate::audit::{audit, notify};
use crate::config::cfg;
use crate::error::{ApiError, bad};
use crate::exec::{remote_writable_iso_dir, run, s, ssh_run};
use crate::jobs::{self, Sink};
use crate::parse::{CLOUD_RESERVED_USERS, CloudImage, SumsAlgo, cloud_image, cloud_images, is_cloud_hostname, is_cloud_user, parse_ssh_pubkey, parse_sums_line};
use crate::types::Hv;

#[derive(Debug, Clone, PartialEq)]
pub struct CloudCreateOpts {
    pub distro: String,
    pub hostname: String,
    pub username: String,
    pub ssh_keys: Vec<String>,
    pub sudo: bool,
    /// Console password in PLAIN TEXT, transient (hashed before user-data, never logged).
    pub password: Option<String>,
}

/// bcrypt input limit, in BYTES.
pub const BCRYPT_MAX: usize = 72;

fn val_str(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Validate the `cloud` block of `POST /api/vms` (SSH keys and/or a console
/// password; SSH password auth is never enabled).
pub fn check_cloud(b: &serde_json::Value, fallback_hostname: &str) -> Result<CloudCreateOpts, ApiError> {
    let empty = serde_json::json!({});
    let cl = b.get("cloud").filter(|v| v.is_object()).unwrap_or(&empty);
    let get = |k: &str| cl.get(k).filter(|v| !v.is_null());
    let distro = get("distro").map(val_str).unwrap_or_default().trim().to_string();
    if cloud_image(&distro).is_none() {
        let choices: Vec<&str> = cloud_images().keys().map(String::as_str).collect();
        return Err(bad(format!("unknown distro (choices: {})", choices.join(", ")), 400));
    }
    let hostname = get("hostname").map(val_str).unwrap_or_else(|| fallback_hostname.trim().to_lowercase()).trim().to_string();
    if !is_cloud_hostname(&hostname) {
        return Err(bad("invalid hostname (lowercase, digits, dashes, 1-63, no leading/trailing dash)", 400));
    }
    let username = get("username").map(val_str).unwrap_or_default().trim().to_string();
    if !is_cloud_user(&username) || CLOUD_RESERVED_USERS.contains(&username.as_str()) {
        return Err(bad("invalid or reserved username (a-z, _, 1-32; root/debian/ubuntu forbidden)", 400));
    }
    let raw_keys: Vec<serde_json::Value> = get("sshKeys").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let password = get("password").map(val_str).unwrap_or_default();
    // the TS limited the password to 72 UTF-16 *characters*; bcrypt's
    // limit is 72 BYTES and Bun pre-hashes longer inputs (SHA-512), which
    // pam_unix cannot verify - an accented 72-char password locked the
    // console. The limit is now in bytes and hashing never truncates.
    if password.len() > BCRYPT_MAX {
        return Err(bad("password: 72 bytes max (bcrypt limit)", 400));
    }
    if (raw_keys.is_empty() && password.is_empty()) || raw_keys.len() > 10 {
        return Err(bad("access required: 1-10 SSH keys and/or a password (serial console)", 400));
    }
    let mut ssh_keys = Vec::new();
    for k in &raw_keys {
        let k = val_str(k);
        parse_ssh_pubkey(&k).map_err(|e| bad(format!("invalid SSH key: {e}"), 400))?;
        ssh_keys.push(k.trim().lines().next().unwrap_or("").trim().to_string());
    }
    let sudo = !matches!(cl.get("sudo"), Some(serde_json::Value::Bool(false)));
    Ok(CloudCreateOpts { distro, hostname, username, ssh_keys, sudo, password: (!password.is_empty()).then_some(password) })
}

/// bcrypt (`$2b$`, cost 10 - verifiable by pam_unix), off the async runtime.
pub async fn hash_password(pw: &str) -> Result<String, ApiError> {
    let pw = pw.to_string();
    tokio::task::spawn_blocking(move || bcrypt::non_truncating_hash(pw.as_bytes(), 10))
        .await
        .map_err(|_| bad("password hashing failed", 500))?
        .map_err(|_| bad("password hashing failed", 500))
}

/// genisoimage-compatible argv for a NoCloud seed.
pub fn seed_iso_args(maker: &[&str], out_iso: &str, work: &str) -> Vec<String> {
    let mut a: Vec<String> = maker.iter().map(|x| x.to_string()).collect();
    a.extend(s(&["-o", out_iso, "-volid", "cidata", "-joliet", "-rock", "-graft-points"]));
    for f in ["user-data", "meta-data", "network-config"] {
        a.push(format!("{f}={work}/{f}"));
    }
    a
}

pub async fn make_seed_iso(work: &str, out_iso: &str) -> Result<(), String> {
    let mut last = "no ISO tool available (mkisofs/genisoimage/xorrisofs)".to_string();
    let makers: [&[&str]; 3] = [&["mkisofs"], &["genisoimage"], &["xorrisofs", "-as", "mkisofs"]];
    for m in makers {
        let r = run(&seed_iso_args(m, out_iso, work)).await;
        if r.ok() && std::path::Path::new(out_iso).exists() {
            return Ok(());
        }
        last = if r.err.is_empty() { format!("exit {}", r.code) } else { r.err };
    }
    Err(last)
}

/// Small file → hv path (part + mv, like ISO uploads).
pub async fn put_file_remote(hv: &Hv, remote_path: &str, data: &[u8]) -> Result<(), String> {
    let part = jobs::part_path(remote_path, &jobs::short_id());
    let mut sink = Sink::open(hv, &part).await?;
    if let Err(e) = sink.write(data).await {
        sink.abort(hv).await;
        return Err(e);
    }
    let part = sink.finish(hv).await?;
    let mv = ssh_run(hv, &["mv", &part, remote_path]).await.map_err(|e| e.msg)?;
    if !mv.ok() {
        jobs::rm_part(hv, &part).await;
        return Err(format!("remote finalize failed: {}", mv.err));
    }
    Ok(())
}

/// Build the NoCloud seed and drop it on the hypervisor. The seed STAYS
/// attached (persistent cdrom). Returns its path on the node.
pub async fn build_and_upload_seed(hv: &Hv, vm_id: &str, user_data: &str, meta_data: &str, network_config: &str) -> Result<String, String> {
    let work = std::env::temp_dir().join(format!("vm-seed-{}", jobs::short_id()));
    let work_s = work.to_string_lossy().to_string();
    let r = async {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).recursive(true).create(&work).map_err(|e| e.to_string())?;
        for (f, c) in [("user-data", user_data), ("meta-data", meta_data), ("network-config", network_config)] {
            std::fs::write(work.join(f), c).map_err(|e| e.to_string())?;
        }
        let local_iso = format!("{work_s}/seed.iso");
        make_seed_iso(&work_s, &local_iso).await?;
        let data = tokio::fs::read(&local_iso).await.map_err(|e| e.to_string())?;
        if hv.remote {
            if hv.ssh.is_empty() {
                return Err("REMOTE_SSH not configured (required in remote mode)".to_string());
            }
            let dir = remote_writable_iso_dir(hv).await?;
            let seed = format!("{dir}/{vm_id}-seed.iso");
            put_file_remote(hv, &seed, &data).await?;
            let _ = ssh_run(hv, &["chmod", "600", &seed]).await;
            Ok(seed)
        } else {
            let dir = &cfg().iso_dir;
            tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
            let seed = format!("{dir}/{vm_id}-seed.iso");
            tokio::fs::write(&seed, &data).await.map_err(|e| e.to_string())?;
            Ok(seed)
        }
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    r
}

/// Small text GET (checksums) through the guarded client. 1 MiB max.
pub async fn fetch_text(client: &reqwest::Client, url: &str) -> Option<String> {
    let r = tokio::time::timeout(std::time::Duration::from_secs(60), async {
        let resp = client.get(url).send().await.ok()?.error_for_status().ok()?;
        if resp.content_length().is_some_and(|n| n > 1 << 20) {
            return None;
        }
        let b = resp.bytes().await.ok()?;
        (b.len() <= 1 << 20).then(|| String::from_utf8_lossy(&b).into_owned())
    })
    .await;
    r.ok().flatten()
}

fn algo_name(a: SumsAlgo) -> &'static str {
    match a {
        SumsAlgo::Sha256 => "sha256",
        SumsAlgo::Sha512 => "sha512",
    }
}

/// SHA of a local or remote file. None on failure.
pub async fn hash_file(hv: &Hv, path: &str, algo: SumsAlgo) -> Option<String> {
    let tool = format!("{}sum", algo_name(algo));
    let r = if hv.remote { ssh_run(hv, &[&tool, path]).await.ok()? } else { run(&s(&[&tool, path])).await };
    if !r.ok() {
        return None;
    }
    let h = r.out.split_whitespace().next().unwrap_or("").to_lowercase();
    (h.len() >= 64 && h.len() <= 128 && h.bytes().all(|b| b.is_ascii_hexdigit())).then_some(h)
}

/// Upstream file name of a cloud image URL (sums lookup key).
pub fn upstream_base(url: &str) -> String {
    url.split('?').next().unwrap_or("").rsplit('/').next().unwrap_or("").to_string()
}

#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    /// Checksum matched.
    Ok,
    /// No checksum available (sums unreachable / no line): best-effort accept.
    Unverified,
    /// Mismatch (or unreadable file while a checksum WAS published).
    Mismatch,
}

/// Decision table (pure): expected hash (from sums) vs computed hash.
pub fn verdict(want: Option<&str>, got: Option<&str>) -> Verdict {
    match (want, got) {
        (None, _) => Verdict::Unverified,
        (Some(w), Some(g)) if w.eq_ignore_ascii_case(g) => Verdict::Ok,
        _ => Verdict::Mismatch,
    }
}

/// Cloud base image download job. the TS downloaded straight to the
/// pool path, marked the job OK, and only THEN verified the checksum -
/// any pool refresh in between (VM creation does one) exposed the
/// unverified file as a volume and a VM could be created on top of an image
/// that was deleted a minute later for checksum mismatch. Here the part file
/// is verified BEFORE being published under the volume name.
pub async fn run_cloud_fetch(id: String, img: &'static CloudImage, final_p: String, pool: String, hv: Hv, client: reqwest::Client) {
    let part = jobs::part_path(&final_p, &id);
    let r = async {
        jobs::download_to(&id, &client, &img.url, &hv, &part).await?;
        let sums = fetch_text(&client, &img.sums_url).await;
        let want = sums.as_deref().and_then(|t| parse_sums_line(t, &upstream_base(&img.url)));
        let got = if want.is_some() { hash_file(&hv, &part, img.sums_algo).await } else { None };
        match verdict(want.as_deref(), got.as_deref()) {
            Verdict::Ok => audit("cloud-fetch", &img.vol, &format!("checksum {} ok", algo_name(img.sums_algo)), None),
            Verdict::Unverified => audit("cloud-fetch", &img.vol, "checksum unavailable, accepted best-effort", None),
            Verdict::Mismatch => {
                jobs::rm_part(&hv, &part).await;
                audit("cloud-fetch", &img.vol, "failed: checksum mismatch", None);
                return Err(format!("checksum {} mismatch (file deleted)", algo_name(img.sums_algo)));
            }
        }
        jobs::finalize(&hv, &part, &final_p).await?;
        Ok::<(), String>(())
    }
    .await;
    match r {
        Ok(()) => {
            crate::storage::refresh_pool(&hv, &pool).await;
            jobs::fetch_finish(&id, Ok(()));
            let size = jobs::fetch_get(&id).map(|f| f.received).unwrap_or(0);
            audit("iso-fetch", &img.vol, &format!("{size} bytes ok"), None);
            notify("iso.fetched", serde_json::json!({ "file": img.vol, "ok": true, "size": size }));
        }
        Err(e) => {
            jobs::fetch_finish(&id, Err(e.clone()));
            audit("iso-fetch", &img.vol, &format!("failed: {e}"), None);
            notify("iso.fetched", serde_json::json!({ "file": img.vol, "ok": false, "error": e }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ED: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@host";

    fn body(cloud: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "cloud": cloud })
    }

    #[test]
    fn cloud_block_validation() {
        let ok = check_cloud(&body(serde_json::json!({"distro":"debian-13","username":"soren","sshKeys":[format!("{ED}\nsecond line")]})), "Web-1").unwrap();
        assert_eq!(ok.hostname, "web-1");
        assert_eq!(ok.ssh_keys, vec![ED.to_string()]);
        assert!(ok.sudo);
        assert_eq!(ok.password, None);
        let nosudo = check_cloud(&body(serde_json::json!({"distro":"debian-13","username":"soren","password":"pw","sudo":false})), "web").unwrap();
        assert!(!nosudo.sudo);
        assert_eq!(nosudo.password.as_deref(), Some("pw"));
        for bad_body in [
            serde_json::json!({"distro":"nope","username":"soren","password":"x"}),
            serde_json::json!({"distro":"debian-13","username":"root","password":"x"}),
            serde_json::json!({"distro":"debian-13","username":"soren"}),
            serde_json::json!({"distro":"debian-13","username":"soren","sshKeys":["garbage"]}),
            serde_json::json!({"distro":"debian-13","username":"soren","hostname":"-bad","password":"x"}),
        ] {
            assert_eq!(check_cloud(&body(bad_body.clone()), "web").unwrap_err().status.as_u16(), 400, "{bad_body}");
        }
        let eleven: Vec<String> = (0..11).map(|_| ED.to_string()).collect();
        assert!(check_cloud(&body(serde_json::json!({"distro":"debian-13","username":"soren","sshKeys":eleven})), "web").is_err());
    }

    #[test]
    fn password_limit_is_in_bytes() {
        let mk = |pw: &str| check_cloud(&body(serde_json::json!({"distro":"debian-13","username":"soren","password":pw})), "web");
        assert!(mk(&"a".repeat(72)).is_ok());
        assert!(mk(&"a".repeat(73)).is_err());
        // 72 characters but 144 bytes: the TS accepted it.
        assert!(mk(&"ø".repeat(72)).is_err());
        assert!(mk(&"ø".repeat(36)).is_ok());
    }

    #[tokio::test]
    async fn bcrypt_hash_is_2b_and_verifies() {
        let h = hash_password("s3cret").await.unwrap();
        assert!(h.starts_with("$2b$10$"), "{h}");
        assert!(bcrypt::verify("s3cret", &h).unwrap());
    }

    #[test]
    fn seed_argv() {
        let a = seed_iso_args(&["xorrisofs", "-as", "mkisofs"], "/w/seed.iso", "/w");
        assert_eq!(&a[..5], ["xorrisofs", "-as", "mkisofs", "-o", "/w/seed.iso"]);
        assert!(a.contains(&"user-data=/w/user-data".to_string()));
        assert!(a.contains(&"network-config=/w/network-config".to_string()));
    }

    #[test]
    fn checksum_decisions() {
        assert_eq!(verdict(None, None), Verdict::Unverified);
        assert_eq!(verdict(Some("ab"), Some("AB")), Verdict::Ok);
        assert_eq!(verdict(Some("ab"), Some("cd")), Verdict::Mismatch);
        // A published checksum but an unreadable file is NOT a pass.
        assert_eq!(verdict(Some("ab"), None), Verdict::Mismatch);
        assert_eq!(upstream_base("https://h/a/b/noble.img?x=1"), "noble.img");
    }
}
