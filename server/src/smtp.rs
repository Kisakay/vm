//! SMTP sending + mail templates (port of `src/smtp.ts`).
//!
//! The hand-rolled Bun client is replaced by `lettre` (tokio + rustls):
//! same environment variables (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
//! `SMTP_PASS`, `SMTP_FROM`, `SMTP_TLS` = `ssl` | `starttls` | `off`), same
//! texts. Differences (bug fixes):
//! - bodies are sent with CRLF line endings (the TS sent bare LF and
//!   only dot-stuffed lines that followed a CRLF);
//! - recipient addresses and the subject are checked here, at the
//!   transport boundary (no CR/LF, no `<>,;"` address tricks), whatever the
//!   caller validated before.

use lettre::message::header::ContentType;
use lettre::message::{Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::extension::ClientId;
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TlsMode {
    /// Implicit TLS (465).
    Ssl,
    /// Upgrade with STARTTLS (587) - required, never silently plaintext.
    Starttls,
    /// Plaintext (25 / local relay only).
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub pass: String,
    pub from: String,
    pub tls: TlsMode,
}

/// SMTP configuration from the process environment (None = SMTP disabled).
pub fn smtp_config_from_env() -> Option<SmtpConfig> {
    smtp_config_from(|k| std::env::var(k).ok())
}

/// Same as [`smtp_config_from_env`] with an explicit variable source (tests).
pub fn smtp_config_from(get: impl Fn(&str) -> Option<String>) -> Option<SmtpConfig> {
    let host = get("SMTP_HOST").unwrap_or_default().trim().to_string();
    if host.is_empty() {
        return None;
    }
    let tls = match get("SMTP_TLS").as_deref() {
        Some("ssl") => TlsMode::Ssl,
        Some("off") => TlsMode::Off,
        _ => TlsMode::Starttls,
    };
    let default_port = match tls {
        TlsMode::Ssl => 465,
        TlsMode::Off => 25,
        TlsMode::Starttls => 587,
    };
    // The TS `Number("abc")` gave NaN (connect failure at send time); an
    // unparsable port falls back to the mode's default here.
    let port = get("SMTP_PORT").and_then(|p| p.trim().parse::<u16>().ok()).filter(|p| *p > 0).unwrap_or(default_port);
    Some(SmtpConfig {
        from: get("SMTP_FROM").unwrap_or_else(|| format!("KisaVM <noreply@{host}>")),
        host,
        port,
        user: get("SMTP_USER").unwrap_or_default(),
        pass: get("SMTP_PASS").unwrap_or_default(),
        tls,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailContent {
    pub subject: String,
    /// Plain-text version (fallback + text clients).
    pub text: String,
    /// HTML version (layout, buttons).
    pub html: String,
}

pub fn esc_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Clean base URL for links (never any whitespace → never %20).
fn base_url(app_url: &str) -> String {
    let t = app_url.trim();
    t.strip_suffix('/').unwrap_or(t).to_string()
}

/// Single-use link, deliberately short (`/r/<token>` → 302 to the SPA page):
/// long URLs got soft-wrapped by some mail clients and truncated the token.
fn recovery_link(app_url: &str, token: &str) -> String {
    format!("{}/r/{token}", base_url(app_url))
}

/// Shared HTML shell (100% inline styles, mail-client compatible).
fn mail_shell(subject: &str, body: &str) -> String {
    format!(
        concat!(
            "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"></head>",
            "<body style=\"margin:0;padding:0;background:#eef2f7;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;\">",
            "<div style=\"max-width:600px;margin:0 auto;padding:32px 16px;\">",
            "<div style=\"background:#0f172a;border-radius:12px 12px 0 0;padding:20px 28px;\">",
            "<div style=\"color:#ffffff;font-size:18px;font-weight:700;letter-spacing:-0.01em;\">KisaVM</div>",
            "<div style=\"color:#94a3b8;font-size:12.5px;margin-top:2px;\">{}</div></div>",
            "<div style=\"background:#ffffff;border-radius:0 0 12px 12px;padding:28px;color:#334155;font-size:14.5px;line-height:1.6;\">{}</div>",
            "<div style=\"color:#94a3b8;font-size:12px;text-align:center;margin-top:16px;\">Automated email - do not reply.</div>",
            "</div></body></html>"
        ),
        esc_html(subject),
        body
    )
}

/// Action button (single-use links / panel access).
fn mail_btn(href: &str, label: &str) -> String {
    format!(
        "<div style=\"margin:24px 0 8px;\"><a href=\"{}\" style=\"display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 24px;border-radius:8px;\">{}</a></div>",
        esc_html(href),
        esc_html(label)
    )
}

/// Code to copy (email change).
fn mail_code(code: &str) -> String {
    format!(
        "<div style=\"margin:20px 0;text-align:center;\"><span style=\"display:inline-block;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:28px;font-weight:700;letter-spacing:8px;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:10px;padding:12px 20px 12px 28px;color:#0f172a;\">{}</span></div>",
        esc_html(code)
    )
}

const MAIL_IGNORE: &str = "<p>If you did not request this, ignore this message.</p>";
const MAIL_NOT_YOU: &str = "<p>If this isn't for you, ignore this message.</p>";

pub fn email_change_mail(new_email: &str, code: &str) -> MailContent {
    let subject = "Confirm your new KisaVM email";
    MailContent {
        subject: subject.into(),
        text: format!(
            "Hello,\n\nAn email change to {new_email} was requested on KisaVM.\nHere is your confirmation code (valid 15 minutes, 5 attempts max):\n{code}\n\nIf you did not request this, ignore this message.\n"
        ),
        html: mail_shell(
            subject,
            &format!(
                "<p>Hello,</p><p>An email change to <b>{}</b> was requested on KisaVM.</p><p>Here is your confirmation code (valid 15 minutes, 5 attempts max):</p>{}{MAIL_IGNORE}",
                esc_html(new_email),
                mail_code(code)
            ),
        ),
    }
}

pub fn invite_mail(app_url: &str, email: &str, token: &str, valid_for: &str) -> MailContent {
    let link = recovery_link(app_url, token);
    let subject = "Your KisaVM access";
    MailContent {
        subject: subject.into(),
        text: format!(
            "Hello,\n\nA KisaVM account was created for {email}.\nSet your password (12 characters minimum) via this link (valid {valid_for}, single use):\n{link}\n\nIf you did not request this, ignore this message.\n"
        ),
        html: mail_shell(
            subject,
            &format!(
                "<p>Hello,</p><p>A KisaVM account was created for <b>{}</b>.</p><p>Set your password (12 characters minimum) via this link (valid {}, single use):</p>{}{MAIL_IGNORE}",
                esc_html(email),
                esc_html(valid_for),
                mail_btn(&link, "Set my password")
            ),
        ),
    }
}

pub fn reset_mail(app_url: &str, email: &str, token: &str, valid_for: &str) -> MailContent {
    let link = recovery_link(app_url, token);
    let subject = "Reset your KisaVM password";
    MailContent {
        subject: subject.into(),
        text: format!(
            "Hello,\n\nA password reset was requested for {email}.\nChoose a new password via this link (valid {valid_for}, single use):\n{link}\n\nIf you did not request this, ignore this message.\n"
        ),
        html: mail_shell(
            subject,
            &format!(
                "<p>Hello,</p><p>A password reset was requested for <b>{}</b>.</p><p>Choose a new password via this link (valid {}, single use):</p>{}{MAIL_IGNORE}",
                esc_html(email),
                esc_html(valid_for),
                mail_btn(&link, "Choose a new password")
            ),
        ),
    }
}

/// An admin reserves a VM for an account: the owner installs the software.
/// (Called by the VM group - `vms.rs` pending reservations.)
#[allow(dead_code)]
pub fn pending_mail(app_url: &str, email: &str, display: &str, specs: &str, pending_id: &str) -> MailContent {
    let link = format!("{}/#/setup/{pending_id}", base_url(app_url));
    let subject = format!("Set up your VM '{display}' (KisaVM)");
    MailContent {
        text: format!(
            "Hello,\n\nA machine '{display}' ({specs}) was reserved for {email}.\nConfigure the software (ISO or cloud install) via this link:\n{link}\n\nIf this isn't for you, ignore this message.\n"
        ),
        html: mail_shell(
            &subject,
            &format!(
                "<p>Hello,</p><p>A machine <b>{}</b> ({}) was reserved for <b>{}</b>.</p><p>Configure the software (ISO or cloud install) via this link:</p>{}{MAIL_NOT_YOU}",
                esc_html(display),
                esc_html(specs),
                esc_html(email),
                mail_btn(&link, "Set up my VM")
            ),
        ),
        subject,
    }
}

/// One or more existing VMs were just assigned to an account.
pub fn assigned_mail(app_url: &str, email: &str, displays: &[String]) -> MailContent {
    let link = format!("{}/#/machines", base_url(app_url));
    let list = displays.iter().map(|d| format!("- {d}")).collect::<Vec<_>>().join("\n");
    let plural = displays.len() > 1;
    let head = if plural { "The following machines were just assigned to you" } else { "The following machine was just assigned to you" };
    let subject = if plural {
        format!("{} VMs assigned to you (KisaVM)", displays.len())
    } else {
        format!("VM '{}' assigned to you (KisaVM)", displays.first().map(String::as_str).unwrap_or("?"))
    };
    let items: String = displays
        .iter()
        .map(|d| format!("<li style=\"font-family:ui-monospace,Menlo,Consolas,monospace;\">{}</li>", esc_html(d)))
        .collect();
    MailContent {
        text: format!("Hello,\n\n{head} ({email}):\n{list}\n\nFind them in the panel:\n{link}\n\nIf this isn't for you, ignore this message.\n"),
        html: mail_shell(
            &subject,
            &format!(
                "<p>Hello,</p><p>{} (<b>{}</b>) :</p><ul>{items}</ul><p>Find them in the panel:</p>{}{MAIL_NOT_YOU}",
                esc_html(head),
                esc_html(email),
                mail_btn(&link, "View my machines")
            ),
        ),
        subject,
    }
}

// ------------------------------------------------------------------ sending

fn is_invisible(c: char) -> bool {
    matches!(c as u32, 0x80..=0x9f | 0x2028 | 0x2029 | 0x202a..=0x202e | 0x2066..=0x2069)
}

/// Recipient address safe to put in `RCPT TO:<…>` and a `To:` header:
/// the accounts' email check (`[^\s@]+@…`) lets `<`, `>`, `,`, `;`, `"`
/// through, which the TS concatenated raw into the SMTP command and header.
pub fn safe_rcpt(to: &str) -> Result<String, String> {
    let to = to.trim();
    if !crate::parse::is_valid_email(to) {
        return Err("invalid recipient address".into());
    }
    if to.chars().any(|c| c.is_control() || c.is_whitespace() || "<>(),;:\"[]\\".contains(c) || is_invisible(c)) {
        return Err("invalid recipient address".into());
    }
    Ok(to.to_string())
}

/// Subject on one line (CR/LF/controls → space).
pub fn one_line(s: &str) -> String {
    s.chars().map(|c| if c.is_control() || is_invisible(c) { ' ' } else { c }).collect()
}

/// Build the MIME message (multipart text + HTML; text only when `html` is
/// empty, like the TS `html = null`).
pub fn build_message(cfg: &SmtpConfig, to: &str, subject: &str, text: &str, html: &str) -> Result<Message, String> {
    let to = safe_rcpt(to)?;
    let from: Mailbox = cfg.from.trim().parse().map_err(|e| format!("invalid SMTP_FROM: {e}"))?;
    let to: Mailbox = to.parse().map_err(|e| format!("invalid recipient address: {e}"))?;
    let b = Message::builder()
        .from(from)
        .to(to)
        .subject(one_line(subject))
        .date_now()
        .message_id(Some(format!("<{}@kisavm>", hex::encode(rand::random::<[u8; 8]>()))));
    let m = if html.is_empty() {
        b.singlepart(SinglePart::builder().header(ContentType::TEXT_PLAIN).body(text.to_string()))
    } else {
        b.multipart(MultiPart::alternative_plain_html(text.to_string(), html.to_string()))
    };
    m.map_err(|e| format!("cannot build message: {e}"))
}

fn transport(cfg: &SmtpConfig, timeout: Duration) -> Result<AsyncSmtpTransport<Tokio1Executor>, String> {
    let b = match cfg.tls {
        TlsMode::Ssl => AsyncSmtpTransport::<Tokio1Executor>::relay(&cfg.host).map_err(|e| e.to_string())?,
        TlsMode::Starttls => AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&cfg.host).map_err(|e| e.to_string())?,
        TlsMode::Off => {
            tracing::warn!("[smtp] plaintext send (SMTP_TLS=off) - local relay only");
            AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&cfg.host)
        }
    };
    let mut b = b.port(cfg.port).timeout(Some(timeout)).hello_name(ClientId::Domain("kisavm".into()));
    if !cfg.user.is_empty() {
        b = b.credentials(Credentials::new(cfg.user.clone(), cfg.pass.clone()));
    }
    Ok(b.build())
}

/// Send one mail. `html` empty = text only. Errors are returned (callers
/// decide whether it is best-effort).
pub async fn send_mail(cfg: &SmtpConfig, to: &str, subject: &str, text: &str, html: &str) -> Result<(), String> {
    let msg = build_message(cfg, to, subject, text, html)?;
    let t = transport(cfg, Duration::from_secs(15))?;
    match tokio::time::timeout(Duration::from_secs(30), t.send(msg)).await {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(e)) => Err(format!("SMTP: {e}")),
        Err(_) => Err("SMTP: timeout".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conf(tls: TlsMode) -> SmtpConfig {
        SmtpConfig { host: "mx.example".into(), port: 25, user: String::new(), pass: String::new(), from: "KisaVM <noreply@mx.example>".into(), tls }
    }

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |k| pairs.iter().find(|(a, _)| *a == k).map(|(_, v)| v.to_string())
    }

    #[test]
    fn config_from_env() {
        assert_eq!(smtp_config_from(env(&[])), None);
        assert_eq!(smtp_config_from(env(&[("SMTP_HOST", "  ")])), None);
        let c = smtp_config_from(env(&[("SMTP_HOST", "mx.ex")])).unwrap();
        assert_eq!((c.port, c.tls, c.from.as_str()), (587, TlsMode::Starttls, "KisaVM <noreply@mx.ex>"));
        let c = smtp_config_from(env(&[("SMTP_HOST", "mx.ex"), ("SMTP_TLS", "ssl")])).unwrap();
        assert_eq!((c.port, c.tls), (465, TlsMode::Ssl));
        let c = smtp_config_from(env(&[("SMTP_HOST", "mx.ex"), ("SMTP_TLS", "off"), ("SMTP_PORT", "2525"), ("SMTP_USER", "u"), ("SMTP_PASS", "p"), ("SMTP_FROM", "x@y.z")])).unwrap();
        assert_eq!((c.port, c.tls, c.user.as_str(), c.pass.as_str(), c.from.as_str()), (2525, TlsMode::Off, "u", "p", "x@y.z"));
        let c = smtp_config_from(env(&[("SMTP_HOST", "mx.ex"), ("SMTP_PORT", "abc")])).unwrap();
        assert_eq!(c.port, 587);
    }

    #[test]
    fn templates_match_ts_texts() {
        let m = invite_mail("https://vm.ex/ ", "a@b.co", "abcd", "7 days");
        assert_eq!(m.subject, "Your KisaVM access");
        assert!(m.text.contains("A KisaVM account was created for a@b.co.\n"));
        assert!(m.text.contains("(valid 7 days, single use):\nhttps://vm.ex/r/abcd\n"));
        assert!(m.html.contains("href=\"https://vm.ex/r/abcd\""));
        let r = reset_mail("https://vm.ex", "a@b.co", "t0k", "24 hours");
        assert_eq!(r.subject, "Reset your KisaVM password");
        assert!(r.text.contains("https://vm.ex/r/t0k"));
        let p = pending_mail("https://vm.ex", "a@b.co", "web", "2 vCPU", "pid1");
        assert_eq!(p.subject, "Set up your VM 'web' (KisaVM)");
        assert!(p.text.contains("https://vm.ex/#/setup/pid1"));
        let a1 = assigned_mail("https://vm.ex", "a@b.co", &["web".into()]);
        assert_eq!(a1.subject, "VM 'web' assigned to you (KisaVM)");
        let a2 = assigned_mail("https://vm.ex", "a@b.co", &["web".into(), "db".into()]);
        assert_eq!(a2.subject, "2 VMs assigned to you (KisaVM)");
        assert!(a2.text.contains("- web\n- db"));
        let e = email_change_mail("n@b.co", "123456");
        assert!(e.text.contains("\n123456\n"));
        assert!(e.html.contains(">123456</span>"));
    }

    #[test]
    fn html_is_escaped() {
        let p = pending_mail("https://vm.ex", "a@b.co", "<script>", "x\"y", "id");
        assert!(!p.html.contains("<script>"));
        assert!(p.html.contains("&lt;script&gt;"));
        assert!(p.html.contains("x&quot;y"));
    }

    #[test]
    fn recipient_injection_rejected() {
        for bad in ["a@b.co\r\nBcc: x@y.co", "a@b.co>,<x@y.co", "a@b.co;x@y.co", "\"a\"@b.co", "a@b.co,x@y.co", "a@b.co\u{2028}x", "nope"] {
            assert!(safe_rcpt(bad).is_err(), "{bad:?}");
        }
        assert_eq!(safe_rcpt(" a.b+c@d.example ").unwrap(), "a.b+c@d.example");
    }

    #[test]
    fn message_has_no_header_injection_and_crlf_only() {
        let c = conf(TlsMode::Off);
        let m = build_message(&c, "a@b.co", "Hi\r\nBcc: evil@x.co", "line1\n.\nline3\n", "<p>x</p>").unwrap();
        let raw = String::from_utf8(m.formatted()).unwrap();
        // The injected header never becomes a header line.
        assert!(!raw.lines().any(|l| l.to_ascii_lowercase().starts_with("bcc:")), "{raw}");
        // Every LF is part of a CRLF.
        let b = raw.as_bytes();
        for (i, ch) in b.iter().enumerate() {
            if *ch == b'\n' {
                assert!(i > 0 && b[i - 1] == b'\r', "bare LF at {i}");
            }
        }
        assert!(raw.contains("multipart/alternative"));
        assert!(raw.contains("Message-ID: <"));
        assert!(build_message(&c, "a@b.co>,<x@y.co", "s", "t", "").is_err());
        let txt = String::from_utf8(build_message(&c, "a@b.co", "s", "t", "").unwrap().formatted()).unwrap();
        assert!(txt.contains("text/plain") && !txt.contains("multipart"));
    }

    #[test]
    fn bad_from_is_an_error() {
        let mut c = conf(TlsMode::Off);
        c.from = "not an address".into();
        assert!(build_message(&c, "a@b.co", "s", "t", "").is_err());
    }

    #[tokio::test]
    async fn send_to_dead_server_fails_fast() {
        let mut c = conf(TlsMode::Off);
        c.host = "127.0.0.1".into();
        c.port = 1; // nothing listens there
        assert!(send_mail(&c, "a@b.co", "s", "t", "").await.is_err());
    }
}
