//! E2E public IPs: relay (edge) → host key trust → IP →
//! assignment (DHCP reservation, network card, dedicated mode, state pushed to the
//! relay and validated by the real helper) → unreachable relay (fail closed) →
//! release → takeover of a VM already on the network (manual migration) →
//! VM deletion → reinstall (same networks + MAC, IP kept,
//! setup finished by the owner) → cancelled reinstall (IP
//! released). Fake binaries: `tests/fakebin-pubip`.

mod common;
use common::*;
use serde_json::{Value, json};
use std::path::Path;

fn read(p: impl AsRef<Path>) -> String {
    std::fs::read_to_string(p.as_ref()).unwrap_or_default()
}

fn state_json(st: &Path) -> Value {
    serde_json::from_str(&read(st.join("edge-state.json"))).unwrap_or(Value::Null)
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_public_ips() {
    let t = tempdir("e2e-pubip-");
    let dir = t.path();
    let st = dir.join("hvstate");
    for d in ["doms", "ifaces", "running"] {
        std::fs::create_dir_all(st.join(d)).unwrap();
    }
    // rent-vm: stopped VM, one card on default.
    std::fs::write(st.join("doms/rent-vm"), "").unwrap();
    std::fs::write(st.join("ifaces/rent-vm"), "network default 52:54:00:11:22:33 0x03\n").unwrap();
    // legacy-vm: configured by hand (already on pub-m, reservation 10.99.1.2), running.
    std::fs::write(st.join("doms/legacy-vm"), "").unwrap();
    std::fs::write(st.join("running/legacy-vm"), "").unwrap();
    std::fs::write(st.join("ifaces/legacy-vm"), "network pub-m 52:54:00:00:00:02\n").unwrap();
    std::fs::write(st.join("nethosts"), "52:54:00:00:00:02 10.99.1.2\n").unwrap();
    // re-vm: stopped VM with a disk, one card on default, owner owner@ex.com.
    let img = dir.join("img");
    std::fs::create_dir_all(&img).unwrap();
    std::fs::create_dir_all(st.join("disks")).unwrap();
    std::fs::write(img.join("re-vm.qcow2"), "").unwrap();
    std::fs::write(st.join("doms/re-vm"), "").unwrap();
    std::fs::write(st.join("ifaces/re-vm"), "network default 52:54:00:44:55:66\n").unwrap();
    std::fs::write(st.join("disks/re-vm"), format!("{}\n", img.join("re-vm.qcow2").display())).unwrap();
    let db = dir.join("users.db");
    {
        let seed = Seed::create(&db);
        let owner = seed.user("owner@ex.com", PASSWORD);
        seed.assign_vm("re-vm", &owner);
    }

    let mut c = Checks::new();
    let key = "p".repeat(40);
    let srv = Server::start(dir, ServerOpts::new(&key).fakebin("fakebin-pubip").users_db(&db).env("FAKE_STATE", &st).env("IMAGE_DIR", &img)).await;

    // 1. Relay: validation, then creation (key generated, node + network checked).
    let bad = srv.k("POST", "/api/edges", Some(json!({"name":"relay1","ssh":"kisavm@relay.test","node":"default","subnet":"10.99.1.0/24","network":"nope"}))).await;
    c.ok(bad["ok"] != true && bad["error"].as_str().unwrap_or("").contains("not found"), "libvirt network missing → 400");
    let bad = srv.k("POST", "/api/edges", Some(json!({"name":"relay1","ssh":"kisavm@relay.test","node":"default","subnet":"10.99.2.0/24","network":"pub-m"}))).await;
    c.ok(bad["ok"] != true && bad["error"].as_str().unwrap_or("").contains("10.99.1.1/24"), "subnet ≠ libvirt network → explicit 400");
    let bad = srv.k("POST", "/api/edges", Some(json!({"name":"relay1","ssh":"kisavm@relay.test;id","node":"default","subnet":"10.99.1.0/24","network":"pub-m"}))).await;
    c.ok(bad["ok"] != true, "hostile SSH target → 400");
    let e = srv.k("POST", "/api/edges", Some(json!({"name":"relay1","ssh":"kisavm@relay.test","node":"default","subnet":"10.99.1.0/24","network":"pub-m"}))).await;
    c.ok(e["ok"] == true, format!("relay created {e}"));
    let eid = e["edge"]["id"].as_str().unwrap_or_default().to_string();
    c.ok(e["edge"]["active"] == 0, "relay inactive until approved");
    c.ok(e["edge"]["publicKey"].as_str().unwrap_or("").starts_with("ssh-ed25519 "), "relay public key exposed");
    c.ok(dir.join(format!("ssh/edge-{eid}")).exists(), "private key in the ssh folder");

    // 2. Public IPs.
    let r = srv.k("POST", "/api/public-ips", Some(json!({"address":"192.168.1.10","edgeId":eid}))).await;
    c.ok(r["ok"] != true, "private IP refused");
    let r = srv.k("POST", "/api/public-ips", Some(json!({"address":"11.22.33.34","edgeId":eid,"label":"client A"}))).await;
    c.ok(r["ok"] == true && r["publicIp"]["vm"].is_null(), "IP added (free)");
    let r = srv.k("POST", "/api/public-ips", Some(json!({"address":"11.22.35.9","edgeId":eid}))).await;
    c.ok(r["ok"] == true, "second IP added");

    // 3. Assignment refused until the host key is approved.
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/assign", Some(json!({"vm":"rent-vm"}))).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("not trusted"), "assignment before trust → refused");
    c.ok(!read(st.join("nethosts")).contains("10.99.1.3"), "no DHCP reservation created");

    // 4. Test → fingerprint → trust → test (helper check).
    let tst = srv.k("POST", &format!("/api/edges/{eid}/test"), None).await;
    let fp = tst["test"]["fingerprint"].as_str().unwrap_or_default().to_string();
    c.ok(fp.starts_with("SHA256:") && tst["test"]["trusted"] == false && tst["test"]["check"].is_null(), format!("test: fingerprint, not approved {tst}"));
    let r = srv.k("POST", &format!("/api/edges/{eid}/trust"), Some(json!({"fingerprint":"SHA256:fake"}))).await;
    c.ok(r["ok"] != true, "wrong fingerprint refused");
    let r = srv.k("POST", &format!("/api/edges/{eid}/trust"), Some(json!({"fingerprint":fp}))).await;
    c.ok(r["ok"] == true && r["edge"]["active"] == 1, "fingerprint approved → relay active");
    c.ok(read(dir.join("ssh/known_hosts")).contains("relay.test ssh-ed25519"), "host key pinned");
    let tst = srv.k("POST", &format!("/api/edges/{eid}/test"), None).await;
    c.ok(tst["test"]["trusted"] == true && tst["test"]["check"]["ok"] == true, "test: helper check relayed");
    let ssh_log = read(st.join("ssh.log"));
    c.ok(ssh_log.contains("StrictHostKeyChecking=yes") && ssh_log.contains(&format!("edge-{eid}")) && ssh_log.contains("-- sudo -n /usr/local/sbin/kisavm-edge check"), "ssh: relay key, strict host, constant command");

    // 5. Assignment to rent-vm, dedicated mode.
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/assign", Some(json!({"vm":"a;b"}))).await;
    c.ok(r["ok"] != true, "hostile VM name → 400");
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/assign", Some(json!({"vm":"rent-vm","internal":"10.99.1.1"}))).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("not a host address"), "internal address = gateway → 400");
    // One-address DHCP range (dhcp-lease-max = 1, already used by legacy-vm): refused before any change.
    std::fs::write(st.join("net-range-small"), "").unwrap();
    let hosts0 = read(st.join("nethosts"));
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/assign", Some(json!({"vm":"rent-vm","dedicated":true}))).await;
    std::fs::remove_file(st.join("net-range-small")).unwrap();
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("can lease only 1") && r["error"].as_str().unwrap_or("").contains("virsh net-update pub-m add ip-dhcp-range"), format!("DHCP range too small → refused with the fix {r}"));
    c.ok(read(st.join("nethosts")) == hosts0 && read(st.join("ifaces/rent-vm")).contains("default"), "range too small: nothing changed on the node");
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/assign", Some(json!({"vm":"rent-vm","dedicated":true}))).await;
    c.ok(r["ok"] == true, format!("assignment {r}"));
    let a = &r["assignment"];
    c.ok(a["internal"] == "10.99.1.3", "internal address: first free outside the dynamic range (.3)");
    c.ok(a["nicAdded"] == true && a["antiSpoof"] == true && a["dedicated"] == true && a["live"] == false, "card added with clean-traffic, dedicated mode, VM stopped");
    let mac = a["mac"].as_str().unwrap_or_default().to_string();
    c.ok(read(st.join("nethosts")).contains(&format!("{mac} 10.99.1.3")), "DHCP reservation mac → 10.99.1.3");
    let ifs = read(st.join("ifaces/rent-vm"));
    c.ok(ifs.contains(&format!("network pub-m {mac}")) && !ifs.contains("default"), "pub-m card present, default card removed");
    c.ok(read(st.join("nic-rent-vm.xml")).contains("<filterref filter='clean-traffic'><parameter name='IP' value='10.99.1.3'/>"), "card XML: anti-spoofing on the internal IP");
    c.ok(read(st.join("nic-rent-vm.xml")).contains("slot='0x03'"), "edge card at the PCI slot of the removed default card (same guest interface name)");
    let cl: Vec<String> = read(st.join("calls.log")).lines().map(str::to_string).collect();
    let det = cl.iter().position(|l| l.starts_with("detach-interface rent-vm network --mac 52:54:00:11:22:33"));
    let att = cl.iter().rposition(|l| l.starts_with("attach-device rent-vm"));
    c.ok(matches!((det, att), (Some(d), Some(a)) if d < a), "default card detached before the edge card is attached at its slot");
    let calls = read(st.join("calls.log"));
    c.ok(calls.contains("--config") && !calls.lines().any(|l| l.starts_with("attach-device") && l.contains("--live")), "VM stopped: persistent change only");
    let s1 = state_json(&st);
    c.ok(s1["mappings"] == json!([{"public":"11.22.33.34","internal":"10.99.1.3"}]) && s1["subnet"] == "10.99.1.0/24", format!("state pushed to the relay (validated by the helper) {s1}"));
    c.ok(read(st.join("edge-table.nft")).contains("iifname \"ens3\" ip daddr 11.22.33.34 dnat to 10.99.1.3"), "nft table rendered by the real helper");

    // 6. VM view, inventory, safeguards.
    let v = srv.k("GET", "/api/vms/rent-vm/public-ip", None).await;
    c.ok(v["publicIp"]["address"] == "11.22.33.34" && v["publicIp"]["internal"] == "10.99.1.3", "GET /api/vms/:name/public-ip");
    let inv = srv.k("GET", "/api/vms", None).await;
    let row = inv["vms"].as_array().and_then(|a| a.iter().find(|v| v["name"] == "rent-vm").cloned()).unwrap_or(Value::Null);
    c.ok(row["publicIp"]["address"] == "11.22.33.34", "inventory: publicIp on the VM");
    let r = srv.k("POST", "/api/public-ips/11.22.35.9/assign", Some(json!({"vm":"rent-vm"}))).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("already has"), "only one public IP per VM");
    let r = srv.k("POST", "/api/vms/rent-vm/migrate", Some(json!({"dest":"qemu+ssh://root@h3/system"}))).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("public IP"), "migration refused while the IP is assigned");
    let r = srv.k("DELETE", "/api/public-ips/11.22.33.34", None).await;
    c.ok(r["ok"] != true, "deleting an assigned IP refused");

    // 7. Unreachable relay: release refused (nothing changes), sync fails.
    std::fs::write(st.join("edge-down"), "").unwrap();
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/release", None).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("nothing was changed"), "unreachable relay → release refused");
    c.ok(read(st.join("nethosts")).contains("10.99.1.3"), "reservation intact");
    let r = srv.k("POST", &format!("/api/edges/{eid}/sync"), None).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("unreachable"), "sync failed, clear message");
    let l = srv.k("GET", "/api/edges", None).await;
    c.ok(l["edges"][0]["syncOk"] == 0 && !l["edges"][0]["syncError"].as_str().unwrap_or("").is_empty(), "sync failure stored on the relay");
    std::fs::remove_file(st.join("edge-down")).unwrap();

    // 8. Release: relay first, then reservation, card, default card restored.
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/release", None).await;
    c.ok(r["ok"] == true && r["released"] == true, format!("release {r}"));
    c.ok(state_json(&st)["mappings"] == json!([]), "relay: no more mappings");
    c.ok(!read(st.join("nethosts")).contains("10.99.1.3"), "DHCP reservation removed");
    let ifs = read(st.join("ifaces/rent-vm"));
    c.ok(!ifs.contains("pub-m") && ifs.contains("network default"), "pub-m card removed, default card re-attached");
    let r = srv.k("POST", "/api/public-ips/11.22.33.34/release", None).await;
    c.ok(r["ok"] == true && r["released"] == false, "idempotent release");
    let v = srv.k("GET", "/api/vms/rent-vm/public-ip", None).await;
    c.ok(v["publicIp"].is_null(), "VM without public IP");

    // 9. Takeover of the manual install: legacy-vm keeps 10.99.1.2 and its card.
    let before = read(st.join("calls.log")).lines().count();
    let r = srv.k("POST", "/api/vms/legacy-vm/public-ip", Some(json!({"address":"11.22.35.9"}))).await;
    c.ok(r["ok"] == true && r["assignment"]["internal"] == "10.99.1.2" && r["assignment"]["nicAdded"] == false && r["assignment"]["live"] == true, format!("takeover: existing reservation reused {r}"));
    c.ok(r["assignment"]["antiSpoof"] == true, "takeover: the NIC set up by hand gets the anti-spoofing filter");
    let lx = read(st.join("nic-legacy-vm-52:54:00:00:00:02.xml"));
    c.ok(lx.contains("<filterref filter='clean-traffic'><parameter name='IP' value='10.99.1.2'/></filterref>") && !lx.contains("vnet9") && !lx.contains("alias"), format!("takeover: filter pinned to its address with update-device {lx}"));
    let new_calls: Vec<String> = read(st.join("calls.log")).lines().skip(before).map(String::from).collect();
    c.ok(!new_calls.iter().any(|l| l.starts_with("net-update") || l.starts_with("attach-device")), "takeover: neither reservation nor card added");
    c.ok(state_json(&st)["mappings"] == json!([{"public":"11.22.35.9","internal":"10.99.1.2"}]), "resume: relay up to date");

    // 10. VM deletion: IP released (relay + reservation).
    let r = srv.k("DELETE", "/api/vms/legacy-vm?deleteStorage=false", None).await;
    c.ok(r["ok"] == true && r["warnings"].as_array().is_some_and(|w| w.iter().any(|x| x.as_str().unwrap_or("").contains("11.22.35.9 released"))), format!("VM deletion → IP released {r}"));
    c.ok(state_json(&st)["mappings"] == json!([]), "relay emptied after deletion");
    c.ok(!read(st.join("nethosts")).contains("10.99.1.2"), "reservation removed after deletion");
    let ips = srv.k("GET", "/api/public-ips", None).await;
    c.ok(ips["publicIps"].as_array().is_some_and(|a| a.len() == 2 && a.iter().all(|i| i["vm"].is_null())), "both IPs are free");

    // 11. VM creation on a network: unknown refused.
    let r = srv.k("POST", "/api/vms", Some(json!({"name":"tenant","iso":"/var/lib/libvirt/isos/debian.iso","network":"nope"}))).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("network 'nope' not found"), "creation: unknown network → 400");

    // 12. Reinstall of a public-IP VM (dedicated mode): same networks, same MAC.
    let r = srv.k("POST", "/api/vms/re-vm/public-ip", Some(json!({"address":"11.22.33.34","dedicated":true}))).await;
    c.ok(r["ok"] == true && r["assignment"]["dedicated"] == true, format!("re-vm: IP assigned in dedicated mode {r}"));
    let rmac = r["assignment"]["mac"].as_str().unwrap_or_default().to_string();
    let rint = r["assignment"]["internal"].as_str().unwrap_or_default().to_string();
    let host_line = format!("{rmac} {rint}");
    let edge_before = state_json(&st)["mappings"].clone();
    c.ok(edge_before == json!([{"public":"11.22.33.34","internal":rint}]), "re-vm: relay up to date");
    // Relay network missing: refusal BEFORE any destruction.
    std::fs::write(st.join("net-gone-pub-m"), "").unwrap();
    let r = srv.k("POST", "/api/vms/re-vm/reinstall", None).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("nothing was changed"), format!("reinstall refused if the network is gone {r}"));
    c.ok(st.join("doms/re-vm").exists(), "refusal: the VM is not destroyed");
    std::fs::remove_file(st.join("net-gone-pub-m")).unwrap();
    let r = srv.k("POST", "/api/vms/re-vm/reinstall", None).await;
    c.ok(r["ok"] == true && r["publicIp"] == "11.22.33.34", format!("reinstall: setup pending, IP kept {r}"));
    let pid = r["pending"].as_str().unwrap_or_default().to_string();
    c.ok(!st.join("doms/re-vm").exists(), "old domain deleted");
    c.ok(read(st.join("nethosts")).contains(&host_line), "DHCP reservation intact while pending");
    c.ok(state_json(&st)["mappings"] == edge_before, "relay unchanged while pending");
    let ips = srv.k("GET", "/api/public-ips", None).await;
    let row = ips["publicIps"].as_array().and_then(|a| a.iter().find(|i| i["address"] == "11.22.33.34").cloned()).unwrap_or(Value::Null);
    c.ok(row["vm"] == "re-vm" && row["vmName"] == "re-vm" && row["reinstallPending"] == pid.as_str(), format!("IP still assigned, reinstall flagged {row}"));
    // The setup never falls back to default: network gone → refusal, pending kept.
    let lg = srv.j("POST", "/api/auth/user-login", Some(json!({ "email": "owner@ex.com", "password": PASSWORD })), "").await;
    let us = lg["session"].as_str().unwrap_or_default().to_string();
    let pend = srv.j("GET", "/api/vms/pending", None, &us).await;
    c.ok(pend["pending"].as_array().is_some_and(|a| a.len() == 1 && a[0].get("reinstallNet").is_none() && !a[0].to_string().contains("pub-m")), "owner: pending visible, networks not exposed");
    std::fs::write(st.join("net-gone-pub-m"), "").unwrap();
    let setup = format!("/api/vms/pending/{pid}/setup");
    let body = json!({"method":"iso","iso":"/srv/isos/debian.iso","network":"default"});
    let r = srv.j("POST", &setup, Some(body.clone()), &us).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("network 'pub-m'"), format!("setup refused if pub-m is gone {r}"));
    std::fs::remove_file(st.join("net-gone-pub-m")).unwrap();
    // Setup by the owner (body "network" ignored).
    let r = srv.j("POST", &setup, Some(body), &us).await;
    c.ok(r["ok"] == true && r["publicIp"] == "11.22.33.34", format!("setup done, IP kept {r}"));
    let nid = r["id"].as_str().unwrap_or_default().to_string();
    let args = read(st.join(format!("virt-install-{nid}.args")));
    c.ok(args.contains(&format!("network=pub-m,mac={rmac},model=virtio,filterref=clean-traffic")) && !args.contains("network=default"), format!("virt-install: same network, same MAC, filter, no default {args}"));
    c.ok(read(st.join(format!("ifaces/{nid}"))).trim() == format!("network pub-m {rmac}"), "new domain: only the pub-m card (dedicated mode preserved)");
    c.ok(read(st.join(format!("nic-{nid}-{rmac}.xml"))).contains(&format!("<parameter name='IP' value='{rint}'/>")), "anti-spoofing: filter IP re-pinned (update-device)");
    let v = srv.k("GET", &format!("/api/vms/{nid}/public-ip"), None).await;
    c.ok(v["publicIp"]["address"] == "11.22.33.34" && v["publicIp"]["mac"] == rmac.as_str() && v["publicIp"]["internal"] == rint.as_str() && v["publicIp"]["dedicated"] == 1, format!("IP attached to the new domain {v}"));
    c.ok(read(st.join("nethosts")).contains(&host_line) && state_json(&st)["mappings"] == edge_before, "DHCP reservation and relay unchanged");
    // 13. Reinstall cancelled: the IP is released as for a deletion.
    let r = srv.k("POST", &format!("/api/vms/{nid}/reinstall"), None).await;
    c.ok(r["ok"] == true, format!("second reinstall {r}"));
    let pid2 = r["pending"].as_str().unwrap_or_default().to_string();
    let r = srv.j("DELETE", &format!("/api/vms/pending/{pid2}"), None, &us).await;
    c.ok(r["ok"] == true && r["warnings"].as_array().is_some_and(|w| w.iter().any(|x| x.as_str().unwrap_or("").contains("11.22.33.34 released"))), format!("cancellation → IP released {r}"));
    c.ok(state_json(&st)["mappings"] == json!([]), "relay emptied after cancellation");
    c.ok(!read(st.join("nethosts")).contains(&host_line), "reservation removed after cancellation");

    // 13b. Reservation ("the owner installs") with its public IP chosen now.
    let pend = |extra: Value| {
        let mut b = json!({"name":"coffee","pending":true,"owner":"owner@ex.com","memory":"2G","diskSize":"20G","cpu":1});
        b.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        b
    };
    let r = srv.k("POST", "/api/vms", Some(pend(json!({"network":"pub-m"})))).await;
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("edge network"), format!("reservation on pub-m without a public IP refused (no Internet) {r}"));
    let hosts_before = read(st.join("nethosts"));
    std::fs::write(st.join("edge-down"), "").unwrap();
    let r = srv.k("POST", "/api/vms", Some(pend(json!({"publicIp":"11.22.35.9","dedicated":true})))).await;
    std::fs::remove_file(st.join("edge-down")).unwrap();
    c.ok(r["ok"] != true && r["error"].as_str().unwrap_or("").contains("nothing was reserved"), format!("relay unreachable: reservation refused {r}"));
    c.ok(read(st.join("nethosts")) == hosts_before, "relay unreachable: DHCP reservation rolled back");
    c.ok(srv.j("GET", "/api/vms/pending", None, &us).await["pending"].as_array().is_some_and(|a| a.is_empty()), "relay unreachable: no pending created");
    let ips = srv.k("GET", "/api/public-ips", None).await;
    c.ok(ips["publicIps"].as_array().is_some_and(|a| a.iter().all(|i| i["vm"].is_null())), "relay unreachable: address still free");
    let r = srv.k("POST", "/api/vms", Some(pend(json!({"publicIp":"11.22.35.9","dedicated":true})))).await;
    let pid3 = r["id"].as_str().unwrap_or_default().to_string();
    c.ok(r["ok"] == true && r["pending"] == true && !pid3.is_empty(), format!("reservation with a public IP {r}"));
    let ips = srv.k("GET", "/api/public-ips", None).await;
    let row = ips["publicIps"].as_array().and_then(|a| a.iter().find(|i| i["address"] == "11.22.35.9").cloned()).unwrap_or(Value::Null);
    let cmac = row["mac"].as_str().unwrap_or_default().to_string();
    let cint = row["internal"].as_str().unwrap_or_default().to_string();
    c.ok(row["vm"] == pid3.as_str() && row["vmName"] == "coffee" && row["dedicated"] == 1 && !cmac.is_empty(), format!("address bound to the reservation {row}"));
    c.ok(read(st.join("nethosts")).contains(&format!("{cmac} {cint}")), "DHCP reservation in place before the install");
    c.ok(state_json(&st)["mappings"] == json!([{"public":"11.22.35.9","internal":cint}]), "relay updated before the install (online from first boot)");
    let r = srv.j("POST", &format!("/api/vms/pending/{pid3}/setup"), Some(json!({"method":"iso","iso":"/srv/isos/debian.iso","network":"default"})), &us).await;
    c.ok(r["ok"] == true && r["publicIp"] == "11.22.35.9", format!("setup by the owner, address kept {r}"));
    let cid = r["id"].as_str().unwrap_or_default().to_string();
    let args = read(st.join(format!("virt-install-{cid}.args")));
    c.ok(args.contains(&format!("network=pub-m,mac={cmac},model=virtio,filterref=clean-traffic")) && !args.contains("network=default"), format!("virt-install: pub-m, reserved MAC, filter, no default (dedicated) {args}"));
    let v = srv.k("GET", &format!("/api/vms/{cid}/public-ip"), None).await;
    c.ok(v["publicIp"]["address"] == "11.22.35.9" && v["publicIp"]["internal"] == cint.as_str(), format!("address bound to the created domain {v}"));
    // Not dedicated, then cancelled: the address is released.
    let r = srv.k("POST", "/api/vms", Some(pend(json!({"name":"coffee2","publicIp":"11.22.33.34"})))).await;
    let pid4 = r["id"].as_str().unwrap_or_default().to_string();
    c.ok(r["ok"] == true, format!("non-dedicated reservation {r}"));
    c.ok(state_json(&st)["mappings"].as_array().is_some_and(|m| m.len() == 2), "relay: two mappings");
    let r = srv.j("DELETE", &format!("/api/vms/pending/{pid4}"), None, &us).await;
    c.ok(r["ok"] == true && r["warnings"].as_array().is_some_and(|w| w.iter().any(|x| x.as_str().unwrap_or("").contains("11.22.33.34 released"))), format!("cancellation releases the address {r}"));
    c.ok(state_json(&st)["mappings"] == json!([{"public":"11.22.35.9","internal":cint}]), "relay: only coffee left");
    let r = srv.k("DELETE", &format!("/api/vms/{cid}"), None).await;
    c.ok(r["ok"] == true, format!("coffee deleted {r}"));

    // 14. Cleanup: IP then relay.
    for a in ["11.22.33.34", "11.22.35.9"] {
        let r = srv.k("DELETE", &format!("/api/public-ips/{a}"), None).await;
        c.ok(r["ok"] == true, format!("IP {a} deleted"));
    }
    let r = srv.k("DELETE", &format!("/api/edges/{eid}"), None).await;
    c.ok(r["ok"] == true && !dir.join(format!("ssh/edge-{eid}")).exists(), "relay deleted, key erased");

    c.finish("e2e_public_ips");
}
