//! TEMPORARY stub (branch port/vms) - replaced at merge by the real
//! `mailer.rs` (port of src/mailer.ts + the mail templates of src/smtp.ts).

pub struct Mail {
    pub subject: String,
    pub text: String,
    pub html: String,
}

/// Stub of the "pending setup" mail template.
pub fn pending_mail(app_url: &str, email: &str, display: &str, spec: &str, id: &str) -> Mail {
    let text = format!("{email}: VM {display} ({spec}) - {app_url}/#/setup/{id}");
    Mail { subject: format!("VM {display}"), html: text.clone(), text }
}

/// Stub of `sendAssigned(email, displays)`: best-effort assignment mail,
/// true when sent.
pub async fn send_assigned(_email: &str, _displays: &[String]) -> bool {
    false
}
