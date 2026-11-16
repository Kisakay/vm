//! Best-effort mails: invitation, reset, assignment (port of `src/mailer.ts`).
//!
//! Callers that must not block the HTTP answer spawn these
//! (`tokio::spawn(mailer::send_invite(..))`); errors are only logged.

use crate::config::cfg;
use crate::smtp::{assigned_mail, invite_mail, reset_mail, send_mail, smtp_config_from_env};

pub async fn send_invite(email: String, raw: String) {
    let Some(sc) = smtp_config_from_env() else {
        tracing::error!("[smtp] not configured - forward the invite manually to {email}");
        return;
    };
    let m = invite_mail(&cfg().app_url, &email, &raw, &cfg().invite_ttl_label());
    if let Err(e) = send_mail(&sc, &email, &m.subject, &m.text, &m.html).await {
        tracing::error!("[smtp] invite failed ({email}): {e}");
    }
}

pub async fn send_reset(email: String, raw: String) {
    let Some(sc) = smtp_config_from_env() else {
        tracing::error!("[smtp] not configured - reset requested for {email} (no mail sent)");
        return;
    };
    let m = reset_mail(&cfg().app_url, &email, &raw, &cfg().reset_ttl_label());
    if let Err(e) = send_mail(&sc, &email, &m.subject, &m.text, &m.html).await {
        tracing::error!("[smtp] reset failed ({email}): {e}");
    }
}

/// VM assignment mail (never blocking). Returns whether it was sent.
pub async fn send_assigned(email: String, displays: Vec<String>) -> bool {
    if displays.is_empty() {
        return false;
    }
    let Some(sc) = smtp_config_from_env() else {
        tracing::error!("[smtp] not configured - forward the assignment manually to {email} ({})", displays.join(", "));
        return false;
    };
    let m = assigned_mail(&cfg().app_url, &email, &displays);
    match send_mail(&sc, &email, &m.subject, &m.text, &m.html).await {
        Ok(()) => true,
        Err(e) => {
            tracing::error!("[smtp] assignment failed ({email}): {e}");
            false
        }
    }
}
