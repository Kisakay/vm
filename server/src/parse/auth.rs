//! Account helpers: base32 / TOTP (RFC 6238), email & password policy,
//! OpenSSH public keys, profile names, avatar magic bytes.

use base64::Engine as _;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD_NO_PAD};
use base64::engine::DecodePaddingMode;
use hmac::{KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Digest;

use super::{ParseError, err, has_c0_or_del, js_len};

// ---------------------------------------------------------------- base32 / TOTP

const B32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// RFC 4648 base32 decode (case-insensitive, whitespace ignored, `=` padding optional).
pub fn b32decode(s: &str) -> Result<Vec<u8>, ParseError> {
    let t: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if !re!(r"(?i)^[A-Z2-7]+={0,6}$").is_match(&t) {
        return err("invalid base32 secret");
    }
    let mut bits = 0u32;
    let mut acc = 0u32;
    let mut out = Vec::with_capacity(t.len() * 5 / 8);
    for ch in t.trim_end_matches('=').bytes() {
        let idx = B32.iter().position(|&a| a == ch.to_ascii_uppercase()).unwrap_or(0) as u32;
        acc = ((acc << 5) | idx) & 0xffff;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

/// RFC 4648 base32 encode without padding.
pub fn b32encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(5) * 8);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &b in bytes {
        acc = ((acc << 8) | b as u32) & 0xffff;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(B32[((acc >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(B32[((acc << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// HOTP value (RFC 4226 dynamic truncation) for `counter`, `digits` long.
pub fn hotp(key: &[u8], counter: u64, digits: u32) -> String {
    let mut mac = hmac::Hmac::<sha1::Sha1>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(&counter.to_be_bytes());
    let h = mac.finalize().into_bytes();
    let o = (h[h.len() - 1] & 0x0f) as usize;
    let v = (u32::from(h[o] & 0x7f) << 24) | (u32::from(h[o + 1]) << 16) | (u32::from(h[o + 2]) << 8) | u32::from(h[o + 3]);
    format!("{:0width$}", v % 10u32.pow(digits), width = digits as usize)
}

/// TOTP (SHA-1, 30 s) check returning the matched time-step counter.
///
/// the TS `totpVerify` only returned a boolean, so callers could not
/// refuse a second use of the same code inside its ±window validity (RFC 6238
/// §5.2). Callers must persist the returned step and reject any code whose
/// step is `<=` the last accepted one. An invalid secret yields `None`
/// instead of throwing.
pub fn totp_match(secret_b32: &str, code: &str, now_ms: i64, window: i64) -> Option<i64> {
    let code = code.trim();
    if !re!(r"^\d{6,8}$").is_match(code) {
        return None;
    }
    let key = b32decode(secret_b32).ok()?;
    let digits = code.len() as u32;
    let base = now_ms.div_euclid(30_000);
    let window = window.max(0);
    (-window..=window).map(|w| base + w).find(|&step| {
        step >= 0 && constant_time_eq(hotp(&key, step as u64, digits).as_bytes(), code.as_bytes())
    })
}

/// `totpVerify(secret, code, nowMs, window)`.
pub fn totp_verify(secret: &str, code: &str, now_ms: i64, window: i64) -> bool {
    totp_match(secret, code, now_ms, window).is_some()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// New 160-bit TOTP secret (32 base32 chars).
pub fn new_totp_secret() -> String {
    let mut bytes = [0u8; 20];
    rand::fill(&mut bytes[..]);
    b32encode(&bytes)
}

// ---------------------------------------------------------------- email / password

/// Plausible email (format only).
pub fn is_valid_email(email: &str) -> bool {
    if js_len(email) > 254 {
        return false;
    }
    re!(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$").is_match(email.trim())
}

/// Password policy: `None` if OK, otherwise the rejection reason.
///
/// lower/upper case use Unicode properties. The TS ranges `[\u00e0-\u00ff]` /
/// `[\u00c0-\u00de]` counted `÷` / `×` as letters and ignored every non-Latin-1 letter.
pub fn password_policy(pw: &str) -> Option<&'static str> {
    let len = js_len(pw);
    if len < 12 {
        return Some("12 characters minimum");
    }
    if len > 256 {
        return Some("256 characters maximum");
    }
    if !pw.chars().any(char::is_lowercase) || !pw.chars().any(char::is_uppercase) {
        return Some("lowercase + uppercase required");
    }
    if !pw.bytes().any(|b| b.is_ascii_digit()) {
        return Some("at least one digit required");
    }
    None
}

/// JS `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Per-account TOTP enrollment URL.
pub fn totp_account_url(email: &str, secret: &str) -> String {
    format!(
        "otpauth://totp/kisavm:{}?secret={}&issuer=kisavm&digits=6&period=30",
        encode_uri_component(email),
        encode_uri_component(secret)
    )
}

// ---------------------------------------------------------------- SSH public keys

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSshKey {
    #[serde(rename = "type")]
    pub key_type: String,
    pub b64: String,
    pub fingerprint: String,
}

pub const SSH_KEY_TYPES: &[&str] = &[
    "ssh-ed25519",
    "ssh-rsa",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "sk-ssh-ed25519@openssh.com",
    "sk-ecdsa-sha2-nistp256@openssh.com",
];

/// OpenSSH fingerprint (`SHA256:` + unpadded base64) of the raw key blob.
pub fn ssh_fingerprint_bytes(raw: &[u8]) -> String {
    format!("SHA256:{}", STANDARD_NO_PAD.encode(sha2::Sha256::digest(raw)))
}

/// SSH wire-format reader (RFC 4251 `string` / `mpint`).
struct Wire<'a>(&'a [u8]);
impl<'a> Wire<'a> {
    fn string(&mut self) -> Option<&'a [u8]> {
        if self.0.len() < 4 {
            return None;
        }
        let n = u32::from_be_bytes(self.0[..4].try_into().ok()?) as usize;
        let rest = &self.0[4..];
        if rest.len() < n {
            return None;
        }
        let (s, r) = rest.split_at(n);
        self.0 = r;
        Some(s)
    }
    fn done(&self) -> bool {
        self.0.is_empty()
    }
}

/// Structural check of the key blob against its declared type.
fn ssh_blob_ok(key_type: &str, raw: &[u8]) -> bool {
    let mut w = Wire(raw);
    if w.string() != Some(key_type.as_bytes()) {
        return false;
    }
    let ec = |w: &mut Wire, curve: &str, qlen: usize| {
        w.string() == Some(curve.as_bytes()) && w.string().is_some_and(|q| q.len() == qlen && q[0] == 0x04)
    };
    let ok = match key_type {
        "ssh-ed25519" => w.string().is_some_and(|k| k.len() == 32),
        "sk-ssh-ed25519@openssh.com" => w.string().is_some_and(|k| k.len() == 32) && w.string().is_some(),
        "ssh-rsa" => {
            let e = w.string();
            let n = w.string();
            match (e, n) {
                (Some(e), Some(n)) => {
                    let n = n.strip_prefix(&[0u8]).unwrap_or(n);
                    !e.is_empty() && !n.is_empty() && n.len() * 8 >= 1024
                }
                _ => false,
            }
        }
        "ecdsa-sha2-nistp256" => ec(&mut w, "nistp256", 65),
        "ecdsa-sha2-nistp384" => ec(&mut w, "nistp384", 97),
        "ecdsa-sha2-nistp521" => ec(&mut w, "nistp521", 133),
        "sk-ecdsa-sha2-nistp256@openssh.com" => ec(&mut w, "nistp256", 65) && w.string().is_some(),
        _ => false,
    };
    ok && w.done()
}

/// Parse + validate an OpenSSH public key line (`type base64 [comment]`).
pub fn parse_ssh_pubkey(input: &str) -> Result<ParsedSshKey, ParseError> {
    let line = input.trim().split('\n').next().unwrap_or("").trim();
    if line.is_empty() || line.starts_with('#') {
        return err("empty SSH key");
    }
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 2 {
        return err("expected format: `<type> <base64> [comment]`");
    }
    let (key_type, b64) = (parts[0], parts[1]);
    if !SSH_KEY_TYPES.contains(&key_type) {
        return err("unsupported key type (ed25519/rsa/ecdsa/sk*)");
    }
    if b64.len() < 20 || b64.len() > 4096 || !re!(r"^[A-Za-z0-9+/=]+$").is_match(b64) {
        return err("invalid base64 key");
    }
    // Same leniency as `atob`: padding optional, trailing bits ignored.
    const LENIENT: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let raw = LENIENT.decode(b64).map_err(|_| ParseError::new("invalid base64 key"))?;
    if raw.len() < 12 || raw.len() > 2048 {
        return err("inconsistent key size");
    }
    if !ssh_blob_ok(key_type, &raw) {
        return err("invalid key data (does not match its type)");
    }
    Ok(ParsedSshKey { key_type: key_type.to_string(), b64: b64.to_string(), fingerprint: ssh_fingerprint_bytes(&raw) })
}

// ---------------------------------------------------------------- profile / avatar

/// Unicode format/line controls that must not appear in single-line fields:
/// C1 controls, LINE/PARAGRAPH SEPARATOR, bidi embeddings/overrides/isolates.
pub(crate) fn is_invisible_control(c: char) -> bool {
    matches!(c as u32, 0x80..=0x9f | 0x2028 | 0x2029 | 0x202a..=0x202e | 0x2066..=0x2069)
}

/// Profile name (first/last): 1–64 chars after trim. `None` if OK, else the reason.
///
/// C1 controls, U+2028/2029 line separators and bidi overrides are
/// rejected too (the TS only rejected C0 + DEL).
pub fn validate_profile_name(v: &str) -> Option<&'static str> {
    let s = v.trim();
    if s.is_empty() {
        return Some("required");
    }
    if js_len(s) > 64 {
        return Some("64 characters maximum");
    }
    if has_c0_or_del(s) || s.chars().any(is_invisible_control) {
        return Some("control characters not allowed");
    }
    None
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AvatarKind {
    Png,
    Jpeg,
    Webp,
}

impl AvatarKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            AvatarKind::Png => "png",
            AvatarKind::Jpeg => "jpeg",
            AvatarKind::Webp => "webp",
        }
    }
}

/// Image type by magic bytes (png/jpeg/webp). SVG and anything else → `None`.
pub fn avatar_kind_from_bytes(b: &[u8]) -> Option<AvatarKind> {
    if b.len() < 12 {
        return None;
    }
    if b.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some(AvatarKind::Png);
    }
    if b.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(AvatarKind::Jpeg);
    }
    if b.starts_with(b"RIFF") && &b[8..12] == b"WEBP" {
        return Some(AvatarKind::Webp);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const RFC_SECRET: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const ED: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";
    const RSA: &str = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCMSUlMw+Z9cEN37u9Aewdf+kvDZssv0Xl25fBOTi5Bshh6/WgzE4Q9lezMjwWiHmSI7b0b+ZzwfiESTPwLy12WA9/KEP2w0isfbDcyti10Tz3p8gV0F/0RHcuUFojwfL/U4qiZtU9jvKx4xpZ/64vkM6EL5/d+BMe0Mut/t+9wMRf0dH+R6tjb9u1PDcg5ptk06IiJs4KnknnZWFYTFplIb2XXYYaWEAZieRslXrHHpAyscAyfksJHTZSQw1V+kNL3L9FlQQvDgcMef0oF/lF9BCJ0yRj7FMSP+Q0VWDJS+zy+Hf6Q4jE9u39yGFP7tb0GyToOw2qYngR1fT8SRZMF test";
    const P256: &str = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBKsLU+sHwfcDqPDX6IntDj+6bMdqONMRrgwIAa2/OOuGyUP77cL8NxX+h/ELKvwNNZwK7/RkAPL29F8HwuhiDTk= test";
    const P384: &str = "ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBNOT1B6Bjttf1kDWs8b/E+MC3MXJpTVrjh6hBu5YJWe65R971RrfNNo7oI9GZD8wF3v0hQmGghiT9s0PDoV+Wah9VxAPCHw4okkFUv2Y8f+Q018y2pnjue1uUVqHqi618w== test";
    const P521: &str = "ecdsa-sha2-nistp521 AAAAE2VjZHNhLXNoYTItbmlzdHA1MjEAAAAIbmlzdHA1MjEAAACFBAC6RZo2Vv1SvIK0UPwdaFTFFWSxzsBXMXUAXyVTTY9wnZhQNiOFi9mc4XSH4fe7U5bPd1xD3YU3jV6cl3u/9n/BeQANL0B7RsDTB73SGdVM+u5+5k1BC2gL7XgwnrxEDaKPTKp9R6lHEudOvb/1TKIIy6KmIpMuqMmEexC9e9K0V1NWQw== test";

    #[test]
    fn b32_roundtrip_and_rfc() {
        assert_eq!(b32decode(RFC_SECRET).unwrap(), b"12345678901234567890");
        assert_eq!(b32decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").unwrap(), b"12345678901234567890");
        assert_eq!(b32encode(b"12345678901234567890"), RFC_SECRET);
        assert_eq!(b32decode("MZXW6===").unwrap(), b"foo");
        assert_eq!(b32encode(b"foo"), "MZXW6");
        assert!(b32decode("").is_err());
        assert!(b32decode("ABC1").is_err());
        assert!(b32decode("AB=C").is_err());
    }

    #[test]
    fn totp_rfc_vectors() {
        assert!(totp_verify(RFC_SECRET, "94287082", 59_000, 0));
        assert!(totp_verify(RFC_SECRET, "287082", 59_000, 0));
        assert!(!totp_verify(RFC_SECRET, "000000", 59_000, 0));
        assert!(!totp_verify(RFC_SECRET, "94287082", 29_000, 0));
        assert!(totp_verify(RFC_SECRET, "94287082", 29_000, 1));
        // more RFC 6238 appendix B vectors (SHA-1)
        assert!(totp_verify(RFC_SECRET, "07081804", 1_111_111_109_000, 0));
        assert!(totp_verify(RFC_SECRET, "14050471", 1_111_111_111_000, 0));
        assert!(totp_verify(RFC_SECRET, "89005924", 1_234_567_890_000, 0));
        assert!(totp_verify(RFC_SECRET, "69279037", 2_000_000_000_000, 0));
        assert!(totp_verify(RFC_SECRET, "65353130", 20_000_000_000_000, 0));
    }

    #[test]
    fn totp_input_hygiene() {
        assert!(totp_verify(RFC_SECRET, " 287082\n", 59_000, 0));
        assert!(!totp_verify(RFC_SECRET, "28708", 59_000, 0));
        assert!(!totp_verify(RFC_SECRET, "2870821234", 59_000, 0));
        assert!(!totp_verify(RFC_SECRET, "28a082", 59_000, 0));
        assert!(!totp_verify("not base32!", "287082", 59_000, 1));
        assert!(!totp_verify("", "287082", 59_000, 1));
    }

    #[test]
    fn totp_match_returns_step_for_replay_guard_p12() {
        assert_eq!(totp_match(RFC_SECRET, "94287082", 59_000, 0), Some(1));
        // same code, later inside the window → same step, caller can refuse it
        assert_eq!(totp_match(RFC_SECRET, "94287082", 75_000, 1), Some(1));
        assert_eq!(totp_match(RFC_SECRET, "94287082", 29_000, 1), Some(1));
        assert_eq!(totp_match(RFC_SECRET, "94287082", 120_000, 1), None);
        assert_eq!(totp_match(RFC_SECRET, "94287082", 59_000, -3), Some(1));
    }

    #[test]
    fn new_secret_is_32_chars_and_decodes() {
        let s = new_totp_secret();
        assert_eq!(s.len(), 32);
        assert_eq!(b32decode(&s).unwrap().len(), 20);
        assert_ne!(s, new_totp_secret());
    }

    #[test]
    fn email_ported() {
        assert!(is_valid_email("user@example.com"));
        assert!(is_valid_email("a.b+tag@sub.domain.com"));
        assert!(!is_valid_email("not-an-email"));
        assert!(!is_valid_email("x@y"));
        assert!(!is_valid_email(""));
        assert!(!is_valid_email("a b@x.com"));
        assert!(!is_valid_email("a@b@c.com"));
        assert!(!is_valid_email(&format!("{}@x.com", "a".repeat(250))));
        assert!(!is_valid_email("a@x.f"));
    }

    #[test]
    fn password_ported() {
        assert_eq!(password_policy("short1A"), Some("12 characters minimum"));
        assert_eq!(password_policy("nouppercase123"), Some("lowercase + uppercase required"));
        assert_eq!(password_policy("SansChiffresIciAA"), Some("at least one digit required"));
        assert_eq!(password_policy("GoodPassword123"), None);
        assert_eq!(password_policy(&("Aa1".repeat(86))), Some("256 characters maximum"));
    }

    #[test]
    fn password_unicode_case_p13() {
        // × (U+00D7) / ÷ (U+00F7) are not letters
        assert_eq!(password_policy("motdepasse×123"), Some("lowercase + uppercase required"));
        assert_eq!(password_policy("MOTDEPASSE÷123"), Some("lowercase + uppercase required"));
        // non-Latin-1 cased letters count
        assert_eq!(password_policy("ŁódźKraków2024"), None);
        assert_eq!(password_policy("ПарольДлинный1"), None);
    }

    #[test]
    fn totp_url() {
        assert!(totp_account_url("u@x.com", "ABCDEF").starts_with("otpauth://totp/kisavm:u%40x.com?secret=ABCDEF"));
        assert_eq!(encode_uri_component("a b&ø/~"), "a%20b%26%C3%B8%2F~");
    }

    #[test]
    fn ssh_ported() {
        let p = parse_ssh_pubkey(ED).unwrap();
        assert_eq!(p.key_type, "ssh-ed25519");
        assert_eq!(p.b64, ED.split(' ').nth(1).unwrap());
        // value checked against `ssh-keygen -lf`
        assert_eq!(p.fingerprint, "SHA256:9ggmjrXr6IwMXADEbk8gS1IpOUI8tRGp5+kXHi4Ozfc");
        assert_eq!(parse_ssh_pubkey(&format!("{ED}\n")).unwrap().fingerprint, p.fingerprint);
        for bad in ["", "not-a-key", "ssh-ed25519 !!!", "ssh-foo AAAAC3NzaC1lZDI1NTE5AAAAIAN4", "ssh-ed25519 aGVsbG8=", "$(reboot)", "# comment"] {
            assert!(parse_ssh_pubkey(bad).is_err(), "{bad}");
        }
        let j = serde_json::to_value(&p).unwrap();
        assert_eq!(j["type"], "ssh-ed25519");
    }

    #[test]
    fn ssh_all_types_match_ssh_keygen() {
        let cases = [
            (RSA, "SHA256:kdqgeFOjfZ0njXP3w6TpkscEVEsQPdJgizKsHBA5SoQ"),
            (P256, "SHA256:6Rg77kZVusNWs0ALDKh04IQNLWTNuYHgZ69lIkFUQS4"),
            (P384, "SHA256:kDMmrn8QFHouB3u+Pi//d/CFOplg409Ymjtd6jGb4Zk"),
            (P521, "SHA256:Ly5rIzwDa1RZwDZyodwnwePRfwsDAyvu4Ujm5WUQf4E"),
        ];
        for (k, fp) in cases {
            assert_eq!(parse_ssh_pubkey(k).unwrap().fingerprint, fp);
        }
    }

    #[test]
    fn ssh_garbage_blob_rejected_p14() {
        // valid base64, valid length, but not an SSH key blob
        let junk = format!("ssh-ed25519 {}", base64::engine::general_purpose::STANDARD.encode("this is definitely not an ssh key"));
        assert!(parse_ssh_pubkey(&junk).is_err());
        // a real ed25519 blob declared as ssh-rsa
        let mislabeled = ED.replacen("ssh-ed25519", "ssh-rsa", 1);
        assert!(parse_ssh_pubkey(&mislabeled).is_err());
        // a P-256 blob declared as P-384
        assert!(parse_ssh_pubkey(&P256.replacen("nistp256", "nistp384", 1)).is_err());
        // trailing garbage after the key material
        let raw = base64::engine::general_purpose::STANDARD.decode(ED.split(' ').nth(1).unwrap()).unwrap();
        let mut longer = raw.clone();
        longer.extend_from_slice(b"XYZ");
        let k = format!("ssh-ed25519 {}", base64::engine::general_purpose::STANDARD.encode(&longer));
        assert_eq!(parse_ssh_pubkey(&k).unwrap_err().0, "invalid key data (does not match its type)");
    }

    #[test]
    fn ssh_unpadded_and_multiline() {
        let unpadded = P256.replace("= test", " test");
        assert!(parse_ssh_pubkey(&unpadded).is_ok());
        let p = parse_ssh_pubkey(&format!("  {ED}\r\nssh-rsa second-line")).unwrap();
        assert_eq!(p.key_type, "ssh-ed25519");
        assert!(parse_ssh_pubkey("ssh-ed25519").is_err());
    }

    #[test]
    fn profile_name_ported() {
        assert_eq!(validate_profile_name("Søren"), None);
        assert_eq!(validate_profile_name("  x  "), None);
        assert_eq!(validate_profile_name(""), Some("required"));
        assert_eq!(validate_profile_name("   "), Some("required"));
        assert_eq!(validate_profile_name(&"a".repeat(65)), Some("64 characters maximum"));
        assert_eq!(validate_profile_name(&"a".repeat(64)), None);
        assert_eq!(validate_profile_name("a\nb"), Some("control characters not allowed"));
    }

    #[test]
    fn profile_name_unicode_controls_p15() {
        assert_eq!(validate_profile_name("a\u{2028}b"), Some("control characters not allowed"));
        assert_eq!(validate_profile_name("admin\u{202e}nimda"), Some("control characters not allowed"));
        assert_eq!(validate_profile_name("x\u{85}y"), Some("control characters not allowed"));
        assert_eq!(validate_profile_name("Zoö 李"), None);
    }

    #[test]
    fn avatar_magic() {
        let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
        let jpg = [0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0];
        let webp = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
        assert_eq!(avatar_kind_from_bytes(&png), Some(AvatarKind::Png));
        assert_eq!(avatar_kind_from_bytes(&jpg), Some(AvatarKind::Jpeg));
        assert_eq!(avatar_kind_from_bytes(&webp), Some(AvatarKind::Webp));
        assert_eq!(avatar_kind_from_bytes(b"<svg xmlns='http://www.w3.org/2000/svg'></svg> padded..."), None);
        assert_eq!(avatar_kind_from_bytes(&[1, 2, 3]), None);
        assert_eq!(avatar_kind_from_bytes(b"RIFF\0\0\0\0WAVEfmt "), None);
        assert_eq!(serde_json::to_value(AvatarKind::Jpeg).unwrap(), "jpeg");
        assert_eq!(AvatarKind::Webp.as_str(), "webp");
    }
}
