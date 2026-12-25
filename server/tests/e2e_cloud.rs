//! E2E cloud-init (port de `tests/e2e-cloud.ts`) : validation, seed mkisofs,
//! overlay backing, `--import`, migration guard, rollback, pending setup,
//! expiration, then remote mode. Fake binaries: `tests/fakebin-cloud`.

mod common;
use common::*;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

const KEY1: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";

fn cloud(over: Value) -> Value {
    let mut c = json!({ "distro": "debian-13", "hostname": "web-prod", "username": "soren", "sshKeys": [KEY1], "sudo": true });
    if let (Some(m), Value::Object(o)) = (c.as_object_mut(), over) {
        m.extend(o);
    }
    c
}

fn ls(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir).map(|it| it.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
    v.sort();
    v
}

fn read(p: impl AsRef<Path>) -> String {
    std::fs::read_to_string(p.as_ref()).unwrap_or_else(|e| panic!("read {}: {e}", p.as_ref().display()))
}

fn lines(p: impl AsRef<Path>) -> Vec<String> {
    read(p).split('\n').map(str::to_string).collect()
}

fn chmod(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
}

fn image(v: &Value, id: &str) -> Value {
    v["images"].as_array().and_then(|a| a.iter().find(|i| i["id"] == id).cloned()).unwrap_or(Value::Null)
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_cloud() {
    let t = tempdir("e2e-cloud-");
    let dir = t.path();
    let (img, iso, state) = (dir.join("img"), dir.join("iso"), dir.join("hvstate"));
    for d in [&img, &iso, &state] {
        std::fs::create_dir_all(d).unwrap();
    }
    // Simulated Debian base (the real fetch is covered manually: 600 MB).
    std::fs::write(iso.join("base-debian13.qcow2"), "FAKE-QCOW2-BASE").unwrap();
    // Accounts for the pending setup (separate connection, as in prod).
    let db = dir.join("users.db");
    let u1 = {
        let seed = Seed::create(&db);
        let u1 = seed.user("owner@ex.com", PASSWORD);
        seed.user("other2@ex.com", PASSWORD);
        u1
    };
    let mut c = Checks::new();
    let key = "d".repeat(40);
    let mut srv = Server::start(
        dir,
        ServerOpts::new(&key).fakebin("fakebin-cloud").users_db(&db).env("FAKE_STATE", &state).env("IMAGE_DIR", &img).env("ISO_DIR", &iso),
    )
    .await;
    c.ok(true, "server started (local + fakebin-cloud)");
    let vols = || ls(&state.join("vols"));

    // 1. Validations: nothing is written.
    let invalid: [(&str, Value); 8] = [
        ("invalid method", json!({ "name": "x1", "method": "cdrom", "iso": "a.iso" })),
        ("unknown distro", json!({ "name": "x1", "method": "cloud", "cloud": cloud(json!({ "distro": "archlinux" })) })),
        ("uppercase hostname", json!({ "name": "x1", "method": "cloud", "cloud": cloud(json!({ "hostname": "Web" })) })),
        ("username root", json!({ "name": "x1", "method": "cloud", "cloud": cloud(json!({ "username": "root" })) })),
        ("username image (debian)", json!({ "name": "x1", "method": "cloud", "cloud": cloud(json!({ "username": "debian" })) })),
        ("zero keys", json!({ "name": "x1", "method": "cloud", "cloud": cloud(json!({ "sshKeys": [] })) })),
        ("zero keys + password too long", json!({ "name": "x1", "method": "cloud", "cloud": cloud(json!({ "sshKeys": [], "password": "a".repeat(73) })) })),
        ("injection key", json!({ "name": "x1", "method": "cloud", "cloud": cloud(json!({ "sshKeys": [KEY1, "$(reboot)"] })) })),
    ];
    for (label, body) in invalid {
        let r = srv.k("POST", "/api/vms", Some(body)).await;
        c.ok(r["ok"] != true, format!("400 {label}"));
    }
    c.ok(vols().is_empty(), "no volume after rejections");

    // 2. Base absent (ubuntu) → actionable 400.
    let nobase = srv
        .k("POST", "/api/vms", Some(json!({ "name": "ub", "method": "cloud", "cloud": cloud(json!({ "distro": "ubuntu-24.04", "hostname": "ub", "username": "soren" })) })))
        .await;
    c.ok(nobase["ok"] != true && nobase["error"].as_str().unwrap_or_default().contains("cloud-images/fetch"), "missing base → 400 with instructions");

    // 2b. Catalog + fetch: validation without downloading.
    std::fs::create_dir_all(state.join("vols")).unwrap();
    std::fs::write(state.join("vols/base-debian13.qcow2"), "").unwrap();
    let ci = srv.k("GET", "/api/cloud-images", None).await;
    c.ok(ci["ok"] == true && image(&ci, "debian-13")["present"] == true, "GET cloud-images (base present)");
    c.ok(image(&ci, "ubuntu-24.04")["present"] != true, "GET cloud-images (ubuntu absent)");
    let cif = srv.k("POST", "/api/cloud-images/fetch", Some(json!({ "distro": "whatever" }))).await;
    c.ok(cif["ok"] != true, "fetch unknown distro → 400");

    // 2c. File on disk but invisible to libvirt (no rescan): the wizard
    // stayed stuck on "base image missing" even after a successful download.
    std::fs::create_dir_all(state.join("pool")).unwrap();
    let _ = std::fs::remove_file(state.join("vols/base-ubuntu24.04.qcow2"));
    std::fs::write(state.join("pool/base-ubuntu24.04.qcow2"), "FAKE-QCOW2-BASE").unwrap();
    let ci2 = srv.k("GET", "/api/cloud-images", None).await;
    c.ok(image(&ci2, "ubuntu-24.04")["present"] != true, "without rescan: base on disk stays absent (bug repro)");
    let cfetch = srv.k("POST", "/api/cloud-images/fetch", Some(json!({ "distro": "ubuntu-24.04" }))).await;
    c.ok(cfetch["ok"] == true && cfetch["cached"] == true, "fetch on base already on disk → cached + rescan");
    let ci3 = srv.k("GET", "/api/cloud-images", None).await;
    c.ok(image(&ci3, "ubuntu-24.04")["present"] == true, "after rescan: base visible");

    // 2d. Non-writable pool → actionable 500 BEFORE any download
    // (e.g. Permission denied on the hv: no more 300 MB loop → failure).
    let dl_before = srv.k("GET", "/api/cloud-images", None).await;
    chmod(&state.join("pool"), 0o555);
    // root (or CAP_DAC_OVERRIDE) ignores the mode bits: a read-only directory
    // cannot be simulated, so these two checks are skipped instead of failing
    // (the round-the-clock runner on the panel host runs as root).
    if dir_is_writable(&state.join("pool")) {
        chmod(&state.join("pool"), 0o755);
        println!("skip - non-writable pool: permissions not applied (running as root)");
    } else {
        let noperm = srv.k("POST", "/api/cloud-images/fetch", Some(json!({ "distro": "debian-13" }))).await;
        chmod(&state.join("pool"), 0o755);
        c.ok(noperm["ok"] != true && noperm["error"].as_str().unwrap_or_default().contains("writable"), "pool not writable → actionable 500");
        let dl_after = srv.k("GET", "/api/cloud-images", None).await;
        let n_dl = |v: &Value| v["downloads"].as_array().map_or(0, Vec::len);
        c.ok(n_dl(&dl_after) == n_dl(&dl_before), "no job started when the pool is not writable");
    }

    // 2b. Disk smaller than the base image (3 GiB): refused before any volume exists.
    let small = srv.k("POST", "/api/vms", Some(json!({ "name": "tiny", "method": "cloud", "diskSize": "2G", "memory": "1G", "cpu": 1, "cloud": cloud(json!({ "hostname": "tiny" })) }))).await;
    c.ok(small["ok"] != true && small["error"].as_str().is_some_and(|e| e.contains("at least 3 GiB")), format!("disk smaller than the base image → 400 ({small})"));
    c.ok(!std::fs::read_to_string(state.join("calls.log")).unwrap_or_default().contains("tiny"), "no volume created for the refused VM");
    // 3. Cloud creation OK.
    let created = srv.k("POST", "/api/vms", Some(json!({ "name": "web-prod", "method": "cloud", "diskSize": "20G", "memory": "2G", "cpu": 1, "cloud": cloud(json!({})) }))).await;
    let vm_id = created["id"].as_str().unwrap_or_default().to_string();
    c.ok(
        created["ok"] == true && created["method"] == "cloud" && vm_id.len() == 36 && vm_id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-')),
        "cloud creation → uuid",
    );

    // 4. mkisofs seed: cidata + grafts + safe user-data content.
    let mk = lines(state.join("mkisofs.args"));
    let vi = mk.iter().position(|a| a == "-volid");
    c.ok(vi.is_some_and(|i| mk.get(i + 1).is_some_and(|v| v == "cidata")), "seed volid cidata");
    let ud = read(state.join("user-data"));
    c.ok(ud.contains("hostname: \"web-prod\"") && ud.contains("- name: \"soren\""), "user-data hostname + user");
    c.ok(ud.contains(KEY1) && ud.contains("ssh_pwauth: false"), "user-data key intact + SSH-only");
    c.ok(ud.contains("passwd: \"!\""), "user-data password locked");
    c.ok(ud.contains("99-panel-serial.cfg") && ud.contains("[update-grub]"), "user-data grub serial + update-grub");
    c.ok(!ud.contains("password"), "user-data without password");
    c.ok(ud.contains("serial-getty@ttyS0"), "user-data serial getty (SSH proxy)");
    let md = read(state.join("meta-data"));
    c.ok(md.contains(&format!("instance-id: \"{vm_id}\"")) && md.contains("local-hostname: \"web-prod\""), "meta-data uuid + hostname");
    let li0 = srv.k("GET", "/api/vms", None).await;
    c.ok(li0["vms"].as_array().is_some_and(|a| a.iter().any(|v| v["uuid"] == vm_id.as_str() && v["sshUser"] == "soren")), "SSH command user = cloud-init user");
    c.ok(vi_has_tpm_none(&state, &vm_id), "cloud guest created without TPM (--tpm none)");

    // 3b. Console password (zero keys): bcrypt hash in seed, never in clear,
    // SSH still keys-only.
    let pwc = srv
        .k("POST", "/api/vms", Some(json!({ "name": "web-pw", "method": "cloud", "diskSize": "20G", "memory": "2G", "cpu": 1, "cloud": cloud(json!({ "hostname": "web-pw", "sshKeys": [], "password": "zk9" })) })))
        .await;
    c.ok(pwc["ok"] == true, "cloud creation with simple password, no key");
    let ud_pw = read(state.join("user-data"));
    c.ok(ud_pw.contains("$2b$") && !ud_pw.contains("zk9"), "seed: bcrypt hash, never in clear");
    c.ok(ud_pw.contains("ssh_pwauth: false"), "SSH stays keys-only with password");

    // 5. virt-install: --import, cdrom seed, serial, no --cdrom ISO.
    let vi_args = lines(state.join(format!("virt-install-{vm_id}.args")));
    let has = |a: &str| vi_args.iter().any(|x| x == a);
    c.ok(has("--import") && !has("--cdrom"), "--import without --cdrom ISO");
    c.ok(vi_args.iter().any(|a| a.starts_with("path=") && a.contains("-seed.iso") && a.contains("device=cdrom")), "seed attached as cdrom");
    c.ok(has("--serial") && has("--console"), "serial kept");
    c.ok(vi_args.iter().any(|a| a.starts_with("path=") && a.ends_with(".qcow2,format=qcow2,bus=virtio,discard=unmap")), "overlay disk on virtio with discard (never IDE)");
    c.ok(vi_args.windows(2).any(|w| w[0] == "--machine" && w[1] == "q35") && vi_args.windows(2).any(|w| w[0] == "--os-variant" && w[1] == "linux2024"), "cloud import: q35 + generic modern Linux");

    // 6. Overlay: backing to the base (qemu-img -b locally, --backing-vol remotely).
    let qemu_log = lines(state.join("qemu-img.log"));
    c.ok(qemu_log.iter().any(|a| a == "-b") && qemu_log.iter().any(|a| a.contains("base-debian13.qcow2")), "overlay backing to the base");
    c.ok(iso.join(format!("{vm_id}-seed.iso")).exists(), "seed persisted (repeatable boot)");

    // 7. Migration cleanly refused (backing store).
    // (Locally the volume is not a libvirt vol: we simulate the backing,
    //  as vol-dumpxml would report it on a remote hv.)
    std::fs::write(state.join(format!("vols/{vm_id}.qcow2.meta")), "backing=base-debian13.qcow2\n").unwrap();
    let mg = srv.k("POST", &format!("/api/vms/{vm_id}/migrate"), Some(json!({ "dest": "qemu+ssh://x/y" }))).await;
    c.ok(mg["ok"] != true && mg["error"].as_str().unwrap_or_default().contains("overlay"), "migrate overlay → explicit 400");

    // 8. virt-install failure → full rollback.
    std::fs::write(state.join("virt-install-fail"), "").unwrap();
    let vols_before = vols();
    let iso_before = ls(&iso);
    let ko = srv.k("POST", "/api/vms", Some(json!({ "name": "web-ko", "method": "cloud", "cloud": cloud(json!({ "hostname": "web-ko" })) }))).await;
    c.ok(ko["ok"] != true, "virt-install KO → 500");
    c.ok(vols() == vols_before, "no leftover volume after rollback");
    c.ok(ls(&iso) == iso_before, "seed rolled back");
    std::fs::remove_file(state.join("virt-install-fail")).unwrap();
    let re = srv.k("POST", "/api/vms", Some(json!({ "name": "web-ko", "method": "cloud", "cloud": cloud(json!({ "hostname": "web-ko" })) }))).await;
    c.ok(re["ok"] == true, "display released after rollback");

    // 9. ISO non-regression.
    let isovm = srv.k("POST", "/api/vms", Some(json!({ "name": "iso-vm", "iso": "/srv/isos/debian.iso", "diskSize": "20G", "memory": "2G", "cpu": 1 }))).await;
    c.ok(isovm["ok"] == true && isovm["method"] != "cloud", "ISO creation unchanged");
    let vi_iso = lines(state.join(format!("virt-install-{}.args", isovm["id"].as_str().unwrap_or_default())));
    c.ok(!vi_iso.iter().any(|a| a == "--import") && vi_iso.iter().any(|a| a == "--cdrom"), "ISO: --cdrom without --import");

    // 10. DELETE cloud: overlay + seed cleaned up.
    let del = srv.k("DELETE", &format!("/api/vms/{vm_id}?deleteStorage=true"), None).await;
    c.ok(del["ok"] == true, "DELETE cloud ok");
    c.ok(!iso.join(format!("{vm_id}-seed.iso")).exists(), "seed deleted on DELETE");
    c.ok(!vols().contains(&format!("{vm_id}.qcow2")), "overlay deleted on DELETE");

    // 11. Delegated pending setup: reservation without domain, finalization by the owner.
    let nopend = srv.k("POST", "/api/vms", Some(json!({ "name": "web-pend", "pending": true, "diskSize": "20G", "memory": "2G", "cpu": 1 }))).await;
    c.ok(nopend["ok"] != true, "pending without owner refused");
    let badown = srv.k("POST", "/api/vms", Some(json!({ "name": "web-pend", "pending": true, "owner": "unknown@ex.com" }))).await;
    c.ok(badown["ok"] != true, "pending with unknown owner refused");
    let pend = srv
        .k(
            "POST",
            "/api/vms",
            Some(json!({ "name": "web-pend", "pending": true, "diskSize": "20G", "memory": "2G", "cpu": 1, "owner": "owner@ex.com", "description": "srv de test", "expiresAt": "2099-01-01" })),
        )
        .await;
    c.ok(pend["ok"] == true && pend["pending"] == true && pend["id"].as_str().is_some_and(|i| !i.is_empty()), "pending created");
    let pend_id = pend["id"].as_str().unwrap_or_default().to_string();
    let duppend = srv.k("POST", "/api/vms", Some(json!({ "name": "web-pend", "iso": "/srv/isos/x.iso" }))).await;
    c.ok(duppend["ok"] != true, "display reserved in pending → 409");
    let li = srv.k("GET", "/api/vms", None).await;
    c.ok(
        li["pending"].as_array().is_some_and(|a| a.iter().any(|p| p["display"] == "web-pend" && p["description"] == "srv de test")),
        "pending listed (admin)",
    );
    let lgu1 = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "owner@ex.com", "password": PASSWORD })), "").await;
    c.ok(lgu1["ok"] == true && lgu1["session"].as_str().is_some_and(|s| !s.is_empty()), "login owner");
    let s1 = lgu1["session"].as_str().unwrap_or_default().to_string();
    let lgu2 = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "other2@ex.com", "password": PASSWORD })), "").await;
    let s2 = lgu2["session"].as_str().unwrap_or_default().to_string();
    let plen = |v: &Value| v["pending"].as_array().map_or(0, Vec::len);
    let li1 = srv.j("GET", "/api/vms", None, &s1).await;
    c.ok(plen(&li1) == 1 && li1["pending"][0]["display"] == "web-pend", "pending visible to the owner");
    c.ok(li1["vms"].as_array().is_some_and(|a| a.is_empty()), "no VM for the owner");
    let li2 = srv.j("GET", "/api/vms", None, &s2).await;
    c.ok(plen(&li2) == 0, "pending invisible to others");
    let setup = format!("/api/vms/pending/{pend_id}/setup");
    let setup_other = srv.j("POST", &setup, Some(json!({ "method": "cloud", "cloud": cloud(json!({ "hostname": "x" })) })), &s2).await;
    c.ok(setup_other["ok"] != true, "setup by a third party refused");
    let setup_bad = srv.j("POST", &setup, Some(json!({ "method": "cloud", "cloud": cloud(json!({ "hostname": "Web!" })) })), &s1).await;
    c.ok(setup_bad["ok"] != true, "invalid setup refused (pending kept)");
    let li1b = srv.j("GET", "/api/vms", None, &s1).await;
    c.ok(plen(&li1b) == 1, "pending kept after failure");
    let setup_ok = srv.j("POST", &setup, Some(json!({ "name": "ignore-moi", "method": "iso", "iso": "/srv/isos/debian.iso" })), &s1).await;
    c.ok(setup_ok["ok"] == true && setup_ok["method"] == "iso", "ISO setup by the owner (name ignored)");
    let li1c = srv.j("GET", "/api/vms", None, &s1).await;
    c.ok(plen(&li1c) == 0, "pending consumed");
    c.ok(
        li1c["vms"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v["name"] == "web-pend" && v["description"] == "srv de test" && v["expiresAt"] == "2099-01-01")),
        "VM created with meta",
    );
    let isovm = |l: &Value| l["vms"].as_array().and_then(|a| a.iter().find(|v| v["name"] == "web-pend").cloned()).unwrap_or(Value::Null);
    c.ok(isovm(&li1c)["sshUser"] == "", "ISO install: SSH user unknown");
    let su = srv.j("PUT", "/api/vms/web-pend/ssh-user", Some(json!({ "sshUser": "Root!" })), &s1).await;
    c.ok(su["ok"] != true, "invalid SSH user refused");
    c.ok(srv.j("PUT", "/api/vms/web-pend/ssh-user", Some(json!({ "sshUser": "anais" })), &s2).await["ok"] != true, "SSH user: other account refused");
    let su = srv.j("PUT", "/api/vms/web-pend/ssh-user", Some(json!({ "sshUser": "anais" })), &s1).await;
    c.ok(su["ok"] == true && su["sshUser"] == "anais", format!("owner sets the SSH user {su}"));
    c.ok(isovm(&srv.j("GET", "/api/vms", None, &s1).await)["sshUser"] == "anais", "SSH user kept and listed");
    let setup_id = setup_ok["id"].as_str().unwrap_or_default().to_string();
    std::fs::create_dir_all(state.join("running")).unwrap();
    std::fs::write(state.join("running").join(&setup_id), "").unwrap();

    // 12. Expiration: stale pending cancelled, expired VM shut down (30 s loop).
    {
        let seed = Seed::open(&db);
        seed.conn
            .execute(
                "INSERT INTO vm_pending(id, display, description, expires_at, owner, cpu, mem, disk, pool, quota, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                rusqlite::params!["pend-exp", "web-exp", "", "2000-01-01", u1, 1, 2, 20, "default", Option::<i64>::None, now_ms()],
            )
            .expect("createPending");
    }
    let mut gone = false;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let chk = srv.k("GET", "/api/vms", None).await;
        gone = !chk["pending"].as_array().is_some_and(|a| a.iter().any(|p| p["display"] == "web-exp"));
        if gone {
            break;
        }
    }
    c.ok(gone, "stale pending auto-cancelled");
    {
        // setVmMeta(id, { expiresAt }) from 1.x: upsert of the expiry only.
        let seed = Seed::open(&db);
        seed.conn
            .execute(
                "INSERT INTO vm_meta(vm, expires_at) VALUES(?, ?) ON CONFLICT(vm) DO UPDATE SET expires_at = excluded.expires_at",
                rusqlite::params![setup_id, "2000-01-01"],
            )
            .expect("setVmMeta");
    }
    let mut off = false;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_secs(3)).await;
        off = !state.join("running").join(&setup_id).exists();
        if off {
            break;
        }
    }
    c.ok(off, "expired VM auto-shut down");
    srv.stop();

    // 13. Remote mode (prod): virsh overlay, uploaded seed, same migrate refusal.
    let riso = dir.join("remoteiso");
    std::fs::create_dir_all(&riso).unwrap();
    std::fs::write(dir.join("ssh-id_hv"), "").unwrap();
    std::fs::write(dir.join("kh"), "").unwrap();
    let srv2 = Server::start(
        dir,
        ServerOpts::new(&key)
            .fakebin("fakebin-cloud")
            .users_db(dir.join("users-r.db"))
            .env("FAKE_STATE", &state)
            .env("IMAGE_DIR", &img)
            .env("ISO_DIR", &iso)
            .env("LIBVIRT_URI", "qemu+ssh://u@fakehv/system")
            .env("REMOTE_SSH", "u@fakehv")
            .env("REMOTE_ISO_DIRS", &riso)
            .env("SSH_KEY_FILE", dir.join("ssh-id_hv"))
            .env("SSH_KNOWN_HOSTS_FILE", dir.join("kh")),
    )
    .await;
    c.ok(true, "remote server started");
    let rc = srv2
        .k("POST", "/api/vms", Some(json!({ "name": "web-remote", "method": "cloud", "diskSize": "20G", "memory": "2G", "cpu": 1, "cloud": cloud(json!({ "hostname": "web-remote" })) })))
        .await;
    c.ok(rc["ok"] == true && rc["method"] == "cloud", "remote cloud creation");
    let rid = rc["id"].as_str().unwrap_or_default().to_string();
    let rvol_args = std::fs::read_to_string(state.join(format!("args-vol-create-{rid}.qcow2"))).unwrap_or_default();
    c.ok(rvol_args.contains("--backing-vol base-debian13.qcow2") && rvol_args.contains("--backing-vol-format qcow2"), "remote overlay backing-vol");
    c.ok(riso.join(format!("{rid}-seed.iso")).exists(), "seed uploaded to hv");
    let rvi: Vec<String> = std::fs::read_to_string(state.join(format!("virt-install-{rid}.args"))).unwrap_or_default().split('\n').map(str::to_string).collect();
    c.ok(
        rvi.iter().any(|a| a == "--import") && rvi.iter().any(|a| a.contains(&format!("{rid}-seed.iso")) && a.contains("device=cdrom")),
        "remote virt-install : seed cdrom + import",
    );
    std::fs::write(state.join(format!("vols/{rid}.qcow2.meta")), "backing=base-debian13.qcow2\n").unwrap();
    let rmg = srv2.k("POST", &format!("/api/vms/{rid}/migrate"), Some(json!({ "dest": "qemu+ssh://x/y" }))).await;
    c.ok(rmg["ok"] != true && rmg["error"].as_str().unwrap_or_default().contains("overlay"), "migrate remote overlay → 400");
    let rdel = srv2.k("DELETE", &format!("/api/vms/{rid}?deleteStorage=true"), None).await;
    c.ok(rdel["ok"] == true, format!("DELETE remote ok {rdel}"));
    c.ok(!riso.join(format!("{rid}-seed.iso")).exists(), "remote seed deleted");
    drop(srv2);
    c.finish("e2e cloud");
}

/// Can this process actually create a file in `dir`? (false = mode bits are
/// enforced for us; true even on a 0555 dir when running as root.)
fn dir_is_writable(dir: &std::path::Path) -> bool {
    let probe = dir.join(".kisavm-write-probe");
    let ok = std::fs::write(&probe, b"x").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// `--tpm none` in the virt-install argv of `vm` (one argument per line).
fn vi_has_tpm_none(state: &std::path::Path, vm: &str) -> bool {
    let a = std::fs::read_to_string(state.join(format!("virt-install-{vm}.args"))).unwrap_or_default();
    let v: Vec<&str> = a.lines().collect();
    v.windows(2).any(|w| w == ["--tpm", "none"])
}
