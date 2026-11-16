//! Local dates, expiry, VM description and the minute scheduler predicate.

use serde::{Deserialize, Serialize};

use super::{ParseError, err, js_len};

/// Broken-down local time (server timezone), the equivalent of a JS `Date`'s
/// `getFullYear/getMonth+1/getDate/getHours/getMinutes/getDay`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalTime {
    pub year: i32,
    /// 1–12
    pub month: u32,
    /// 1–31
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
    /// 0 = Sunday … 6 = Saturday (JS `getDay()`).
    pub weekday: u32,
}

/// Unix seconds → local broken-down time (honours `TZ`, like JS `Date`).
pub fn local_from_unix(secs: i64) -> LocalTime {
    let t = secs as libc::time_t;
    // SAFETY: `tm` is plain old data; localtime_r only writes into it.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let ok = unsafe { !libc::localtime_r(&t, &mut tm).is_null() };
    if !ok {
        return LocalTime { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0, weekday: 4 };
    }
    LocalTime {
        year: tm.tm_year + 1900,
        month: (tm.tm_mon + 1) as u32,
        day: tm.tm_mday as u32,
        hour: tm.tm_hour as u32,
        minute: tm.tm_min as u32,
        second: tm.tm_sec.min(59) as u32,
        weekday: tm.tm_wday as u32,
    }
}

pub fn local_now() -> LocalTime {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    local_from_unix(secs)
}

/// Local date `YYYY-MM-DD` (lexicographically comparable).
pub fn today_str(d: &LocalTime) -> String {
    format!("{:04}-{:02}-{:02}", d.year, d.month, d.day)
}

/// `todayStr()` with the default argument (now).
pub fn today_str_now() -> String {
    today_str(&local_now())
}

fn days_in_month(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        _ => 0,
    }
}

/// Optional expiry: `""` → `None`, otherwise a valid `YYYY-MM-DD` strictly after `today`.
///
/// the TS accepted `today`, but `isExpired(today, today)` is true (and
/// the UI badge agrees), so a VM/pending created with expiry = today was
/// powered off / cancelled by the scheduler within 30 s.
pub fn parse_expiry_date(s: &str, today: &str) -> Result<Option<String>, ParseError> {
    let t = s.trim();
    if t.is_empty() {
        return Ok(None);
    }
    if !re!(r"^\d{4}-\d{2}-\d{2}$").is_match(t) {
        return err("invalid date (YYYY-MM-DD)");
    }
    let y: i32 = t[0..4].parse().unwrap_or(0);
    let m: u32 = t[5..7].parse().unwrap_or(0);
    let d: u32 = t[8..10].parse().unwrap_or(0);
    if y == 0 || d == 0 || d > days_in_month(y, m) {
        return err("nonexistent date");
    }
    if t < today {
        return err("date already passed");
    }
    if t == today {
        return err("expiry must be after today");
    }
    Ok(Some(t.to_string()))
}

/// True once the expiry date is reached (date comparison, not time).
pub fn is_expired(expires_at: Option<&str>, today: &str) -> bool {
    matches!(expires_at, Some(e) if !e.is_empty() && e <= today)
}

/// VM description: trim + 280 chars max; tab/newline allowed, other controls rejected.
pub fn check_vm_description(s: &str) -> Result<String, ParseError> {
    let t = s.trim();
    if js_len(t) > 280 {
        return err("description: 280 characters maximum");
    }
    if t.chars().any(|c| matches!(c, '\x00'..='\x08' | '\x0b'..='\x1f' | '\x7f')) {
        return err("description: control characters not allowed");
    }
    Ok(t.to_string())
}

// ---------------------------------------------------------------- schedules

pub const SCHED_ACTIONS: &[&str] = &["start", "shutdown", "reboot", "snapshot", "backup"];

fn yes() -> bool {
    true
}

/// One schedule row (persisted JSON, edited by the frontend).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleEntry {
    pub id: String,
    pub action: String,
    /// `HH:MM`, local time.
    pub at: String,
    #[serde(default)]
    pub days: Vec<i64>,
    /// Missing = enabled (`e.enabled !== false`).
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Retention for snapshot/backup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep: Option<u32>,
}

/// Entries due at the current local minute (`HH:MM` + weekdays 0–6).
pub fn schedule_due<'a>(entries: &'a [ScheduleEntry], now: &LocalTime) -> Vec<&'a ScheduleEntry> {
    let hh = format!("{:02}:{:02}", now.hour, now.minute);
    let dow = now.weekday as i64;
    entries
        .iter()
        .filter(|e| e.enabled && e.at == hh && e.days.contains(&dow) && SCHED_ACTIONS.contains(&e.action.as_str()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(year: i32, month: u32, day: u32, hour: u32, minute: u32, weekday: u32) -> LocalTime {
        LocalTime { year, month, day, hour, minute, second: 0, weekday }
    }

    fn sched() -> Vec<ScheduleEntry> {
        let e = |id: &str, action: &str, at: &str, days: &[i64], enabled: bool, keep: Option<u32>| ScheduleEntry {
            id: id.into(),
            action: action.into(),
            at: at.into(),
            days: days.to_vec(),
            enabled,
            keep,
        };
        vec![
            e("a", "start", "08:00", &[1, 2, 3, 4, 5], true, None),
            e("b", "shutdown", "20:00", &[1, 2, 3, 4, 5], true, None),
            e("c", "reboot", "08:00", &[0, 6], true, None),
            e("d", "start", "08:00", &[1], false, None),
            e("e", "snapshot", "03:00", &[1, 2, 3, 4, 5, 6, 0], true, Some(7)),
            e("f", "backup", "04:00", &[0], true, Some(3)),
            e("g", "format", "08:00", &[1], true, None),
        ]
    }

    fn ids(v: Vec<&ScheduleEntry>) -> Vec<&str> {
        v.into_iter().map(|e| e.id.as_str()).collect()
    }

    #[test]
    fn schedule_ported() {
        let s = sched();
        // Monday 2026-10-12
        assert_eq!(ids(schedule_due(&s, &at(2026, 10, 12, 8, 0, 1))), ["a"]);
        assert_eq!(ids(schedule_due(&s, &at(2026, 10, 12, 20, 0, 1))), ["b"]);
        assert_eq!(ids(schedule_due(&s, &at(2026, 10, 11, 8, 0, 0))), ["c"]);
        assert_eq!(ids(schedule_due(&s, &at(2026, 10, 12, 3, 0, 1))), ["e"]);
        assert_eq!(ids(schedule_due(&s, &at(2026, 10, 11, 4, 0, 0))), ["f"]);
        assert!(schedule_due(&s, &at(2026, 10, 12, 8, 1, 1)).is_empty());
    }

    #[test]
    fn schedule_entry_json_lenient() {
        let e: ScheduleEntry = serde_json::from_str(r#"{"id":"x","action":"start","at":"08:00"}"#).unwrap();
        assert!(e.enabled);
        assert!(e.days.is_empty());
        assert!(schedule_due(std::slice::from_ref(&e), &at(2026, 1, 5, 8, 0, 1)).is_empty());
        let j = serde_json::to_string(&e).unwrap();
        assert!(!j.contains("keep"));
        let k: ScheduleEntry = serde_json::from_str(r#"{"id":"y","action":"backup","at":"04:00","days":[0],"enabled":false,"keep":3}"#).unwrap();
        assert_eq!((k.enabled, k.keep), (false, Some(3)));
    }

    #[test]
    fn local_time_conversion_is_consistent() {
        let lt = local_from_unix(1_790_000_000);
        assert!((1..=12).contains(&lt.month) && (1..=31).contains(&lt.day) && lt.weekday <= 6);
        assert!(re!(r"^\d{4}-\d{2}-\d{2}$").is_match(&today_str_now()));
        assert_eq!(today_str(&at(2026, 3, 7, 0, 0, 6)), "2026-03-07");
    }

    #[test]
    fn expiry_ported() {
        assert_eq!(parse_expiry_date("", "2026-10-12").unwrap(), None);
        assert_eq!(parse_expiry_date("  ", "2026-10-12").unwrap(), None);
        assert_eq!(parse_expiry_date("2026-10-13", "2026-10-12").unwrap().as_deref(), Some("2026-10-13"));
        assert_eq!(parse_expiry_date("12/10/2026", "2026-10-12").unwrap_err().0, "invalid date (YYYY-MM-DD)");
        assert_eq!(parse_expiry_date("2026-02-30", "2026-10-12").unwrap_err().0, "nonexistent date");
        assert_eq!(parse_expiry_date("2026-10-11", "2026-10-12").unwrap_err().0, "date already passed");
        assert!(!is_expired(None, "2026-10-12"));
        assert!(!is_expired(Some(""), "2026-10-12"));
        assert!(!is_expired(Some("2026-10-13"), "2026-10-12"));
        assert!(is_expired(Some("2026-10-12"), "2026-10-12"));
        assert!(is_expired(Some("2026-10-11"), "2026-10-12"));
    }

    #[test]
    fn expiry_today_is_rejected_p20() {
        // TS accepted it although is_expired(today, today) == true
        assert_eq!(parse_expiry_date("2026-10-12", "2026-10-12").unwrap_err().0, "expiry must be after today");
        assert!(is_expired(Some("2026-10-12"), "2026-10-12"));
    }

    #[test]
    fn expiry_calendar_edges() {
        assert!(parse_expiry_date("2028-02-29", "2026-10-12").is_ok());
        assert_eq!(parse_expiry_date("2027-02-29", "2026-10-12").unwrap_err().0, "nonexistent date");
        assert!(parse_expiry_date("2100-02-29", "2026-10-12").is_err());
        assert!(parse_expiry_date("2400-02-29", "2026-10-12").is_ok());
        assert!(parse_expiry_date("2026-13-01", "2026-10-12").is_err());
        assert!(parse_expiry_date("2026-00-10", "2026-10-12").is_err());
        assert!(parse_expiry_date("2026-11-00", "2026-10-12").is_err());
        assert!(parse_expiry_date("2026-1-1", "2026-10-12").is_err());
    }

    #[test]
    fn description() {
        assert_eq!(check_vm_description("  srv web  ").unwrap(), "srv web");
        assert!(check_vm_description(&"x".repeat(281)).is_err());
        assert!(check_vm_description(&"x".repeat(280)).is_ok());
        assert!(check_vm_description("a\rb").is_err());
        assert!(check_vm_description("a\x7fb").is_err());
        assert_eq!(check_vm_description("line1\n\tline2").unwrap(), "line1\n\tline2");
        assert_eq!(check_vm_description("").unwrap(), "");
    }
}
