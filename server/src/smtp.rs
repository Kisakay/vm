//! TEMPORARY stub (branch port/vms) - replaced at merge by the real
//! `smtp.rs` (port of src/smtp.ts). Only the signatures used by the VM
//! routes are provided.

/// SMTP settings (opaque in this stub).
pub struct SmtpConfig;

/// Stub: SMTP never configured in this branch.
pub fn smtp_config_from_env() -> Option<SmtpConfig> {
    None
}

/// Stub: always fails (never called since the config is `None`).
pub async fn send_mail(_cfg: &SmtpConfig, _to: &str, _subject: &str, _text: &str, _html: &str) -> Result<(), String> {
    Err("smtp stub".into())
}
