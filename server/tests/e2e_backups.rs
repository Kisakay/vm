//! E2E backups / restore / delete against a fake virsh that keeps real files
//! (`tests/fakebin-backup`): libvirt pools are directories, the domain's
//! disk list is its ACTIVE layer. Covers what the audit of 2026-12-25 found
//! broken: backups taken through libvirt (never qemu-img over SSH as a
//! non-root user), the active snapshot overlay copied (not the frozen base),
//! no partial backup left behind, restore that drops the snapshot chain and
//! keeps the backup intact on failure, delete that removes overlays.

mod common;
use common::*;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

const U: &str = "2d773bf4-8808-4504-8bb1-b448a941081f";

fn read(p: impl AsRef<Path>) -> String {
    std::fs::read_to_string(p).unwrap_or_default()
}

async fn wait_job(srv: &Server, id: &str) -> Value {
    for _ in 0..100 {
        let j = srv.k("GET", &format!("/api/jobs/{id}"), None).await;
        if j["job"]["done"] == true {
            return j["job"].clone();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Value::Null
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_backups() {
    let t = tempdir("e2e-backups-");
    let dir = t.path();
    let st = dir.join("hvstate");
    let pools = st.join("pools");
    for p in ["images", "isos"] {
        std::fs::create_dir_all(pools.join(p)).unwrap();
        std::fs::write(pools.join(format!(".{p}.running")), "").unwrap();
    }
    for d in ["doms", "disks", "snaps", "running"] {
        std::fs::create_dir_all(st.join(d)).unwrap();
    }
    let img = pools.join("images");
    let iso = pools.join("isos");
    // Cloud VM with one external snapshot: the guest writes to the overlays.
    std::fs::write(img.join("base-debian13.qcow2"), "SHARED-BASE").unwrap();
    std::fs::write(img.join(format!("{U}.qcow2")), "FROZEN-AT-SNAPSHOT").unwrap();
    std::fs::write(img.join(format!("{U}.s1")), "LATEST-WRITES").unwrap();
    std::fs::write(iso.join(format!("{U}-seed.iso")), "SEED").unwrap();
    std::fs::write(iso.join(format!("{U}-seed.s1")), "SEED-OVERLAY").unwrap();
    std::fs::write(st.join("doms").join(U), "").unwrap();
    std::fs::write(st.join("running").join(U), "").unwrap();
    std::fs::write(st.join("snaps").join(U), "s1\n").unwrap();
    let disks = format!("disk {}\ncdrom {}\n", img.join(format!("{U}.s1")).display(), iso.join(format!("{U}-seed.s1")).display());
    std::fs::write(st.join("disks").join(U), &disks).unwrap();

    let key = "a".repeat(40);
    let srv = Server::start(dir, ServerOpts::new(&key).fakebin("fakebin-backup").env("FAKE_STATE", &st)).await;
    let mut c = Checks::new();
    let bpool = pools.join("kisavm-backups");

    // 1. Running VM: refused (disk being written).
    let r = srv.k("POST", &format!("/api/vms/{U}/backups"), None).await;
    let j = wait_job(&srv, r["job"].as_str().unwrap_or_default()).await;
    c.ok(j["ok"] == false && j["error"].as_str().unwrap_or("").contains("power off"), format!("running VM: backup refused {j}"));
    std::fs::remove_file(st.join("running").join(U)).unwrap();

    // 2. Backup through libvirt: pool created by libvirt, ACTIVE layer copied.
    let r = srv.k("POST", &format!("/api/vms/{U}/backups"), None).await;
    let j = wait_job(&srv, r["job"].as_str().unwrap_or_default()).await;
    let file = j["result"]["file"].as_str().unwrap_or_default().to_string();
    c.ok(j["ok"] == true && file.starts_with(U) && file.ends_with(".qcow2"), format!("backup done {j}"));
    let calls = read(st.join("calls.log"));
    c.ok(calls.contains("pool-define-as kisavm-backups dir --target") && calls.contains("pool-build kisavm-backups"), "backup pool defined and built by libvirt (no mkdir over SSH)");
    c.ok(calls.lines().any(|l| l.starts_with("vol-create-from kisavm-backups") && l.contains(&format!("{U}.s1 --inputpool images"))), format!("copy of the active layer {U}.s1 through vol-create-from"));
    c.ok(!calls.contains("qemu-img") && !calls.contains(" ls ") , "no qemu-img / ls run by the panel");
    c.ok(read(bpool.join(&file)) == "LATEST-WRITES", "backup holds the writes made after the snapshot (not the frozen base)");

    // 3. Listing (sizes from vol-info).
    let l = srv.k("GET", &format!("/api/vms/{U}/backups"), None).await;
    c.ok(l["backups"] == json!([{ "name": file, "size": 13 }]), format!("backup listed with its size {l}"));

    // 4. Same-second name collision: refused, the existing backup is NOT cleaned up.
    let r = srv.k("POST", &format!("/api/vms/{U}/backups"), None).await;
    let j = wait_job(&srv, r["job"].as_str().unwrap_or_default()).await;
    let collided = j["error"].as_str().unwrap_or("").contains("already exists");
    c.ok(j["ok"] == true || collided, format!("second backup: done or refused on name collision {j}"));
    c.ok(read(bpool.join(&file)) == "LATEST-WRITES", "an existing backup is never deleted by another backup job");
    if j["ok"] == true {
        let f2 = j["result"]["file"].as_str().unwrap_or_default().to_string();
        let _ = srv.k("DELETE", &format!("/api/vms/{U}/backups/{f2}"), None).await;
    }
    tokio::time::sleep(Duration::from_millis(1100)).await;

    // 4b. A failed copy leaves no partial backup.
    std::fs::write(st.join("fail-copy"), "").unwrap();
    let r = srv.k("POST", &format!("/api/vms/{U}/backups"), None).await;
    let j = wait_job(&srv, r["job"].as_str().unwrap_or_default()).await;
    c.ok(j["ok"] == false && j["error"].as_str().unwrap_or("").contains("No space left"), format!("copy failure reported {j}"));
    let names: Vec<String> = std::fs::read_dir(&bpool).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    c.ok(names == vec![file.clone()], format!("no partial backup left behind {names:?}"));

    // 5. Restore that fails mid-way: the backup stays intact, a second restore finishes.
    std::fs::write(img.join(format!("{U}.s1")), "NEWER-WRITES").unwrap();
    let r = srv.k("POST", &format!("/api/vms/{U}/backups/{file}/restore"), None).await;
    let j = wait_job(&srv, r["job"].as_str().unwrap_or_default()).await;
    c.ok(j["ok"] == false && j["error"].as_str().unwrap_or("").contains("intact"), format!("failed restore says the backup is intact {j}"));
    c.ok(read(bpool.join(&file)) == "LATEST-WRITES", "backup untouched by the failed restore");
    std::fs::remove_file(st.join("fail-copy")).unwrap();
    let r = srv.k("POST", &format!("/api/vms/{U}/backups/{file}/restore"), None).await;
    let j = wait_job(&srv, r["job"].as_str().unwrap_or_default()).await;
    c.ok(j["ok"] == true, format!("restore again: done {j}"));
    c.ok(read(img.join(format!("{U}.qcow2"))) == "LATEST-WRITES", "disk recreated from the backup");
    let d = read(st.join("disks").join(U));
    c.ok(d.contains(&format!("images/{U}.qcow2")) && d.contains(&format!("isos/{U}-seed.iso")), format!("domain points back at its base files {d}"));
    c.ok(!img.join(format!("{U}.s1")).exists() && !iso.join(format!("{U}-seed.s1")).exists(), "snapshot overlays removed");
    c.ok(read(st.join("snaps").join(U)).trim().is_empty(), "snapshot metadata removed");
    c.ok(img.join("base-debian13.qcow2").exists() && iso.join(format!("{U}-seed.iso")).exists(), "shared base image and seed kept");

    // 6. Delete with storage, the VM having a snapshot again: undefine first, every file of the VM removed.
    std::fs::write(img.join(format!("{U}.s2")), "X").unwrap();
    std::fs::write(st.join("snaps").join(U), "s2\n").unwrap();
    std::fs::write(st.join("disks").join(U), format!("disk {}\ncdrom {}\n", img.join(format!("{U}.s2")).display(), iso.join(format!("{U}-seed.iso")).display())).unwrap();
    let before = read(st.join("calls.log")).lines().count();
    let r = srv.k("DELETE", &format!("/api/vms/{U}?deleteStorage=true"), None).await;
    c.ok(r["ok"] == true && r["warnings"] == json!([]), format!("VM deleted, no warning although it has no pool row (no guessed \"default\" pool) {r}"));
    let cl: Vec<String> = read(st.join("calls.log")).lines().skip(before).map(str::to_string).collect();
    let un = cl.iter().position(|l| l.starts_with("undefine"));
    let vd = cl.iter().position(|l| l.starts_with("vol-delete"));
    c.ok(matches!((un, vd), (Some(u), Some(v)) if u < v), format!("undefine before any disk deletion {cl:?}"));
    c.ok(cl.iter().any(|l| l.starts_with("undefine") && l.contains("--snapshots-metadata")), "undefine with --snapshots-metadata");
    c.ok(!img.join(format!("{U}.qcow2")).exists() && !img.join(format!("{U}.s2")).exists(), "base disk AND overlay deleted (no leak)");
    c.ok(img.join("base-debian13.qcow2").exists(), "shared base image kept");
    c.ok(bpool.join(&file).exists(), "backups survive the VM deletion");

    c.finish("e2e_backups");
}
