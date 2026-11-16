//! cloud-init (creation method "cloud", SSH-only): image catalog, validators
//! and NoCloud seed builders (structured YAML, never blind concatenation).

use std::collections::BTreeMap;
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

use super::{ParseError, err, has_c0_or_del};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SumsAlgo {
    Sha256,
    Sha512,
}

/// Official base image (pool cache, outside quota).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CloudImage {
    pub id: String,
    pub label: String,
    pub url: String,
    pub sums_url: String,
    pub sums_algo: SumsAlgo,
    /// Volume name in the pool (deterministic, one per distro).
    pub vol: String,
}

static CLOUD_IMAGES: LazyLock<BTreeMap<String, CloudImage>> = LazyLock::new(|| {
    let mk = |id: &str, label: &str, url: &str, sums_url: &str, sums_algo, vol: &str| {
        (
            id.to_string(),
            CloudImage {
                id: id.into(),
                label: label.into(),
                url: url.into(),
                sums_url: sums_url.into(),
                sums_algo,
                vol: vol.into(),
            },
        )
    };
    BTreeMap::from([
        mk(
            "debian-13",
            "Debian 13",
            "https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2",
            "https://cloud.debian.org/images/cloud/trixie/latest/SHA512SUMS",
            SumsAlgo::Sha512,
            "base-debian13.qcow2",
        ),
        mk(
            "ubuntu-24.04",
            "Ubuntu 24.04 LTS",
            "https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img",
            "https://cloud-images.ubuntu.com/noble/current/SHA256SUMS",
            SumsAlgo::Sha256,
            "base-ubuntu24.04.qcow2",
        ),
    ])
});

/// `CLOUD_IMAGES` catalog, keyed by id (serializes to the same JSON object).
pub fn cloud_images() -> &'static BTreeMap<String, CloudImage> {
    &CLOUD_IMAGES
}

pub fn cloud_image(id: &str) -> Option<&'static CloudImage> {
    CLOUD_IMAGES.get(id)
}

/// `CLOUD_HOSTNAME_RE`: strict RFC 1123 label (lowercase, 1–63, no edge hyphen).
pub fn cloud_hostname_re() -> &'static regex::Regex {
    re!(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
}

pub fn is_cloud_hostname(s: &str) -> bool {
    cloud_hostname_re().is_match(s)
}

/// `CLOUD_USER_RE`: safe Linux username.
pub fn cloud_user_re() -> &'static regex::Regex {
    re!(r"^[a-z_][a-z0-9_-]{0,31}$")
}

pub fn is_cloud_user(s: &str) -> bool {
    cloud_user_re().is_match(s)
}

/// Forbidden usernames: root/role-like, image default users, and
/// accounts and groups that already exist in Debian/Ubuntu cloud images.
/// cloud-init skips `useradd` for an existing user (keeps its nologin shell →
/// the VM is unreachable over SSH) and `useradd` fails outright when a group
/// of the same name exists.
pub const CLOUD_RESERVED_USERS: &[&str] = &[
    "root", "admin", "administrator", "toor", "debian", "ubuntu",
    // system users
    "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail", "news", "uucp", "proxy",
    "www-data", "backup", "list", "irc", "gnats", "nobody", "_apt", "messagebus", "syslog",
    "sshd", "polkitd", "tss", "uuidd", "tcpdump", "landscape", "fwupd-refresh", "usbmux",
    "dnsmasq", "pollinate", "lxd", "systemd-network", "systemd-resolve", "systemd-timesync",
    "systemd-coredump", "systemd-journal", "_chrony", "chrony", "ntp", "postfix",
    // system groups
    "sudo", "adm", "wheel", "staff", "users", "disk", "kvm", "video", "audio", "plugdev",
    "netdev", "dip", "cdrom", "floppy", "tty", "shadow", "utmp", "operator", "input",
    "render", "crontab", "src", "voice", "tape", "dialout", "kmem", "nogroup",
];

/// Double-quoted YAML scalar.
///
/// besides C0/DEL, characters that PyYAML (cloud-init's parser) refuses
/// or treats as line breaks are rejected: C1 controls (U+0080–U+009F, incl.
/// NEL), U+2028/U+2029, U+FEFF and the non-characters U+FFFE/U+FFFF. One
/// such byte in an SSH key comment made the whole user-data unparseable.
pub fn yaml_scalar(s: &str) -> Result<String, ParseError> {
    if has_c0_or_del(s)
        || s.chars().any(|c| matches!(c as u32, 0x80..=0x9f | 0x2028 | 0x2029 | 0xfeff | 0xfffe | 0xffff))
    {
        return err("control characters not allowed in YAML");
    }
    Ok(format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"")))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudUserDataOpts {
    pub hostname: String,
    pub username: String,
    /// Raw OpenSSH public keys (already validated by `parse_ssh_pubkey`).
    pub ssh_keys: Vec<String>,
    pub sudo: bool,
    /// Shadow hash (`$2b$`, `$6$`…) of the console password. `None` = locked (`!`).
    #[serde(default)]
    pub password_hash: Option<String>,
}

/// Structured `#cloud-config` user-data.
///
/// with a console password and no SSH key, the TS emitted
/// `ssh_authorized_keys:` followed by nothing (YAML `null`, schema-invalid -
/// cloud-init expects a non-empty list of strings); the key is omitted instead.
pub fn build_cloud_user_data(o: &CloudUserDataOpts) -> Result<String, ParseError> {
    if !is_cloud_hostname(&o.hostname) {
        return err("invalid hostname");
    }
    if !is_cloud_user(&o.username) || CLOUD_RESERVED_USERS.contains(&o.username.as_str()) {
        return err("invalid or reserved username");
    }
    let pw = o.password_hash.as_deref().filter(|p| !p.is_empty());
    if (o.ssh_keys.is_empty() && pw.is_none()) || o.ssh_keys.len() > 10 {
        return err("1 to 10 SSH keys required (or console password)");
    }
    let keys_block = if o.ssh_keys.is_empty() {
        String::new()
    } else {
        let mut s = String::from("    ssh_authorized_keys:\n");
        for k in &o.ssh_keys {
            s.push_str("      - ");
            s.push_str(&yaml_scalar(k)?);
            s.push('\n');
        }
        s
    };
    let mut y = String::with_capacity(1024);
    y.push_str("#cloud-config\n");
    y.push_str(&format!("hostname: {}\n", yaml_scalar(&o.hostname)?));
    y.push_str("manage_etc_hosts: true\n");
    y.push_str("users:\n");
    y.push_str(&format!("  - name: {}\n", yaml_scalar(&o.username)?));
    if o.sudo {
        y.push_str("    sudo: ALL=(ALL) NOPASSWD:ALL\n");
    }
    y.push_str("    shell: /bin/bash\n");
    // Console (TTY/serial) password only; SSH stays keys-only (ssh_pwauth: false).
    // lock_passwd MUST be false when a hash is provided (cloud-init default: true).
    y.push_str(&format!("    lock_passwd: {}\n", if pw.is_some() { "false" } else { "true" }));
    y.push_str(&format!("    passwd: {}\n", yaml_scalar(pw.unwrap_or("!"))?));
    y.push_str(&keys_block);
    y.push_str(concat!(
        "ssh_pwauth: false\n",
        "packages: [qemu-guest-agent]\n",
        "growpart:\n",
        "  mode: auto\n",
        "  devices: [\"/\"]\n",
        "write_files:\n",
        "  - path: /etc/default/grub.d/99-panel-serial.cfg\n",
        "    owner: root:root\n",
        "    permissions: \"0644\"\n",
        "    content: |\n",
        "      GRUB_CMDLINE_LINUX_DEFAULT=\"console=tty1 console=ttyS0,115200\"\n",
        "      GRUB_TERMINAL=\"console serial\"\n",
        "      GRUB_SERIAL_COMMAND=\"serial --speed=115200 --unit=0 --word=8 --parity=no --stop=1\"\n",
        "runcmd:\n",
        "  - [systemctl, enable, --now, serial-getty@ttyS0.service]\n",
        "  - [update-grub]\n",
    ));
    Ok(y)
}

/// NoCloud meta-data: instance-id = libvirt uuid (always fresh).
pub fn build_cloud_meta_data(uuid: &str, hostname: &str) -> Result<String, ParseError> {
    if !is_cloud_hostname(hostname) {
        return err("invalid hostname");
    }
    Ok(format!("instance-id: {}\nlocal-hostname: {}\n", yaml_scalar(uuid)?, yaml_scalar(hostname)?))
}

/// NoCloud network-config: DHCPv4 on `en*`, non-blocking.
pub fn build_cloud_network_config() -> String {
    concat!(
        "# Guest network (NoCloud)\n",
        "version: 2\n",
        "ethernets:\n",
        "  main:\n",
        "    match:\n",
        "      name: \"en*\"\n",
        "    dhcp4: true\n",
        "    dhcp6: false\n",
        "    optional: true\n",
    )
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY1: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";

    fn opts(hostname: &str, username: &str, keys: &[&str], sudo: bool) -> CloudUserDataOpts {
        CloudUserDataOpts {
            hostname: hostname.into(),
            username: username.into(),
            ssh_keys: keys.iter().map(|s| s.to_string()).collect(),
            sudo,
            password_hash: None,
        }
    }

    #[test]
    fn catalog() {
        let ids: Vec<_> = cloud_images().keys().cloned().collect();
        assert_eq!(ids, ["debian-13", "ubuntu-24.04"]);
        assert_eq!(cloud_image("debian-13").unwrap().sums_algo, SumsAlgo::Sha512);
        assert_eq!(cloud_image("ubuntu-24.04").unwrap().sums_algo, SumsAlgo::Sha256);
        assert!(cloud_image("arch").is_none());
        let j = serde_json::to_value(cloud_images()).unwrap();
        assert_eq!(j["debian-13"]["sumsAlgo"], "sha512");
        assert_eq!(j["ubuntu-24.04"]["sumsUrl"], "https://cloud-images.ubuntu.com/noble/current/SHA256SUMS");
    }

    #[test]
    fn hostname_and_user_regexes() {
        assert!(is_cloud_hostname("web-prod"));
        assert!(!is_cloud_hostname("Web"));
        assert!(!is_cloud_hostname("-x"));
        assert!(!is_cloud_hostname("x-"));
        assert!(!is_cloud_hostname(&"a".repeat(64)));
        assert!(is_cloud_hostname(&"a".repeat(63)));
        assert!(!is_cloud_hostname("web\n"));
        assert!(is_cloud_user("soren"));
        assert!(!is_cloud_user("1abc"));
        assert!(!is_cloud_user(&"a".repeat(33)));
        assert!(CLOUD_RESERVED_USERS.contains(&"debian") && CLOUD_RESERVED_USERS.contains(&"root"));
    }

    #[test]
    fn yaml_scalar_ported() {
        assert_eq!(yaml_scalar("a\"b\\c").unwrap(), "\"a\\\"b\\\\c\"");
        assert!(yaml_scalar("a\nb").is_err());
        assert!(yaml_scalar("a\tb").is_err());
        assert_eq!(yaml_scalar("ø ö #: - [x]").unwrap(), "\"ø ö #: - [x]\"");
    }

    #[test]
    fn yaml_scalar_pyyaml_unsafe_chars_p17() {
        for bad in ["key x\u{80}y", "a\u{85}b", "a\u{2028}b", "\u{feff}a", "a\u{ffff}"] {
            assert_eq!(yaml_scalar(bad).unwrap_err().0, "control characters not allowed in YAML", "{bad:?}");
        }
        let o = opts("web", "soren", &[&format!("{KEY1}\u{9b}")], true);
        assert!(build_cloud_user_data(&o).is_err());
    }

    #[test]
    fn user_data_content() {
        let ud = build_cloud_user_data(&opts("web-prod", "soren", &[KEY1], true)).unwrap();
        assert!(ud.starts_with("#cloud-config\n"));
        for needle in [
            "hostname: \"web-prod\"",
            "- name: \"soren\"",
            "sudo: ALL=(ALL) NOPASSWD:ALL",
            KEY1,
            "ssh_pwauth: false",
            "passwd: \"!\"",
            "lock_passwd: true",
            "99-panel-serial.cfg",
            "console=ttyS0,115200",
            "[update-grub]",
            "serial-getty@ttyS0",
            "growpart",
        ] {
            assert!(ud.contains(needle), "missing {needle}");
        }
        let nosudo = build_cloud_user_data(&opts("srv", "u1", &[KEY1], false)).unwrap();
        assert!(!nosudo.contains("sudo:"));
    }

    #[test]
    fn user_data_with_password_hash() {
        let mut o = opts("web-prod", "soren", &[KEY1], true);
        o.password_hash = Some("$2b$10$abcdefghijklmnopqrstuuXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX".into());
        let ud = build_cloud_user_data(&o).unwrap();
        assert!(ud.contains("passwd: \"$2b$10$"));
        assert!(!ud.contains("passwd: \"!\""));
        assert!(ud.contains("lock_passwd: false"));
        // empty hash = no password (TS `!o.passwordHash`)
        o.password_hash = Some(String::new());
        assert!(build_cloud_user_data(&o).unwrap().contains("lock_passwd: true"));
    }

    #[test]
    fn user_data_rejections() {
        assert!(build_cloud_user_data(&opts("Web", "soren", &[KEY1], true)).is_err());
        assert!(build_cloud_user_data(&opts("web", "root", &[KEY1], true)).is_err());
        assert!(build_cloud_user_data(&opts("web", "soren", &[], true)).is_err());
        let eleven = vec![KEY1; 11];
        assert_eq!(
            build_cloud_user_data(&opts("web", "soren", &eleven, true)).unwrap_err().0,
            "1 to 10 SSH keys required (or console password)"
        );
        let mut o = opts("web", "soren", &[], true);
        o.password_hash = Some("$6$x".into());
        o.ssh_keys = vec![KEY1.to_string(); 11];
        assert!(build_cloud_user_data(&o).is_err());
    }

    #[test]
    fn user_data_system_accounts_reserved_p16() {
        for u in ["nobody", "daemon", "sshd", "www-data", "sudo", "adm", "systemd-network"] {
            assert_eq!(
                build_cloud_user_data(&opts("web", u, &[KEY1], true)).unwrap_err().0,
                "invalid or reserved username",
                "{u}"
            );
        }
    }

    #[test]
    fn user_data_password_only_omits_keys_p18() {
        let mut o = opts("web", "soren", &[], false);
        o.password_hash = Some("$6$salt$hash".into());
        let ud = build_cloud_user_data(&o).unwrap();
        assert!(!ud.contains("ssh_authorized_keys"));
        assert!(ud.contains("    passwd: \"$6$salt$hash\"\nssh_pwauth: false\n"));
    }

    #[test]
    fn user_data_escapes_key_comment_quotes() {
        let k = format!("{} \"evil\" \\ x", &KEY1[..KEY1.len() - 15]);
        let ud = build_cloud_user_data(&opts("web", "soren", &[&k], false)).unwrap();
        assert!(ud.contains("\\\"evil\\\" \\\\ x\"\n"));
    }

    #[test]
    fn meta_and_network() {
        assert_eq!(
            build_cloud_meta_data("123e4567-e89b-12d3-a456-426614174000", "web-prod").unwrap(),
            "instance-id: \"123e4567-e89b-12d3-a456-426614174000\"\nlocal-hostname: \"web-prod\"\n"
        );
        assert!(build_cloud_meta_data("u", "Bad_Host").is_err());
        let n = build_cloud_network_config();
        assert!(n.contains("version: 2") && n.contains("dhcp4: true") && n.contains("name: \"en*\"") && n.contains("optional: true"));
    }

    #[test]
    fn opts_deserialize_from_camel_case() {
        let o: CloudUserDataOpts =
            serde_json::from_str(r#"{"hostname":"h","username":"u","sshKeys":["k"],"sudo":true}"#).unwrap();
        assert_eq!(o.ssh_keys, ["k"]);
        assert_eq!(o.password_hash, None);
    }
}
