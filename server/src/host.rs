//! Host statistics (port of `src/host.ts`): `GET /api/host/stats` and the
//! admin push of the live channel.
//!
//! Differences with the TS (bug fixes):
//! - a remote node without SSH (`ssh` empty) no longer fails the whole
//!   call - network/uptime degrade to empty instead of a 500.
//! - rates are computed over the interval between the two counter
//!   reads, not from before the first read to after the second one (which
//!   included two SSH round-trips on remote nodes and under-reported).
//! - 32-bit counter wrap is unwrapped instead of reported as 0.

use crate::config::cfg;
use crate::error::{ApiError, bad};
use crate::exec::{run_timeout, ssh_run, virsh_cmd};
use crate::parse::{IfaceCounters, parse_dommemstat, parse_pool_info, parse_proc_net_dev};
use crate::types::Hv;
use crate::vms::parse_dominfo;
use serde::Serialize;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Per-command limit for the host panel (it is polled; never hang).
const HOST_CMD_TIMEOUT: Duration = Duration::from_secs(20);
/// Gap between the two counter samples (same as the TS).
const SAMPLE_GAP: Duration = Duration::from_millis(600);

async fn virsh_t(hv: &Hv, args: &[&str]) -> crate::exec::Out {
    let cmd = virsh_cmd(hv, args);
    run_timeout(&cmd, HOST_CMD_TIMEOUT).await
}

/// `/proc/net/dev` of the node (empty on any failure).
pub async fn read_net(hv: &Hv) -> Vec<IfaceCounters> {
    if hv.remote {
        return match ssh_run(hv, &["cat", "/proc/net/dev"]).await {
            Ok(o) if o.ok() => parse_proc_net_dev(&o.out),
            _ => vec![],
        };
    }
    match tokio::fs::read_to_string("/proc/net/dev").await {
        Ok(s) => parse_proc_net_dev(&s),
        Err(_) => vec![],
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Uptime {
    pub sec: u64,
    pub kernel: String,
}

fn parse_uptime_sec(s: &str) -> u64 {
    s.split_whitespace()
        .next()
        .and_then(|x| x.parse::<f64>().ok())
        .filter(|f| f.is_finite() && *f > 0.0)
        .map(|f| f.floor() as u64)
        .unwrap_or(0)
}

fn first_line(s: &str) -> String {
    s.lines().next().unwrap_or("").trim().to_string()
}

pub async fn read_uptime(hv: &Hv) -> Uptime {
    if hv.remote {
        let (u, k) = tokio::join!(ssh_run(hv, &["cat", "/proc/uptime"]), ssh_run(hv, &["uname", "-r"]));
        return Uptime {
            sec: u.map(|o| parse_uptime_sec(&o.out)).unwrap_or(0),
            kernel: k.ok().filter(|o| o.ok()).map(|o| first_line(&o.out)).unwrap_or_default(),
        };
    }
    let sec = tokio::fs::read_to_string("/proc/uptime").await.map(|s| parse_uptime_sec(&s)).unwrap_or(0);
    let kr = run_timeout(&crate::exec::s(&["uname", "-r"]), HOST_CMD_TIMEOUT).await;
    Uptime { sec, kernel: if kr.ok() { first_line(&kr.out) } else { String::new() } }
}

/// `key : value` lines of `virsh nodecpustats`.
pub fn parse_kv(text: &str) -> HashMap<String, String> {
    static RE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^\s*([A-Za-z0-9_.-]+)\s*:\s*(\S+)").expect("re"));
    let mut m = HashMap::new();
    for l in text.lines() {
        if let Some(c) = RE.captures(l) {
            m.insert(c[1].to_string(), c[2].to_string());
        }
    }
    m
}

fn kv_num(m: &HashMap<String, String>, k: &str) -> f64 {
    m.get(k).and_then(|v| v.parse::<f64>().ok()).filter(|f| f.is_finite()).unwrap_or(0.0)
}

/// Host CPU busy % between two `nodecpustats` samples (0 when the total did
/// not advance - no division by zero).
pub fn host_cpu_pct(a: &HashMap<String, String>, b: &HashMap<String, String>) -> f64 {
    let tot = |o: &HashMap<String, String>| ["user", "system", "idle", "iowait"].iter().map(|k| kv_num(o, k)).sum::<f64>();
    let dtot = tot(b) - tot(a);
    let didle = kv_num(b, "idle") - kv_num(a, "idle");
    let pct = if dtot > 0.0 { ((1.0 - didle / dtot) * 100.0).clamp(0.0, 100.0) } else { 0.0 };
    (pct * 10.0).round() / 10.0
}

/// Delta of a monotonically increasing byte counter. A decrease is either a
/// 32-bit wrap (old value fits in u32: unwrap it) or a reset (0).
pub fn counter_delta(a: u64, b: u64) -> u64 {
    if b >= a {
        b - a
    } else if a <= u32::MAX as u64 {
        (u32::MAX as u64 - a) + b + 1
    } else {
        0
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IfaceRate {
    pub name: String,
    pub rx_rate: f64,
    pub tx_rate: f64,
}

/// Per-interface bytes/s between two snapshots taken `dt_s` seconds apart
/// (interfaces missing from the second snapshot are dropped, order of the
/// first one kept). `dt_s` is floored at 0.2 s like the TS.
pub fn iface_rates(n1: &[IfaceCounters], n2: &[IfaceCounters], dt_s: f64) -> Vec<IfaceRate> {
    let dt = if dt_s.is_finite() { dt_s.max(0.2) } else { 0.2 };
    let m2: HashMap<&str, &IfaceCounters> = n2.iter().map(|n| (n.name.as_str(), n)).collect();
    n1.iter()
        .filter_map(|a| {
            let b = m2.get(a.name.as_str())?;
            Some(IfaceRate {
                name: a.name.clone(),
                rx_rate: counter_delta(a.rx, b.rx) as f64 / dt,
                tx_rate: counter_delta(a.tx, b.tx) as f64 / dt,
            })
        })
        .collect()
}

pub fn is_virtual_iface(name: &str) -> bool {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(lo|vnet\d*|virbr\d*|docker\d*|br-[0-9a-f]+|veth[0-9a-f]+|tap\d*)$").expect("re")
    });
    RE.is_match(name)
}

/// HOST_IFACE when present, else the busiest physical NIC, else any
/// physical one, else the first.
pub fn pick_primary<'a>(ifaces: &'a [IfaceRate], host_iface: &str) -> Option<&'a IfaceRate> {
    (if host_iface.is_empty() { None } else { ifaces.iter().find(|i| i.name == host_iface) })
        .or_else(|| ifaces.iter().find(|i| !is_virtual_iface(&i.name) && i.rx_rate + i.tx_rate > 0.0))
        .or_else(|| ifaces.iter().find(|i| !is_virtual_iface(&i.name)))
        .or_else(|| ifaces.first())
}

/// Pool fill alert (rounded %) when ≥ threshold, else 0 (empty pool → 0).
pub fn pool_alert(capacity: u64, allocation: u64, threshold: f64) -> u64 {
    if capacity == 0 {
        return 0;
    }
    let pct = allocation as f64 / capacity as f64 * 100.0;
    if pct >= threshold { pct.round() as u64 } else { 0 }
}

/// Host stats payload (same JSON as `GET /api/host/stats`, without `ok`).
pub async fn get_host_stats(hv: &Hv) -> Result<serde_json::Value, ApiError> {
    let pool_args = ["pool-info", hv.pool.as_str()];
    let (info, mem, c1, pool) = tokio::join!(
        virsh_t(hv, &["nodeinfo"]),
        virsh_t(hv, &["nodememstats"]),
        virsh_t(hv, &["nodecpustats"]),
        virsh_t(hv, &pool_args),
    );
    if !info.ok() {
        return Err(bad(if info.err.is_empty() { "nodeinfo failed".to_string() } else { info.err.clone() }, 500));
    }
    // the interval starts when the first counter read has completed.
    let (net1, up) = tokio::join!(read_net(hv), read_uptime(hv));
    let t1 = Instant::now();
    tokio::time::sleep(SAMPLE_GAP).await;
    let (c2, net2) = tokio::join!(virsh_t(hv, &["nodecpustats"]), read_net(hv));
    let dt = t1.elapsed().as_secs_f64();

    let cpu_pct = host_cpu_pct(&parse_kv(&c1.out), &parse_kv(&c2.out));
    let ifaces = iface_rates(&net1, &net2, dt);
    let primary = pick_primary(&ifaces, &cfg().host_iface).map(|i| i.name.clone());
    let pool_info = if pool.ok() { parse_pool_info(&pool.out) } else { None };
    let alert = pool_info.as_ref().map(|p| pool_alert(p.capacity, p.allocation, cfg().pool_alert_pct)).unwrap_or(0);
    Ok(serde_json::json!({
        "info": parse_dominfo(&info.out),
        "mem": parse_dommemstat(&mem.out),
        "cpuPct": cpu_pct,
        "pool": pool_info,
        "poolAlert": alert,
        "net": {
            "primary": primary,
            "rxRate": ifaces.iter().map(|i| i.rx_rate).sum::<f64>(),
            "txRate": ifaces.iter().map(|i| i.tx_rate).sum::<f64>(),
            "ifaces": ifaces,
        },
        "uptime": up,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ic(name: &str, rx: u64, tx: u64) -> IfaceCounters {
        IfaceCounters { name: name.into(), rx, tx }
    }

    #[test]
    fn cpu_pct_and_zero_interval() {
        let a = parse_kv("user:  100\nsystem: 100\nidle: 800\niowait: 0\n");
        let b = parse_kv("user:  150\nsystem: 150\nidle: 900\niowait: 0\n");
        assert_eq!(host_cpu_pct(&a, &b), 50.0);
        // Same sample twice: no division by zero, no NaN.
        assert_eq!(host_cpu_pct(&a, &a), 0.0);
        // Garbage / empty output.
        assert_eq!(host_cpu_pct(&parse_kv(""), &parse_kv("nope")), 0.0);
        // Counters going backwards (node rebooted between samples) → 0.
        assert_eq!(host_cpu_pct(&b, &a), 0.0);
    }

    #[test]
    fn counter_wrap_and_reset() {
        assert_eq!(counter_delta(10, 25), 15);
        // 32-bit wrap: 2^32-6 → 4 = 10 bytes.
        assert_eq!(counter_delta(u32::MAX as u64 - 5, 4), 10);
        // 64-bit counter that went backwards = reset.
        assert_eq!(counter_delta(10_000_000_000, 5), 0);
    }

    #[test]
    fn rates_per_iface() {
        let n1 = vec![ic("eth0", 1000, 2000), ic("vnet0", 0, 0), ic("gone", 1, 1)];
        let n2 = vec![ic("eth0", 3000, 2000), ic("vnet0", 500, 0)];
        let r = iface_rates(&n1, &n2, 2.0);
        assert_eq!(r.len(), 2);
        assert_eq!(r[0], IfaceRate { name: "eth0".into(), rx_rate: 1000.0, tx_rate: 0.0 });
        assert_eq!(r[1].rx_rate, 250.0);
        // Zero / NaN interval floored to 0.2 s.
        assert_eq!(iface_rates(&n1, &n2, 0.0)[0].rx_rate, 10_000.0);
        assert_eq!(iface_rates(&n1, &n2, f64::NAN)[0].rx_rate, 10_000.0);
    }

    #[test]
    fn primary_selection() {
        let r = vec![
            IfaceRate { name: "lo".into(), rx_rate: 9.0, tx_rate: 9.0 },
            IfaceRate { name: "eno1".into(), rx_rate: 0.0, tx_rate: 0.0 },
            IfaceRate { name: "enp3s0".into(), rx_rate: 5.0, tx_rate: 0.0 },
        ];
        assert_eq!(pick_primary(&r, "").unwrap().name, "enp3s0");
        assert_eq!(pick_primary(&r, "eno1").unwrap().name, "eno1");
        // Stale HOST_IFACE (renamed NIC) falls back.
        assert_eq!(pick_primary(&r, "eth9").unwrap().name, "enp3s0");
        let virt = vec![IfaceRate { name: "virbr0".into(), rx_rate: 0.0, tx_rate: 0.0 }];
        assert_eq!(pick_primary(&virt, "").unwrap().name, "virbr0");
        assert!(pick_primary(&[], "").is_none());
        assert!(is_virtual_iface("br-0a1b") && is_virtual_iface("vnet12") && !is_virtual_iface("bridge0"));
    }

    #[test]
    fn pool_alert_threshold() {
        assert_eq!(pool_alert(0, 0, 90.0), 0);
        assert_eq!(pool_alert(100, 95, 90.0), 95);
        assert_eq!(pool_alert(100, 50, 90.0), 0);
    }

    #[test]
    fn uptime_parse() {
        assert_eq!(parse_uptime_sec("12345.67 999.0\n"), 12345);
        assert_eq!(parse_uptime_sec(""), 0);
        assert_eq!(parse_uptime_sec("nan"), 0);
    }

    #[tokio::test]
    async fn remote_without_ssh_degrades() {
        let hv = Hv {
            id: "x".into(),
            name: "n".into(),
            uri: "qemu+ssh://h/system".into(),
            ssh: String::new(),
            pool: "default".into(),
            remote: true,
        };
        assert!(read_net(&hv).await.is_empty());
        assert_eq!(read_uptime(&hv).await, Uptime { sec: 0, kernel: String::new() });
    }
}
