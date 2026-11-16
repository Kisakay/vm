//! User-Agent + Accept-Language summary for the sessions list.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ClientDevice {
    Phone,
    Tablet,
    Laptop,
    Desktop,
    Server,
    #[default]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub browser: String,
    pub os: String,
    pub device: ClientDevice,
    pub lang: String,
}

impl Default for ClientInfo {
    fn default() -> Self {
        ClientInfo { browser: "?".into(), os: "?".into(), device: ClientDevice::Unknown, lang: "?".into() }
    }
}

/// `name/1.2.3…` → `name 1.2` (tool agents).
fn tool_label(u: &str) -> Option<String> {
    let c = re!(r"^([A-Za-z][A-Za-z0-9+_.-]*)(?:/(\S+))?").captures(u.trim())?;
    let mut s = c[1].to_string();
    if let Some(v) = c.get(2) {
        let short: Vec<&str> = v.as_str().split('.').take(2).collect();
        s.push(' ');
        s.push_str(&short.join("."));
    }
    Some(s)
}

fn major(v: &str) -> &str {
    v.split('.').next().unwrap_or(v)
}

/// Summarize a User-Agent + Accept-Language into bounded labels.
///
/// Edge for Android (`EdgA/…`) was reported as Chrome - the TS regex
/// `EdgA?iOS?\/` requires an `i` after the optional `A`.
pub fn parse_client(ua: &str, accept_lang: &str) -> ClientInfo {
    let u: String = ua.chars().take(512).collect();
    let u = u.as_str();
    let lang = re!(r"^\s*([A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})?)")
        .captures(accept_lang)
        .map_or_else(|| "?".to_string(), |c| c[1].to_string());
    if u.is_empty() {
        return ClientInfo { lang, ..Default::default() };
    }
    let server = re!(r"(?i)curl/|\bwget/|python-requests|go-http-client|undici/|^node/|^bun/|^deno/");
    if server.is_match(u) {
        return ClientInfo {
            browser: tool_label(u).unwrap_or_else(|| "?".into()),
            os: "?".into(),
            device: ClientDevice::Server,
            lang,
        };
    }
    let has = |re: &regex::Regex| re.is_match(u);
    let is_iphone = has(re!(r"(?i)iPhone|iPod"));
    let is_ipad = has(re!(r"(?i)iPad"));
    let is_android = has(re!(r"(?i)Android"));
    let is_mobile = has(re!(r"(?i)Mobile|IEMobile|Windows Phone"));
    let mac = has(re!(r"(?i)Macintosh"));
    let device = if is_iphone || (is_android && is_mobile) || has(re!(r"(?i)Windows Phone")) {
        ClientDevice::Phone
    } else if is_ipad || (is_android && !is_mobile) || has(re!(r"(?i)Tablet|PlayBook")) || (mac && is_mobile) {
        ClientDevice::Tablet
    } else if mac || has(re!(r"(?i)CrOS")) {
        // macOS → laptop by heuristic (no MacBook/iMac signal in the UA).
        ClientDevice::Laptop
    } else if has(re!(r"(?i)Windows NT|Linux|X11")) {
        ClientDevice::Desktop
    } else {
        ClientDevice::Unknown
    };

    let cap = |re: &regex::Regex| re.captures(u).map(|c| c[1].to_string());
    let browser = if let Some(v) = cap(re!(r"Edg(?:A|iOS|e)?/([\d.]+)")) {
        format!("Edge {}", major(&v))
    } else if has(re!(r"OPR/[\d.]+|\bOpera/")) {
        "Opera".to_string()
    } else if let Some(v) = cap(re!(r"SamsungBrowser/([\d.]+)")) {
        format!("Samsung {}", major(&v))
    } else if let Some(v) = cap(re!(r"CriOS/([\d.]+)")) {
        format!("Chrome {}", major(&v))
    } else if let Some(v) = cap(re!(r"FxiOS/([\d.]+)")) {
        format!("Firefox {}", major(&v))
    } else if let Some(v) = (!has(re!(r"Chrome/|Chromium/"))).then(|| cap(re!(r"Version/([\d.]+).*Safari/"))).flatten() {
        format!("Safari {}", major(&v))
    } else if let Some(v) = cap(re!(r"Firefox/([\d.]+)")) {
        format!("Firefox {}", major(&v))
    } else if let Some(v) = cap(re!(r"(?:Chrome|Chromium)/([\d.]+)")) {
        format!("Chrome {}", major(&v))
    } else {
        tool_label(u).unwrap_or_else(|| "?".into())
    };

    let os = if is_iphone {
        "iOS"
    } else if is_ipad {
        "iPadOS"
    } else if is_android {
        "Android"
    } else if has(re!(r"(?i)Windows NT")) {
        "Windows"
    } else if has(re!(r"(?i)Macintosh|Mac OS X")) {
        "macOS"
    } else if has(re!(r"(?i)CrOS")) {
        "ChromeOS"
    } else if has(re!(r"(?i)Linux|X11")) {
        "Linux"
    } else {
        "?"
    };
    ClientInfo { browser, os: os.into(), device, lang }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ci(b: &str, o: &str, d: ClientDevice, l: &str) -> ClientInfo {
        ClientInfo { browser: b.into(), os: o.into(), device: d, lang: l.into() }
    }

    #[test]
    fn ported_cases() {
        use ClientDevice::*;
        let chrome_win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
        assert_eq!(parse_client(chrome_win, "fr-FR,fr;q=0.9"), ci("Chrome 131", "Windows", Desktop, "fr-FR"));
        let safari_ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1";
        assert_eq!(parse_client(safari_ios, "en-US,en;q=0.9"), ci("Safari 17", "iOS", Phone, "en-US"));
        let ff_linux = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
        assert_eq!(parse_client(ff_linux, "de"), ci("Firefox 133", "Linux", Desktop, "de"));
        let android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
        assert_eq!(parse_client(android, ""), ci("Chrome 131", "Android", Phone, "?"));
        let ipad = "Mozilla/5.0 (iPad; CPU OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1";
        assert_eq!(parse_client(ipad, "fr"), ci("Safari 17", "iPadOS", Tablet, "fr"));
        let mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
        assert_eq!(parse_client(mac, "fr-FR"), ci("Chrome 131", "macOS", Laptop, "fr-FR"));
        assert_eq!(parse_client("curl/8.5.0", ""), ci("curl 8.5", "?", Server, "?"));
        assert_eq!(parse_client("", ""), ci("?", "?", Unknown, "?"));
        assert_eq!(parse_client("Wget/1.21 (linux-gnu)", "en"), ci("Wget 1.21", "?", Server, "en"));
    }

    #[test]
    fn default_is_unknown() {
        assert_eq!(ClientInfo::default(), ci("?", "?", ClientDevice::Unknown, "?"));
        let j = serde_json::to_value(ClientInfo::default()).unwrap();
        assert_eq!(j, serde_json::json!({"browser":"?","os":"?","device":"unknown","lang":"?"}));
    }

    #[test]
    fn edge_android_p19() {
        let ua = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.2903.87";
        assert_eq!(parse_client(ua, "").browser, "Edge 131");
        let ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/131.0.2903.87 Version/17.0 Mobile/15E148 Safari/604.1";
        assert_eq!(parse_client(ios, "").browser, "Edge 131");
        let desk = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86";
        assert_eq!(parse_client(desk, "").browser, "Edge 131");
    }

    #[test]
    fn other_browsers_and_devices() {
        let ff_android = "Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0";
        assert_eq!(parse_client(ff_android, ""), ci("Firefox 133", "Android", ClientDevice::Phone, "?"));
        let tab = "Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Safari/537.36";
        assert_eq!(parse_client(tab, ""), ci("Samsung 23", "Android", ClientDevice::Tablet, "?"));
        let opera = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0";
        assert_eq!(parse_client(opera, "").browser, "Opera");
        let cros = "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
        assert_eq!(parse_client(cros, ""), ci("Chrome 131", "ChromeOS", ClientDevice::Laptop, "?"));
        let crios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
        assert_eq!(parse_client(crios, "").browser, "Chrome 131");
        assert_eq!(parse_client("python-requests/2.31.0", "").browser, "python-requests 2.31");
        assert_eq!(parse_client("Go-http-client/1.1", "").device, ClientDevice::Server);
        assert_eq!(parse_client("Mozilla/5.0 (compatible; Googlebot/2.1)", ""), ci("Mozilla 5.0", "?", ClientDevice::Unknown, "?"));
    }

    #[test]
    fn lang_and_length_bound() {
        assert_eq!(parse_client("", "zh-Hant-TW,zh;q=0.9").lang, "zh-Hant");
        assert_eq!(parse_client("", "*").lang, "?");
        let long = format!("x/{}", "1".repeat(5000));
        assert!(parse_client(&long, "").browser.len() <= 520);
    }
}
