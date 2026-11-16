//! Shared backend types (port of `src/types.ts`).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    Reader,
    User,
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Role::Admin => "admin",
            Role::Reader => "reader",
            Role::User => "user",
        }
    }
    /// Lenient parse used for persisted rows (unknown → user, least privilege).
    pub fn parse_lenient(s: &str) -> Role {
        match s {
            "admin" => Role::Admin,
            "reader" => Role::Reader,
            _ => Role::User,
        }
    }
}

/// A hypervisor node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hv {
    pub id: String,
    pub name: String,
    /// libvirt URI (`qemu+ssh://user@host/system`), empty = local daemon.
    pub uri: String,
    /// `user@host` for direct SSH (disks, ISOs), empty in local mode.
    pub ssh: String,
    pub pool: String,
    pub remote: bool,
}
