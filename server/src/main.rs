//! KisaVM - multi-host libvirt dashboard. Rust server (axum + tokio).

mod accounts;
mod assets;
mod audit;
mod auth;
mod avatars;
mod cloud;
mod config;
mod ctx;
mod db;
mod error;
mod exec;
mod host;
mod http;
mod hv;
mod hv_mgmt;
mod incus;
mod jobs;
mod mailer;
mod metrics;
mod onboarding;
mod openapi;
mod parse;
mod pat;
mod pty;
mod probe;
mod pubip;
mod routes;
mod scheduler;
mod scopes;
mod smtp;
mod ssh_serial;
mod storage;
mod tickets;
mod types;
mod vms;
mod ws;

use config::cfg;
use std::net::SocketAddr;

fn usage() -> ! {
    eprintln!("usage: kisavm [serve | genkey [file] | totp-secret [file] | send-mail <to> <subject> (body on stdin) | version]");
    std::process::exit(2)
}

/// `kisavm genkey [file]`: write a fresh `vm_…` API key (chmod 600).
fn genkey(file: Option<String>) {
    let path = file.unwrap_or_else(|| cfg().api_key_file.clone());
    let key = format!("vm_{}", tickets::random_token());
    if let Some(parent) = std::path::Path::new(&path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::path::Path::new(&path).exists() {
        eprintln!("refusing to overwrite existing key file {path}");
        std::process::exit(1);
    }
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?;
        writeln!(f, "{key}")
    };
    if let Err(e) = write() {
        eprintln!("cannot write {path}: {e}");
        std::process::exit(1);
    }
    eprintln!("API key written to {path}");
    println!("{key}");
}

/// `kisavm totp-secret [file]`: new base32 TOTP secret for the API key
/// second factor (written chmod 600 when a file is given) + otpauth URL.
fn totp_secret(file: Option<String>) {
    let secret = parse::new_totp_secret();
    if let Some(path) = file {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let res = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).and_then(|mut f| writeln!(f, "{secret}"));
        if let Err(e) = res {
            eprintln!("cannot write {path}: {e} (refusing to overwrite an existing secret)");
            std::process::exit(1);
        }
        eprintln!("TOTP secret written to {path} - set TOTP_FILE={path}");
    }
    println!("secret: {secret}");
    println!("url:    otpauth://totp/kisavm?secret={secret}&issuer=kisavm&digits=6&period=30");
}

/// `kisavm send-mail <to> <subject>`: send stdin as a text mail through the
/// configured SMTP relay (`SMTP_*`), e.g. from the test runner.
fn send_mail_cli(to: &str, subject: &str) {
    use std::io::Read;
    let mut body = String::new();
    if let Err(e) = std::io::stdin().read_to_string(&mut body) {
        eprintln!("cannot read body from stdin: {e}");
        std::process::exit(1);
    }
    let Some(conf) = smtp::smtp_config_from_env() else {
        eprintln!("SMTP not configured (SMTP_HOST / SMTP_FROM…)");
        std::process::exit(1);
    };
    audit::tls_init();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("tokio runtime");
    if let Err(e) = rt.block_on(smtp::send_mail(&conf, to, subject, &body, "")) {
        eprintln!("send failed: {e}");
        std::process::exit(1);
    }
    eprintln!("mail sent to {to}");
}

fn main() {
    tracing_subscriber::fmt().with_target(false).with_writer(std::io::stderr).init();
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        None | Some("serve") => {}
        Some("genkey") => return genkey(args.next()),
        Some("totp-secret") => return totp_secret(args.next()),
        Some("send-mail") => {
            let (Some(to), Some(subject)) = (args.next(), args.next()) else { usage() };
            return send_mail_cli(&to, &subject);
        }
        Some("version" | "--version" | "-V") => return println!("kisavm {}", cfg().app_version),
        _ => usage(),
    }
    // Single crypto backend (ring) for reqwest, lettre and russh.
    audit::tls_init();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
    rt.block_on(serve());
}

async fn serve() {
    let c = cfg();
    let keys = match auth::load_keys() {
        Ok(k) => k,
        Err(e) => {
            eprintln!("ERROR: {e}");
            std::process::exit(1);
        }
    };
    tracing::info!("[auth] API key loaded ({}, {} chars)", keys.source, keys.key_len);
    if !c.totp_file.is_empty() && !keys.totp_on() {
        tracing::error!("[auth] TOTP_FILE set but secret missing/too short - TOTP disabled");
    }
    if keys.totp_on() {
        tracing::info!("[auth] TOTP required in addition to API key");
    }
    if !keys.extra.is_empty() {
        let readers = keys.extra.iter().filter(|(r, _)| *r == types::Role::Reader).count();
        tracing::info!("[auth] {} additional key(s) loaded ({readers} read-only)", keys.extra.len());
    }
    // Sessions restored BEFORE listening (no 401 window after a restart).
    auth::hydrate_sessions();
    if db::udb().is_some() {
        hv_mgmt::import_nix_hvs();
        hv_mgmt::reload_hvs();
    } else {
        hv_mgmt::write_hv_ssh_config();
        incus::reprobe_all(hv::hvs());
    }
    if let Err(e) = std::fs::create_dir_all(&c.avatar_dir) {
        tracing::error!("[avatar] directory unavailable: {e}");
    }
    if c.remote && c.libvirt_known_hosts_verify == "ignore" {
        tracing::warn!("LIBVIRT_KNOWN_HOSTS_VERIFY=ignore: hypervisor host key is NOT verified (MITM possible).");
    }
    // VM identity backfill (best-effort, non-blocking).
    tokio::spawn(async {
        let Some(d) = db::udb() else { return };
        for node in hv::hvs() {
            let o = exec::virsh(&node, &["list", "--all", "--name"]).await;
            if o.ok() {
                let names: Vec<String> = o.out.lines().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
                if let Err(e) = d.backfill_vm_names(&names) {
                    tracing::error!("[vm_names] backfill failed: {e}");
                }
            }
        }
    });
    // Housekeeping: tickets, sessions, rate-limit tables, account tokens.
    tokio::spawn(async {
        let mut iv = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            iv.tick().await;
            tickets::purge_all();
            auth::purge_sessions();
            auth::purge_fails();
            if let Some(d) = db::udb() {
                let _ = d.purge_tokens(tickets::now_ms());
                let _ = d.purge_api_tokens(tickets::now_ms());
            }
        }
    });
    metrics::start();
    scheduler::start();
    if c.serial_ssh_port > 0 {
        tokio::spawn(ssh_serial::start());
    }

    let addr: SocketAddr = match format!("{}:{}", c.host, c.port).parse() {
        Ok(a) => a,
        Err(_) => match tokio::net::lookup_host((c.host.as_str(), c.port)).await.ok().and_then(|mut i| i.next()) {
            Some(a) => a,
            None => {
                eprintln!("ERROR: cannot resolve HOST={}", c.host);
                std::process::exit(1);
            }
        },
    };
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("ERROR: cannot listen on {addr}: {e}");
            std::process::exit(1);
        }
    };
    let mode = match exec::remote_host(&hv::default_hv()) {
        Some(h) => format!("remote: {h}"),
        None => "local daemon".into(),
    };
    tracing::info!("KisaVM {} on http://{addr} ({mode})", c.app_version);
    let app = http::router().into_make_service_with_connect_info::<SocketAddr>();
    let shutdown = async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("sigterm");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = term.recv() => {},
        }
        tracing::info!("shutting down");
    };
    if let Err(e) = axum::serve(listener, app).with_graceful_shutdown(shutdown).await {
        eprintln!("server error: {e}");
        std::process::exit(1);
    }
}
