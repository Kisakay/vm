//! KisaVM - multi-host libvirt dashboard. Rust server (axum + tokio).

mod config;
mod db;
mod error;
mod parse;
mod types;

fn main() {
    println!("KisaVM {}", config::cfg().app_version);
}
