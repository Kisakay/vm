//! Pure parsers and helpers - port of `src/lib.ts`. No I/O, no side effects
//! (except `local_now()` / `new_totp_secret()`, which read the clock / RNG).
//!
//! Behavioural differences from the TypeScript original are deliberate bug
//! fixes, each covered by
//! a unit test.
#![allow(dead_code)]

/// `re!("…")` → `&'static Regex`, compiled once.
macro_rules! re {
    ($s:expr) => {{
        static RE: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($s).expect("static regex"));
        &*RE
    }};
}

pub mod auth;
pub mod client;
pub mod cloud;
pub mod dates;
pub mod virsh;

#[allow(unused_imports)]
pub use auth::*;
#[allow(unused_imports)]
pub use client::*;
#[allow(unused_imports)]
pub use cloud::*;
#[allow(unused_imports)]
pub use dates::*;
#[allow(unused_imports)]
pub use virsh::*;

/// Validation error carrying the same user-facing message as the TS `throw new Error(…)`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ParseError(pub String);

impl ParseError {
    pub fn new(msg: impl Into<String>) -> Self {
        ParseError(msg.into())
    }
}

impl From<ParseError> for crate::error::ApiError {
    fn from(e: ParseError) -> Self {
        crate::error::ApiError::new(e.0, 400)
    }
}

pub(crate) fn err<T>(msg: &str) -> Result<T, ParseError> {
    Err(ParseError::new(msg))
}

/// JS `String.prototype.length` (UTF-16 code units) - keeps the TS length limits identical.
pub(crate) fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// C0 controls + DEL (`/[\x00-\x1f\x7f]/`).
pub(crate) fn has_c0_or_del(s: &str) -> bool {
    s.chars().any(|c| (c as u32) < 0x20 || c == '\x7f')
}

/// Rows of a virsh table (`Name  State …` header, `-----` rule, rows).
///
/// virsh translates the header (a localized header under a non-English locale) but the
/// dashed rule is locale-independent, so when a rule is present everything up
/// to and including it is dropped (see P-9/P-10). Without a rule, all lines
/// are returned and the caller applies its legacy header heuristic.
pub(crate) fn table_rows(out: &str) -> (Vec<&str>, bool) {
    let lines: Vec<&str> = out.split('\n').collect();
    match lines.iter().position(|l| {
        let t = l.trim();
        t.len() >= 3 && t.bytes().all(|b| b == b'-')
    }) {
        Some(i) => (lines[i + 1..].to_vec(), true),
        None => (lines, false),
    }
}

/// `/^-+$/`
pub(crate) fn is_rule(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_rows_skips_header_and_rule() {
        let (rows, sep) = table_rows(" Name   State\n-----------\n a  b\n");
        assert!(sep);
        assert_eq!(rows, vec![" a  b", ""]);
    }

    #[test]
    fn table_rows_without_rule_returns_all() {
        let (rows, sep) = table_rows("a b\nc d");
        assert!(!sep);
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn js_len_counts_utf16_units() {
        assert_eq!(js_len("ø"), 1);
        assert_eq!(js_len("😀"), 2);
    }

    #[test]
    fn parse_error_maps_to_400() {
        let e: crate::error::ApiError = ParseError::new("x").into();
        assert_eq!(e.status.as_u16(), 400);
        assert_eq!(e.msg, "x");
    }
}
