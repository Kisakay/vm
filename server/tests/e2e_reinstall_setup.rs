//! E2E reinstall → setup by the owner (`user` account): the VM is
//! reinstalled, the owner lists what they can install
//! (`GET /api/vms/pending/:id/images`: ISO library + cloud images
//! present, without the admin catalog), finishes the setup with cloud-init then,
//! after a second reinstall, from an ISO; a third one is
//! cancelled. Cloud base dropped in the pool folder (where
//! `POST /api/cloud-images/fetch` puts it), not in `ISO_DIR`.
//! Fake binaries: `tests/fakebin-reinstall`.

mod common;
use common::*;
use serde_json::{Value, json};
use std::path::Path;

const KEY1: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";

fn read(p: impl AsRef<Path>) -> String {
    std::fs::read_to_string(p.as_ref()).unwrap_or_default()
}

fn find<'a>(v: &'a Value, key: &str, field: &str, val: &str) -> Option<&'a Value> {
    v[key].as_array().and_then(|a| a.iter().find(|i| i[field] == val))
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_reinstall_setup() {
    let t = tempdir("e2e-reinstall-");
    let dir = t.path();
    let st = dir.join("hvstate");
    let (img, iso) = (dir.join("img"), dir.join("iso"));
    for d in [st.join("doms"), st.join("ifaces"), st.join("running"), st.join("disks"), st.join("pool"), img.clone(), iso.clone()] {
        std::fs::create_dir_all(d).unwrap();
    }
    std::fs::write(st.join("nethosts"), "").unwrap();
    // web1: stopped VM, one disk, one card on default, owned by owner@ex.com.
    std::fs::write(img.join("web1.qcow2"), "").unwrap();
    std::fs::write(st.join("doms/web1"), "").unwrap();
    std::fs::write(st.join("ifaces/web1"), "network default 52:54:00:44:55:66\n").unwrap();
    std::fs::write(st.join("disks/web1"), format!("{}\n", img.join("web1.qcow2").display())).unwrap();
    // ISO library + Debian base in the pool only.
    let deb_iso = iso.join("debian-13.1.0-amd64-netinst.iso");
    std::fs::write(&deb_iso, "ISO").unwrap();
    std::fs::write(st.join("pool/base-debian13.qcow2"), "FAKE-QCOW2-BASE").unwrap();
    let db = dir.join("users.db");
    {
        let seed = Seed::create(&db);
        let owner = seed.user("owner@ex.com", PASSWORD);
        seed.user("other2@ex.com", PASSWORD);
        seed.assign_vm("web1", &owner);
    }

    let mut c = Checks::new();
    let key = "r".repeat(40);
    let srv = Server::start(dir, ServerOpts::new(&key).fakebin("fakebin-reinstall").users_db(&db).env("FAKE_STATE", &st).env("IMAGE_DIR", &img).env("ISO_DIR", &iso)).await;
    let login = |email: &'static str| {
        let srv = &srv;
        async move { srv.j("POST", "/api/auth/user-login", Some(json!({ "email": email, "password": PASSWORD })), "").await["session"].as_str().unwrap_or_default().to_string() }
    };
    let us = login("owner@ex.com").await;
    let other = login("other2@ex.com").await;
    c.ok(!us.is_empty() && !other.is_empty(), "sessions of both accounts");

    // 1. Reinstall by the owner: response expected by the panel.
    let r = srv.j("POST", "/api/vms/web1/reinstall", None, &us).await;
    let pid = r["pending"].as_str().unwrap_or_default().to_string();
    c.ok(r["ok"] == true && !pid.is_empty() && r["setupUrl"].as_str().is_some_and(|u| u.ends_with(&format!("#/setup/{pid}"))), format!("reinstall: pending + setupUrl {r}"));
    c.ok(!st.join("doms/web1").exists(), "old domain deleted");

    // 2. What the owner can install (the admin catalog stays closed).
    c.ok(srv.http.status("/api/isos", Some(&us)).await == 403, "GET /api/isos refused to the user account");
    c.ok(srv.http.status("/api/cloud-images", Some(&us)).await == 403, "GET /api/cloud-images refused to the user account");
    let images = format!("/api/vms/pending/{pid}/images");
    let im = srv.j("GET", &images, None, &us).await;
    c.ok(im["ok"] == true && find(&im, "isos", "path", &deb_iso.to_string_lossy()).is_some(), format!("images: library ISO listed {im}"));
    c.ok(find(&im, "cloudImages", "id", "debian-13").is_some_and(|i| i["present"] == true && i["label"] == "Debian 13"), "images: Debian base present (pool folder)");
    c.ok(find(&im, "cloudImages", "id", "ubuntu-24.04").is_some_and(|i| i["present"] == false), "images: Ubuntu absent");
    let raw = im.to_string();
    c.ok(!raw.contains("https://") && !raw.contains("\"pool\"") && !raw.contains("downloads"), "images: no URL, no pool, no downloads");
    c.ok(srv.j("GET", &images, None, &other).await["ok"] != true, "images: other account refused");
    c.ok(srv.k("GET", &images, None).await["ok"] == true, "images: admin (API key)");

    // 3. cloud-init setup: missing base refused (pending kept), then Debian.
    let setup = format!("/api/vms/pending/{pid}/setup");
    let cloud = |distro: &str| json!({ "method": "cloud", "cloud": { "distro": distro, "hostname": "web1", "username": "soren", "sshKeys": [KEY1], "password": "SomePassword123", "sudo": true }, "network": "pub-x" });
    let r = srv.j("POST", &setup, Some(cloud("ubuntu-24.04")), &us).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or_default().contains("missing"), format!("cloud: base absent → refused {r}"));
    c.ok(srv.j("GET", "/api/vms/pending", None, &us).await["pending"].as_array().is_some_and(|a| a.len() == 1), "pending kept after refusal");
    let r = srv.j("POST", &setup, Some(cloud("debian-13")), &us).await;
    let id1 = r["id"].as_str().unwrap_or_default().to_string();
    c.ok(r["ok"] == true && r["method"] == "cloud" && !id1.is_empty(), format!("cloud: setup finished {r}"));
    let ud = read(st.join("user-data"));
    c.ok(ud.contains("name: \"soren\"") && ud.contains(KEY1) && ud.contains("hostname: \"web1\"") && ud.contains("NOPASSWD"), "cloud: user-data (account, key, host, sudo)");
    let args = read(st.join(format!("virt-install-{id1}.args")));
    c.ok(args.contains("-seed.iso") && args.contains("network=default,mac=52:54:00:44:55:66"), format!("cloud: seed + original card (MAC kept) {args}"));
    let inv = srv.j("GET", "/api/vms", None, &us).await;
    c.ok(find(&inv, "vms", "name", "web1").is_some_and(|v| v["uuid"] == id1.as_str()), "the VM reappears for the owner (web1 → new id)");
    c.ok(srv.j("GET", "/api/vms/pending", None, &us).await["pending"].as_array().is_some_and(|a| a.is_empty()), "pending consumed");

    // 4. Second reinstall (domain named by uuid, displayed web1) → ISO.
    let r = srv.j("POST", "/api/vms/web1/reinstall", None, &us).await;
    let pid2 = r["pending"].as_str().unwrap_or_default().to_string();
    c.ok(r["ok"] == true && !pid2.is_empty() && !st.join(format!("doms/{id1}")).exists(), format!("second reinstall {r}"));
    let setup2 = format!("/api/vms/pending/{pid2}/setup");
    let r = srv.j("POST", &setup2, Some(json!({ "method": "iso", "iso": "/etc/passwd" })), &us).await;
    c.ok(r["ok"] != true, "ISO outside the library refused to the user account");
    let r = srv.j("POST", &setup2, Some(json!({ "method": "iso", "iso": deb_iso.to_string_lossy() })), &us).await;
    let id2 = r["id"].as_str().unwrap_or_default().to_string();
    c.ok(r["ok"] == true && r["method"] == "iso" && !id2.is_empty(), format!("ISO: setup finished {r}"));
    let args = read(st.join(format!("virt-install-{id2}.args")));
    c.ok(args.contains(&format!("--cdrom\n{}", deb_iso.display())), "ISO: virt-install --cdrom from the library");

    // 5. Third reinstall cancelled by the owner.
    let r = srv.j("POST", "/api/vms/web1/reinstall", None, &us).await;
    let pid3 = r["pending"].as_str().unwrap_or_default().to_string();
    c.ok(srv.j("DELETE", &format!("/api/vms/pending/{pid3}"), None, &other).await["ok"] != true, "cancellation by another account refused");
    let r = srv.j("DELETE", &format!("/api/vms/pending/{pid3}"), None, &us).await;
    c.ok(r["ok"] == true, format!("cancellation by the owner {r}"));
    c.ok(srv.j("GET", &format!("/api/vms/pending/{pid3}/images"), None, &us).await["ok"] != true, "images of a cancelled pending → 404");

    c.finish("e2e_reinstall_setup");
}
