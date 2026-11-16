//! `/api/networks` + `/api/pools` routes (port of `src/routes/networks.ts`).
//!
//! Differences with the TS:
//! - a network whose `net-start` fails is undefined again instead of
//!   staying defined + autostarted (a retry then failed with "already exists").
//!
//! The XML is also built with escaping (defence in depth: name and subnet
//! are already validated, so this is not a TS bug).

use crate::config::valid_name;
use crate::ctx::{Ctx, jstr, seg};
use crate::error::{Handled, bad, done};
use crate::exec::{pool_map, virsh};
use crate::parse::{parse_net_list, parse_pool_info, parse_pool_list};
use axum::http::Method;
use serde_json::json;

/// Addresses derived from a `a.b.c.d/len` subnet (len 8..=30).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetPlan {
    pub gateway: String,
    pub netmask: String,
    pub dhcp_from: String,
    pub dhcp_to: String,
}

fn n2ip(n: u32) -> String {
    std::net::Ipv4Addr::from(n).to_string()
}

pub fn plan_subnet(subnet: &str) -> Option<NetPlan> {
    let (ip, len) = subnet.split_once('/')?;
    if len.is_empty() || len.len() > 2 || !len.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let bits: u32 = len.parse().ok()?;
    if !(8..=30).contains(&bits) {
        return None;
    }
    let octets: Vec<&str> = ip.split('.').collect();
    if octets.len() != 4 {
        return None;
    }
    let mut n: u32 = 0;
    for o in octets {
        if o.is_empty() || o.len() > 3 || !o.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let v: u32 = o.parse().ok()?;
        if v > 255 {
            return None;
        }
        n = (n << 8) | v;
    }
    let mask: u32 = u32::MAX << (32 - bits);
    let net = n & mask;
    let bcast = net | !mask;
    Some(NetPlan { gateway: n2ip(net + 1), netmask: n2ip(mask), dhcp_from: n2ip(net + 2), dhcp_to: n2ip(bcast - 1) })
}

/// Minimal XML attribute/text escaping.
pub fn xml_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '\'' => o.push_str("&apos;"),
            '"' => o.push_str("&quot;"),
            c => o.push(c),
        }
    }
    o
}

/// NAT network definition (same XML as the TS, escaped).
pub fn network_xml(name: &str, p: &NetPlan) -> String {
    let e = xml_escape;
    format!(
        "<network><name>{}</name><forward mode='nat'/><bridge stp='on' delay='0'/><ip address='{}' netmask='{}'><dhcp><range start='{}' end='{}'/></dhcp></ip></network>",
        e(name),
        e(&p.gateway),
        e(&p.netmask),
        e(&p.dhcp_from),
        e(&p.dhcp_to)
    )
}

/// virsh args of a network action (None = unknown action).
pub fn action_args<'a>(action: &str, net: &'a str) -> Option<Vec<&'a str>> {
    Some(match action {
        "start" => vec!["net-start", net],
        "destroy" => vec!["net-destroy", net],
        "autostart" => vec!["net-autostart", net],
        "noautostart" => vec!["net-autostart", "--disable", net],
        _ => return None,
    })
}

fn err_or(o: &crate::exec::Out, dflt: &str) -> String {
    if o.err.is_empty() { dflt.to_string() } else { o.err.clone() }
}

async fn create_network(c: &Ctx) -> Handled {
    let b = c.json().await?;
    let name = jstr(&b, "name");
    let subnet = jstr(&b, "subnet");
    if !valid_name(&name) {
        return Err(bad("invalid network name", 400));
    }
    let plan = plan_subnet(&subnet).ok_or_else(|| bad("invalid subnet (e.g. 192.168.100.0/24)", 400))?;
    let xml = network_xml(&name, &plan);
    let tmp = std::env::temp_dir().join(format!("vm-net-{}.xml", &crate::tickets::random_token()[..12]));
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
        f.write_all(xml.as_bytes())?;
    }
    let tmp_s = tmp.to_string_lossy().into_owned();
    let r1 = virsh(&c.hv, &["net-define", &tmp_s]).await;
    let _ = std::fs::remove_file(&tmp);
    if !r1.ok() {
        return Err(bad(err_or(&r1, "net-define failed"), 500));
    }
    let _ = virsh(&c.hv, &["net-autostart", &name]).await;
    let r2 = virsh(&c.hv, &["net-start", &name]).await;
    if !r2.ok() {
        // do not leave a half-created (defined + autostart) network.
        let _ = virsh(&c.hv, &["net-undefine", &name]).await;
        return Err(bad(err_or(&r2, "net-start failed"), 500));
    }
    c.audit("net-create", &format!("{}{}", c.t, name), &subnet);
    crate::audit::notify("net.created", json!({ "hv": c.hv.name, "net": name, "subnet": subnet }));
    done(&json!({ "ok": true, "message": format!("network '{name}' created ({subnet})") }))
}

pub async fn handle(c: &Ctx) -> Handled {
    if c.get("/api/networks") {
        let r = virsh(&c.hv, &["net-list", "--all"]).await;
        if !r.ok() {
            return Err(bad(err_or(&r, "net-list failed"), 500));
        }
        return done(&json!({ "ok": true, "networks": parse_net_list(&r.out) }));
    }
    // Storage pools (creation): state + space, with the server default.
    if c.get("/api/pools") {
        c.require_admin()?;
        let r = virsh(&c.hv, &["pool-list", "--all"]).await;
        if !r.ok() {
            return Err(bad(err_or(&r, "pool-list failed"), 500));
        }
        let hv = &c.hv;
        let pools = pool_map(parse_pool_list(&r.out), 4, |e| async move {
            let info = virsh(hv, &["pool-info", &e.name]).await;
            let usage = if info.ok() { parse_pool_info(&info.out) } else { None };
            json!({ "name": e.name, "state": e.state, "autostart": e.autostart, "usage": usage, "isDefault": e.name == hv.pool })
        })
        .await;
        return done(&json!({ "ok": true, "pools": pools, "defaultPool": c.hv.pool }));
    }
    if c.post("/api/networks") {
        return create_network(c).await;
    }
    if c.method == Method::POST {
        if let Some(p) = seg("/api/networks/:net/:action", &c.path) {
            let (net, action) = (&p[0], &p[1]);
            if !valid_name(net) {
                return Err(bad("invalid network name", 400));
            }
            let args = action_args(action, net).ok_or_else(|| bad("unknown action (start, destroy, autostart, noautostart)", 400))?;
            let r = virsh(&c.hv, &args).await;
            if !r.ok() {
                return Err(bad(err_or(&r, &format!("{action} failed")), 500));
            }
            c.audit(&format!("net-{action}"), &format!("{}{}", c.t, net), "ok");
            return done(&json!({ "ok": true, "message": format!("{action} -> network {net}") }));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subnet_planning() {
        let p = plan_subnet("192.168.100.0/24").unwrap();
        assert_eq!(p, NetPlan { gateway: "192.168.100.1".into(), netmask: "255.255.255.0".into(), dhcp_from: "192.168.100.2".into(), dhcp_to: "192.168.100.254".into() });
        // Host bits are masked off.
        assert_eq!(plan_subnet("10.1.2.77/16").unwrap().gateway, "10.1.0.1");
        assert_eq!(plan_subnet("10.0.0.0/30").unwrap().dhcp_to, "10.0.0.2");
        assert_eq!(plan_subnet("10.0.0.0/8").unwrap().netmask, "255.0.0.0");
        for bad in ["10.0.0.0/31", "10.0.0.0/7", "256.0.0.0/24", "10.0.0/24", "10.0.0.0", "10.0.0.0/", "a.b.c.d/24", "10.0.0.0/24'><x", "1.2.3.4/024", " 1.2.3.4/24"] {
            assert!(plan_subnet(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn xml_is_escaped() {
        let p = plan_subnet("192.168.1.0/24").unwrap();
        let x = network_xml("a</name><forward mode='bridge'/><name>b", &p);
        assert!(!x.contains("<forward mode='bridge'/>"));
        assert!(x.contains("&lt;/name&gt;&lt;forward mode=&apos;bridge&apos;/&gt;"));
        assert_eq!(
            network_xml("lab", &p),
            "<network><name>lab</name><forward mode='nat'/><bridge stp='on' delay='0'/><ip address='192.168.1.1' netmask='255.255.255.0'><dhcp><range start='192.168.1.2' end='192.168.1.254'/></dhcp></ip></network>"
        );
    }

    #[test]
    fn actions() {
        assert_eq!(action_args("noautostart", "n").unwrap(), vec!["net-autostart", "--disable", "n"]);
        assert!(action_args("undefine", "n").is_none());
    }
}
