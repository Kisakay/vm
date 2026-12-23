use super::*;
use rusqlite::Connection;

fn mem() -> Db {
    Db::open_in_memory().expect("open in memory")
}

fn cols(db: &Db, table: &str) -> Vec<String> {
    super::table_columns(&db.conn(), table).unwrap()
}

fn pending(id: &str, display: &str, owner: &str) -> NewPendingVm {
    NewPendingVm {
        id: id.into(),
        display: display.into(),
        description: "desc".into(),
        expires_at: Some("2030-01-01".into()),
        owner: owner.into(),
        cpu: 2,
        mem: 4096,
        disk: 40,
        pool: "fast".into(),
        quota: Some(5),
        reinstall_net: None,
    }
}

fn session(hash: &str, user: &str, expires: i64) -> SessionRow {
    SessionRow {
        token_hash: hash.into(),
        user_id: user.into(),
        role: "user".into(),
        email: "a@b.c".into(),
        created_at: now_ms(),
        expires,
        ip: "127.0.0.1".into(),
        client: "{}".into(),
        label: String::new(),
    }
}

// ---------- helpers ----------

#[test]
fn helpers_ids_and_hash() {
    let id = new_id();
    assert_eq!(id.len(), 16);
    assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(new_id(), new_id());
    let t = new_raw_token();
    assert_eq!(t.len(), 32);
    assert!(t.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(
        sha_token("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert!(now_ms() > 1_600_000_000_000);
}

#[test]
fn truncate_chars_never_splits() {
    let s = format!("a{}", "😀".repeat(40));
    let t = truncate_chars(&s, 64);
    assert_eq!(t.chars().count(), 41);
    assert!(!t.contains('\u{FFFD}'));
    assert_eq!(truncate_chars("høllo", 2), "hø");
}

// ---------- schema / migrations ----------

#[test]
fn schema_has_all_tables_and_columns() {
    let db = mem();
    let names: Vec<String> = {
        let c = db.conn();
        let mut st = c.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").unwrap();
        st.query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    };
    for t in [
        "acct_tokens", "api_tokens", "edges", "email_changes", "hypervisors", "public_ips", "meta", "user_sessions", "user_ssh_keys", "users",
        "vm_meta", "vm_names", "vm_owners", "vm_pending", "vm_quota",
    ] {
        assert!(names.iter().any(|n| n == t), "missing table {t}");
    }
    let u = cols(&db, "users");
    for c in [
        "id", "email", "pass_hash", "role", "totp_secret", "active", "created_at", "first_name", "last_name",
        "avatar", "updated_at", "totp_pending",
    ] {
        assert!(u.iter().any(|x| x == c), "users.{c}");
    }
    let m = cols(&db, "vm_meta");
    assert_eq!(m, vec!["vm", "pool", "description", "expires_at", "ssh_user"]);
}

#[test]
fn file_db_reopen_is_idempotent_and_wal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sub/dir/users.db");
    let p = path.to_str().unwrap();
    {
        let db = Db::open(p).unwrap();
        db.create_user("a@b.c", "admin").unwrap();
        let mode: String = db.conn().query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode, "wal");
        let bt: i64 = db.conn().query_row("PRAGMA busy_timeout", [], |r| r.get(0)).unwrap();
        assert_eq!(bt, 5000);
    }
    let before_cols;
    {
        let db = Db::open(p).unwrap();
        before_cols = cols(&db, "users");
        assert_eq!(db.list_users().unwrap().len(), 1);
    }
    let db = Db::open(p).unwrap();
    assert_eq!(cols(&db, "users"), before_cols);
    assert_eq!(db.list_users().unwrap()[0].email, "a@b.c");
}

#[test]
fn migrates_old_schema_subset() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("old.db");
    {
        // Pre-P1 database: users without profile columns, vm_meta without
        // description/expires_at, no email_changes / vm_pending / sessions.
        let c = Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE users(
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user', totp_secret TEXT,
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
             CREATE TABLE vm_meta(vm TEXT PRIMARY KEY, pool TEXT NOT NULL DEFAULT 'default');
             INSERT INTO users(id, email, pass_hash, role, totp_secret, active, created_at)
               VALUES('00112233aabbccdd', 'old@x.io', '$argon2id$h', 'admin', 'SECRET', 1, 42);
             INSERT INTO vm_meta(vm, pool) VALUES('web', 'fast');",
        )
        .unwrap();
    }
    let db = Db::open(path.to_str().unwrap()).unwrap();
    let u = db.get_user_by_id("00112233aabbccdd").unwrap().unwrap();
    assert_eq!(u.email, "old@x.io");
    assert_eq!(u.pass_hash.as_deref(), Some("$argon2id$h"));
    assert_eq!(u.totp_secret.as_deref(), Some("SECRET"));
    assert_eq!(u.first_name, "");
    assert_eq!(u.last_name, "");
    assert_eq!(u.avatar, "");
    assert_eq!(u.updated_at, 0);
    assert_eq!(u.totp_pending, None);
    assert_eq!(db.get_vm_meta("web").unwrap(), VmMeta { pool: "fast".into(), description: "".into(), expires_at: None, ssh_user: String::new() });
    // New tables usable.
    db.create_email_change(&u.id, "n@x.io", "h", 1000).unwrap();
    db.create_pending(&pending("p1", "newvm", &u.id)).unwrap();
    db.upsert_session(&session("h1", &u.id, now_ms() + 10_000)).unwrap();
    drop(db);
    // Second open after migration: still fine.
    let db = Db::open(path.to_str().unwrap()).unwrap();
    assert!(db.get_email_change("00112233aabbccdd").unwrap().is_some());
}

#[test]
fn failed_migration_rolls_back_everything() {
    // A vm_meta that cannot be altered (it is a VIEW): migration must fail
    // as a whole, leaving users untouched (no half-applied columns).
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.db");
    {
        let c = Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT,
               role TEXT NOT NULL DEFAULT 'user', totp_secret TEXT, active INTEGER NOT NULL DEFAULT 1,
               created_at INTEGER NOT NULL);
             CREATE VIEW vm_meta AS SELECT 'x' AS vm, 'default' AS pool;",
        )
        .unwrap();
    }
    assert!(Db::open(path.to_str().unwrap()).is_err());
    let c = Connection::open(&path).unwrap();
    let n: i64 = c
        .query_row("SELECT COUNT(*) FROM pragma_table_info('users') WHERE name = 'first_name'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "users must not be half-migrated");
    let t: i64 = c
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'vm_pending'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(t, 0, "schema creation rolled back too");
}

#[test]
fn open_fails_on_unusable_path() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plain-file");
    std::fs::write(&file, b"x").unwrap();
    // Parent "directory" is a regular file.
    let p = file.join("users.db");
    assert!(Db::open(p.to_str().unwrap()).is_err());
}

// ---------- users ----------

#[test]
fn create_and_get_user_normalizes_email() {
    let db = mem();
    let u = db.create_user("  Alice@Example.COM ", "user").unwrap();
    assert_eq!(u.email, "alice@example.com");
    assert_eq!(u.id.len(), 16);
    assert_eq!(u.active, 1);
    assert_eq!(u.created_at, u.updated_at);
    assert_eq!(db.get_user_by_email("ALICE@example.com ").unwrap().unwrap(), u);
    assert_eq!(db.get_user_by_id(&u.id).unwrap().unwrap(), u);
    assert!(db.get_user_by_id("nope").unwrap().is_none());
    assert!(db.get_user_by_email("bob@x.io").unwrap().is_none());
}

#[test]
fn create_user_duplicate_is_unique_violation() {
    let db = mem();
    db.create_user("a@b.c", "user").unwrap();
    let e = db.create_user("A@B.C", "user").unwrap_err();
    assert!(is_unique_violation(&e));
}

#[test]
fn list_users_ordered_and_public() {
    let db = mem();
    let a = db.create_user("a@x.io", "admin").unwrap();
    db.conn().execute("UPDATE users SET created_at = 1 WHERE id = ?", [&a.id]).unwrap();
    let b = db.create_user("b@x.io", "user").unwrap();
    db.conn().execute("UPDATE users SET created_at = 0 WHERE id = ?", [&b.id]).unwrap();
    db.set_user_password(&a.id, "secret-hash").unwrap();
    let l = db.list_users().unwrap();
    assert_eq!(l.iter().map(|u| u.email.as_str()).collect::<Vec<_>>(), vec!["b@x.io", "a@x.io"]);
    let j = serde_json::to_string(&l).unwrap();
    assert!(!j.contains("secret-hash") && !j.contains("pass_hash"));
}

#[test]
fn user_row_never_serializes_secrets() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    db.set_user_password(&u.id, "HASH").unwrap();
    db.set_user_totp(&u.id, Some("TOTPSECRET")).unwrap();
    db.set_user_totp_pending(&u.id, Some("PENDINGSECRET")).unwrap();
    let u = db.get_user_by_id(&u.id).unwrap().unwrap();
    for s in [serde_json::to_string(&u).unwrap(), u.public_json().to_string()] {
        assert!(!s.contains("HASH") && !s.contains("SECRET"), "{s}");
        assert!(s.contains("\"first_name\"") && s.contains("\"created_at\""));
    }
    assert_eq!(u.public_json()["email"], "a@x.io");
}

#[test]
fn password_active_role_email_updates() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    db.set_user_password(&u.id, "h1").unwrap();
    db.set_user_active(&u.id, false).unwrap();
    db.set_user_role(&u.id, "admin").unwrap();
    db.set_user_email(&u.id, " New@X.io").unwrap();
    let g = db.get_user_by_id(&u.id).unwrap().unwrap();
    assert_eq!(g.pass_hash.as_deref(), Some("h1"));
    assert!(!g.is_active());
    assert_eq!(g.role, "admin");
    assert_eq!(g.email, "new@x.io");
    assert!(g.updated_at >= u.updated_at);
    db.set_user_active(&u.id, true).unwrap();
    assert!(db.get_user_by_id(&u.id).unwrap().unwrap().is_active());
}

#[test]
fn set_user_email_taken_is_unique_violation() {
    let db = mem();
    let a = db.create_user("a@x.io", "user").unwrap();
    db.create_user("b@x.io", "user").unwrap();
    assert!(is_unique_violation(&db.set_user_email(&a.id, "B@x.io").unwrap_err()));
}

#[test]
fn totp_and_pending() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    assert_eq!(db.get_user_totp_pending(&u.id).unwrap(), None);
    db.set_user_totp_pending(&u.id, Some("P")).unwrap();
    assert_eq!(db.get_user_totp_pending(&u.id).unwrap().as_deref(), Some("P"));
    db.set_user_totp(&u.id, Some("S")).unwrap();
    db.set_user_totp_pending(&u.id, None).unwrap();
    let g = db.get_user_by_id(&u.id).unwrap().unwrap();
    assert_eq!(g.totp_secret.as_deref(), Some("S"));
    assert_eq!(g.totp_pending, None);
    assert_eq!(db.get_user_totp_pending("unknown").unwrap(), None);
}

#[test]
fn profile_trim_and_truncate_utf8_safe() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    let long = format!("a{}", "😀".repeat(70));
    db.set_user_profile(&u.id, "  Søren  ", &long).unwrap();
    let g = db.get_user_by_id(&u.id).unwrap().unwrap();
    assert_eq!(g.first_name, "Søren");
    assert_eq!(g.last_name.chars().count(), 64);
    assert!(!g.last_name.contains('\u{FFFD}'));
    db.set_user_avatar(&u.id, &"x".repeat(100)).unwrap();
    assert_eq!(db.get_user_by_id(&u.id).unwrap().unwrap().avatar.len(), 64);
    db.set_user_avatar(&u.id, "").unwrap();
    assert_eq!(db.get_user_by_id(&u.id).unwrap().unwrap().avatar, "");
}

#[test]
fn count_admins_only_active() {
    let db = mem();
    let a = db.create_user("a@x.io", "admin").unwrap();
    db.create_user("b@x.io", "admin").unwrap();
    db.create_user("c@x.io", "user").unwrap();
    assert_eq!(db.count_admins().unwrap(), 2);
    db.set_user_active(&a.id, false).unwrap();
    assert_eq!(db.count_admins().unwrap(), 1);
}

#[test]
fn delete_user_account_removes_everything_atomically() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    let other = db.create_user("b@x.io", "user").unwrap();
    db.create_token(&u.id, "invite", 60_000).unwrap();
    db.add_user_key(&u.id, "k", "ssh-ed25519", "AAAA", "SHA256:x").unwrap();
    db.upsert_session(&session("s1", &u.id, now_ms() + 60_000)).unwrap();
    db.upsert_session(&session("s2", &other.id, now_ms() + 60_000)).unwrap();
    db.create_email_change(&u.id, "z@x.io", "h", 60_000).unwrap();
    db.assign_vm("web", &u.id).unwrap();
    db.set_vm_pool("web", "fast").unwrap();
    db.set_vm_quota("web", 7).unwrap();
    assert!(db.delete_user_account(&u.id).unwrap());
    assert!(db.get_user_by_id(&u.id).unwrap().is_none());
    let c = db.conn();
    for (t, col) in [
        ("acct_tokens", "user_id"),
        ("user_ssh_keys", "user_id"),
        ("user_sessions", "user_id"),
        ("email_changes", "user_id"),
        ("vm_owners", "user_id"),
    ] {
        let n: i64 = c.query_row(&format!("SELECT COUNT(*) FROM {t} WHERE {col} = ?"), [&u.id], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "orphan rows in {t}");
    }
    drop(c);
    // Other account untouched; VM meta kept (the VM still exists).
    assert_eq!(db.list_all_sessions().unwrap().len(), 1);
    assert_eq!(db.vm_pool("web").unwrap(), "fast");
    assert_eq!(db.vm_quota("web").unwrap(), 7);
    assert!(!db.delete_user_account(&u.id).unwrap());
}

#[test]
fn delete_user_account_rolls_back_on_error() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    db.create_token(&u.id, "invite", 60_000).unwrap();
    // Make the final DELETE FROM users fail.
    db.conn()
        .execute_batch("CREATE TRIGGER no_del BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'nope'); END;")
        .unwrap();
    assert!(db.delete_user_account(&u.id).is_err());
    let n: i64 = db.conn().query_row("SELECT COUNT(*) FROM acct_tokens", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1, "tokens must not be deleted when the account delete fails");
}

// ---------- email change ----------

#[test]
fn email_change_lifecycle() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    assert!(db.get_email_change(&u.id).unwrap().is_none());
    db.create_email_change(&u.id, " New@X.io ", "hash1", 15 * 60_000).unwrap();
    let e = db.get_email_change(&u.id).unwrap().unwrap();
    assert_eq!(e.new_email, "new@x.io");
    assert_eq!(e.attempts, 0);
    assert_eq!(e.expires - e.created, 15 * 60_000);
    assert_eq!(db.bump_email_change_attempts(&u.id).unwrap(), 1);
    assert_eq!(db.bump_email_change_attempts(&u.id).unwrap(), 2);
    // Re-request resets attempts and replaces the code.
    db.create_email_change(&u.id, "other@x.io", "hash2", 1000).unwrap();
    let e = db.get_email_change(&u.id).unwrap().unwrap();
    assert_eq!((e.attempts, e.code_hash.as_str(), e.new_email.as_str()), (0, "hash2", "other@x.io"));
    db.delete_email_change(&u.id).unwrap();
    assert!(db.get_email_change(&u.id).unwrap().is_none());
    assert_eq!(db.bump_email_change_attempts(&u.id).unwrap(), 99);
}

// ---------- meta ----------

#[test]
fn meta_get_set() {
    let db = mem();
    assert_eq!(db.get_meta("onboarded").unwrap(), None);
    db.set_meta("onboarded", "1").unwrap();
    db.set_meta("onboarded", "2").unwrap();
    assert_eq!(db.get_meta("onboarded").unwrap().as_deref(), Some("2"));
}

// ---------- hypervisors ----------

#[test]
fn hypervisor_create_list_get() {
    let db = mem();
    let h = db.create_hypervisor(" node1 ", " qemu+ssh://n1/system ", " root@n1 ", "  ").unwrap();
    assert_eq!((h.name.as_str(), h.uri.as_str(), h.ssh.as_str(), h.pool.as_str()), ("node1", "qemu+ssh://n1/system", "root@n1", "default"));
    assert_eq!(h.active, 0);
    assert_eq!(db.get_hypervisor(&h.id).unwrap().unwrap(), h);
    assert_eq!(db.get_hypervisor_by_name("node1").unwrap().unwrap(), h);
    assert_eq!(db.list_hypervisors().unwrap(), vec![h]);
    assert!(is_unique_violation(&db.create_hypervisor("node1", "x", "", "").unwrap_err()));
}

#[test]
fn hypervisor_update_resets_trust_on_uri_change() {
    let db = mem();
    let h = db.create_hypervisor("n1", "uri1", "ssh1", "p").unwrap();
    db.set_hypervisor_active(&h.id, true).unwrap();
    // Name/pool change keeps trust.
    assert!(db.update_hypervisor(&h.id, &HypervisorPatch { name: Some("n1b".into()), pool: Some(" ".into()), ..Default::default() }).unwrap());
    let g = db.get_hypervisor(&h.id).unwrap().unwrap();
    assert_eq!((g.name.as_str(), g.pool.as_str(), g.active), ("n1b", "default", 1));
    // URI change → inactive.
    db.update_hypervisor(&h.id, &HypervisorPatch { uri: Some("uri2".into()), ..Default::default() }).unwrap();
    assert_eq!(db.get_hypervisor(&h.id).unwrap().unwrap().active, 0);
    db.set_hypervisor_active(&h.id, true).unwrap();
    db.update_hypervisor(&h.id, &HypervisorPatch { ssh: Some("ssh2".into()), ..Default::default() }).unwrap();
    assert_eq!(db.get_hypervisor(&h.id).unwrap().unwrap().active, 0);
}

#[test]
fn hypervisor_update_errors() {
    let db = mem();
    let a = db.create_hypervisor("a", "u", "", "").unwrap();
    db.create_hypervisor("b", "u", "", "").unwrap();
    assert!(!db.update_hypervisor("missing", &HypervisorPatch::default()).unwrap());
    let e = db.update_hypervisor(&a.id, &HypervisorPatch { name: Some("b".into()), ..Default::default() }).unwrap_err();
    assert!(is_unique_violation(&e));
    assert!(db.delete_hypervisor(&a.id).unwrap());
    assert!(!db.delete_hypervisor(&a.id).unwrap());
    assert_eq!(db.list_hypervisors().unwrap().len(), 1);
}

// ---------- ownership / quota / meta ----------

#[test]
fn assign_owned_owner() {
    let db = mem();
    db.assign_vm("zeta", "u1").unwrap();
    db.assign_vm("alpha", "u1").unwrap();
    db.assign_vm("mid", "u2").unwrap();
    assert_eq!(db.owned_vms("u1").unwrap(), vec!["alpha", "zeta"]);
    assert_eq!(db.vm_owner("mid").unwrap().as_deref(), Some("u2"));
    db.assign_vm("mid", "u1").unwrap(); // transfer
    assert_eq!(db.vm_owner("mid").unwrap().as_deref(), Some("u1"));
    assert_eq!(db.vm_owner("none").unwrap(), None);
}

#[test]
fn quota_default_and_set() {
    let db = mem();
    assert_eq!(db.vm_quota("web").unwrap(), 3);
    db.set_vm_quota("web", 10).unwrap();
    db.set_vm_quota("web", 0).unwrap();
    assert_eq!(db.vm_quota("web").unwrap(), 0);
}

#[test]
fn unassign_vm_purges_owner_quota_meta() {
    let db = mem();
    db.assign_vm("web", "u1").unwrap();
    db.set_vm_quota("web", 9).unwrap();
    db.set_vm_meta("web", &VmMetaPatch { pool: Some("fast".into()), description: Some("d".into()), ..Default::default() }).unwrap();
    db.unassign_vm("web").unwrap();
    assert_eq!(db.vm_owner("web").unwrap(), None);
    assert_eq!(db.vm_quota("web").unwrap(), 3);
    assert_eq!(db.get_vm_meta("web").unwrap(), VmMeta::default());
}

#[test]
fn release_vm_keeps_pool_meta_quota() {
    let db = mem();
    db.assign_vm("web", "u1").unwrap();
    db.set_vm_quota("web", 9).unwrap();
    db.set_vm_pool("web", "fast").unwrap();
    db.set_vm_meta("web", &VmMetaPatch { expires_at: Some(Some("2031-02-03".into())), ..Default::default() }).unwrap();
    assert!(db.release_vm("web").unwrap());
    assert!(!db.release_vm("web").unwrap());
    assert_eq!(db.vm_owner("web").unwrap(), None);
    assert_eq!(db.vm_pool("web").unwrap(), "fast");
    assert_eq!(db.vm_quota("web").unwrap(), 9);
    assert_eq!(db.get_vm_meta("web").unwrap().expires_at.as_deref(), Some("2031-02-03"));
}

#[test]
fn vm_pool_defaults() {
    let db = mem();
    assert_eq!(db.vm_pool("x").unwrap(), "default");
    db.set_vm_pool("x", "").unwrap();
    assert_eq!(db.vm_pool("x").unwrap(), "default");
    db.set_vm_pool("x", "nvme").unwrap();
    assert_eq!(db.vm_pool("x").unwrap(), "nvme");
}

#[test]
fn vm_meta_partial_updates() {
    let db = mem();
    assert_eq!(db.get_vm_meta("v").unwrap(), VmMeta::default());
    db.set_vm_pool("v", "fast").unwrap();
    db.set_vm_meta("v", &VmMetaPatch { description: Some("hello".into()), expires_at: Some(Some("2030-05-06".into())), ..Default::default() }).unwrap();
    assert_eq!(
        db.get_vm_meta("v").unwrap(),
        VmMeta { pool: "fast".into(), description: "hello".into(), expires_at: Some("2030-05-06".into()), ssh_user: String::new() }
    );
    // None = unchanged
    db.set_vm_meta("v", &VmMetaPatch::default()).unwrap();
    assert_eq!(db.get_vm_meta("v").unwrap().description, "hello");
    // Some(None) clears the expiry
    db.set_vm_meta("v", &VmMetaPatch { expires_at: Some(None), ..Default::default() }).unwrap();
    assert_eq!(db.get_vm_meta("v").unwrap().expires_at, None);
    // "" expiry reads back as null
    db.set_vm_meta("v", &VmMetaPatch { expires_at: Some(Some("".into())), ..Default::default() }).unwrap();
    assert_eq!(db.get_vm_meta("v").unwrap().expires_at, None);
}

#[test]
fn list_vm_meta_and_json_shape() {
    let db = mem();
    db.set_vm_meta("a", &VmMetaPatch { expires_at: Some(Some("2030-01-01".into())), ..Default::default() }).unwrap();
    db.set_vm_pool("b", "fast").unwrap();
    let mut l = db.list_vm_meta().unwrap();
    l.sort_by(|x, y| x.vm.cmp(&y.vm));
    assert_eq!(l.len(), 2);
    assert_eq!(l[0].expires_at.as_deref(), Some("2030-01-01"));
    assert_eq!(l[1].pool, "fast");
    let j = serde_json::to_value(&l[0]).unwrap();
    assert_eq!(j["expiresAt"], "2030-01-01");
    let j = serde_json::to_value(db.get_vm_meta("b").unwrap()).unwrap();
    assert!(j.get("expiresAt").unwrap().is_null());
}

// ---------- pending ----------

#[test]
fn pending_crud_and_camel_case() {
    let db = mem();
    let p = db.create_pending(&pending("id1", "vm1", "u1")).unwrap();
    assert!(p.created_at > 0);
    assert_eq!(db.get_pending("id1").unwrap().unwrap(), p);
    assert_eq!(db.get_pending_by_display("vm1").unwrap().unwrap(), p);
    assert!(db.pending_display_exists("vm1").unwrap());
    assert!(!db.pending_display_exists("vm2").unwrap());
    let j = serde_json::to_value(&p).unwrap();
    for k in ["id", "display", "description", "expiresAt", "owner", "cpu", "mem", "disk", "pool", "quota", "createdAt"] {
        assert!(j.get(k).is_some(), "missing {k}");
    }
    assert!(db.delete_pending("id1").unwrap());
    assert!(!db.delete_pending("id1").unwrap());
    assert!(db.get_pending("id1").unwrap().is_none());
}

#[test]
fn pending_list_order_and_defaults() {
    let db = mem();
    let mut a = pending("a", "vma", "u");
    a.pool = String::new();
    a.quota = None;
    a.expires_at = Some(String::new());
    db.create_pending(&a).unwrap();
    db.conn().execute("UPDATE vm_pending SET created_at = 5 WHERE id = 'a'", []).unwrap();
    db.create_pending(&pending("b", "vmb", "u")).unwrap();
    db.conn().execute("UPDATE vm_pending SET created_at = 1 WHERE id = 'b'", []).unwrap();
    let l = db.list_pending().unwrap();
    assert_eq!(l.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec!["b", "a"]);
    assert_eq!(l[1].pool, "default");
    assert_eq!(l[1].quota, None);
    assert_eq!(l[1].expires_at, None);
}

#[test]
fn pending_reinstall_net_round_trip_and_private() {
    let db = mem();
    // Legacy row (created any other way): no network data.
    assert_eq!(db.create_pending(&pending("a", "vma", "u")).unwrap().reinstall_net, None);
    assert_eq!(db.get_pending("a").unwrap().unwrap().reinstall_net, None);
    let mut b = pending("b", "vmb", "u");
    let net = ReinstallNet {
        prev_vm: "0b9e-old".into(),
        nics: vec![SavedNic {
            kind: "network".into(),
            source: "pub-m".into(),
            mac: "52:54:00:aa:bb:cc".into(),
            model: Some("virtio".into()),
            filter: Some("clean-traffic".into()),
            filter_ip: Some("10.99.1.3".into()),
        }],
        public_ip: Some(SavedPublicIp { address: "11.22.33.34".into(), mac: "52:54:00:aa:bb:cc".into(), nic_added: true, dedicated: true }),
    };
    b.reinstall_net = Some(net.clone());
    db.create_pending(&b).unwrap();
    let got = db.get_pending("b").unwrap().unwrap();
    assert_eq!(got.reinstall_net.as_ref(), Some(&net));
    assert_eq!(db.list_pending().unwrap().iter().filter(|p| p.reinstall_net.is_some()).count(), 1);
    // Never sent to clients (users list their pendings).
    let j = serde_json::to_value(&got).unwrap();
    assert!(j.get("reinstallNet").is_none() && !j.to_string().contains("pub-m"));
    // Unreadable JSON is kept as a marker (finishing refuses it), not dropped.
    db.conn().execute("UPDATE vm_pending SET reinstall_net = '{nope' WHERE id = 'b'", []).unwrap();
    let bad = db.get_pending("b").unwrap().unwrap().reinstall_net.unwrap();
    assert!(bad.prev_vm.is_empty() && bad.nics.is_empty());
}

#[test]
fn pending_column_added_to_1x_table() {
    // A 1.x vm_pending (no reinstall_net) gains the column, rows intact.
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("p1x.db");
    {
        let c = Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE vm_pending(
    id TEXT PRIMARY KEY, display TEXT UNIQUE NOT NULL, description TEXT NOT NULL DEFAULT '',
    expires_at TEXT, owner TEXT NOT NULL, cpu INTEGER NOT NULL, mem INTEGER NOT NULL,
    disk INTEGER NOT NULL, pool TEXT NOT NULL DEFAULT 'default', quota INTEGER, created_at INTEGER NOT NULL);
             INSERT INTO vm_pending VALUES('p', 'old', '', NULL, 'u', 1, 512, 10, 'default', NULL, 7);",
        )
        .unwrap();
    }
    let db = Db::open(path.to_str().unwrap()).unwrap();
    assert!(cols(&db, "vm_pending").iter().any(|c| c == "reinstall_net"));
    let p = db.get_pending("p").unwrap().unwrap();
    assert_eq!((p.display.as_str(), p.reinstall_net), ("old", None));
}

#[test]
fn pending_duplicate_display_rejected() {
    let db = mem();
    db.create_pending(&pending("a", "same", "u")).unwrap();
    assert!(is_unique_violation(&db.create_pending(&pending("b", "same", "u")).unwrap_err()));
}

#[test]
fn pending_rejects_display_of_existing_vm() {
    let db = mem();
    db.set_vm_name("3f2a-uuid", "web").unwrap();
    let e = db.create_pending(&pending("a", "web", "u")).unwrap_err();
    assert!(is_unique_violation(&e));
    // Also a display equal to an existing uuid (legacy VM renamed).
    db.backfill_vm_names(&["legacy"]).unwrap();
    db.set_vm_name("legacy", "renamed").unwrap();
    assert!(is_unique_violation(&db.create_pending(&pending("b", "legacy", "u")).unwrap_err()));
    assert!(db.list_pending().unwrap().is_empty());
}

// ---------- tokens ----------

#[test]
fn token_create_peek_consume_single_use() {
    let db = mem();
    let raw = db.create_token("u1", "invite", 60_000).unwrap();
    assert_eq!(raw.len(), 32);
    let p = db.peek_token(&raw).unwrap().unwrap();
    assert_eq!((p.user_id.as_str(), p.kind.as_str(), p.expired), ("u1", "invite", false));
    // Stored hashed, never raw.
    let stored: String = db.conn().query_row("SELECT token_hash FROM acct_tokens", [], |r| r.get(0)).unwrap();
    assert_eq!(stored, sha_token(&raw));
    let c = db.consume_token(&format!("  {raw}\n")).unwrap().unwrap();
    assert_eq!(c, ConsumedToken { user_id: "u1".into(), kind: "invite".into() });
    assert!(db.consume_token(&raw).unwrap().is_none());
    assert!(db.peek_token(&raw).unwrap().is_none());
    assert_eq!(serde_json::to_value(&c).unwrap()["userId"], "u1");
}

#[test]
fn token_expired_peek_then_consume_none() {
    let db = mem();
    let raw = db.create_token("u1", "reset", -1).unwrap();
    assert!(db.peek_token(&raw).unwrap().unwrap().expired);
    assert!(db.consume_token(&raw).unwrap().is_none());
    // consume purged it
    assert!(db.peek_token(&raw).unwrap().is_none());
}

#[test]
fn token_purge_and_delete_user_tokens() {
    let db = mem();
    db.create_token("u1", "reset", 60_000).unwrap();
    db.create_token("u1", "invite", 60_000).unwrap();
    let keep = db.create_token("u2", "invite", 60_000).unwrap();
    db.conn().execute("INSERT INTO acct_tokens VALUES('old','u3','reset',1)", []).unwrap();
    assert_eq!(db.purge_tokens(now_ms()).unwrap(), 1);
    assert_eq!(db.delete_user_tokens("u1").unwrap(), 2);
    assert!(db.peek_token(&keep).unwrap().is_some());
    // create_token purges expired rows on the way
    db.conn().execute("INSERT INTO acct_tokens VALUES('old2','u3','reset',1)", []).unwrap();
    db.create_token("u4", "invite", 1000).unwrap();
    let n: i64 = db.conn().query_row("SELECT COUNT(*) FROM acct_tokens WHERE token_hash='old2'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0);
}

#[test]
fn token_concurrent_consume_only_one_wins() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let p = path.to_str().unwrap().to_string();
    let raw = Db::open(&p).unwrap().create_token("u1", "reset", 60_000).unwrap();
    // Separate connections (≈ separate processes on the same WAL file).
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let p = p.clone();
            let raw = raw.clone();
            std::thread::spawn(move || Db::open(&p).unwrap().consume_token(&raw).unwrap().is_some())
        })
        .collect();
    let wins = handles.into_iter().map(|h| h.join().unwrap()).filter(|w| *w).count();
    assert_eq!(wins, 1);
}

// ---------- ssh keys ----------

#[test]
fn ssh_keys_crud() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    let k = db.add_user_key(&u.id, "   ", "ssh-ed25519", "AAAAC3", "SHA256:abc").unwrap();
    assert_eq!(k.label, "key");
    let k2 = db.add_user_key(&u.id, &"ø".repeat(80), "ssh-rsa", "AAAAB3", "SHA256:def").unwrap();
    assert_eq!(k2.label.chars().count(), 64);
    assert_eq!(db.list_user_keys(&u.id).unwrap().len(), 2);
    assert!(!db.delete_user_key("someone-else", &k.id).unwrap());
    assert!(db.delete_user_key(&u.id, &k.id).unwrap());
    assert_eq!(db.list_user_keys(&u.id).unwrap(), vec![k2]);
}

#[test]
fn ssh_key_fingerprint_unique() {
    let db = mem();
    db.add_user_key("u1", "a", "ssh-ed25519", "AAAA", "SHA256:same").unwrap();
    assert!(is_unique_violation(&db.add_user_key("u2", "b", "ssh-ed25519", "AAAA", "SHA256:same").unwrap_err()));
}

#[test]
fn find_user_by_ssh_key_active_only() {
    let db = mem();
    let u = db.create_user("a@x.io", "user").unwrap();
    db.add_user_key(&u.id, "k", "ssh-ed25519", "BLOB", "SHA256:1").unwrap();
    assert_eq!(db.find_user_by_ssh_key("BLOB").unwrap().unwrap().id, u.id);
    assert!(db.find_user_by_ssh_key("OTHER").unwrap().is_none());
    db.set_user_active(&u.id, false).unwrap();
    assert!(db.find_user_by_ssh_key("BLOB").unwrap().is_none());
}

// ---------- vm names ----------

#[test]
fn vm_names_set_get_resolve_delete() {
    let db = mem();
    db.set_vm_name("uuid-1", "web").unwrap();
    assert_eq!(db.get_vm_display("uuid-1").unwrap().as_deref(), Some("web"));
    assert_eq!(db.resolve_vm_id("web").unwrap().as_deref(), Some("uuid-1"));
    assert_eq!(db.resolve_vm_id("uuid-1").unwrap().as_deref(), Some("uuid-1"));
    assert_eq!(db.resolve_vm_id("nope").unwrap(), None);
    db.set_vm_name("uuid-1", "www").unwrap(); // rename
    assert_eq!(db.resolve_vm_id("web").unwrap(), None);
    assert!(db.delete_vm_name("uuid-1").unwrap());
    assert_eq!(db.get_vm_display("uuid-1").unwrap(), None);
}

#[test]
fn vm_name_display_taken() {
    let db = mem();
    db.set_vm_name("u1", "web").unwrap();
    assert!(is_unique_violation(&db.set_vm_name("u2", "web").unwrap_err()));
}

#[test]
fn vm_name_cannot_shadow_another_uuid() {
    let db = mem();
    db.backfill_vm_names(&["legacy"]).unwrap();
    db.set_vm_name("legacy", "site").unwrap();
    // New VM displayed as "legacy" would be unreachable (uuid match wins).
    assert!(is_unique_violation(&db.set_vm_name("new-uuid", "legacy").unwrap_err()));
    // New uuid equal to another VM's display would steal that name.
    assert!(is_unique_violation(&db.set_vm_name("site", "other").unwrap_err()));
    assert_eq!(db.resolve_vm_id("site").unwrap().as_deref(), Some("legacy"));
    // A legacy VM can still be renamed back to its own uuid.
    db.set_vm_name("legacy", "legacy").unwrap();
    assert_eq!(db.get_vm_display("legacy").unwrap().as_deref(), Some("legacy"));
}

#[test]
fn backfill_vm_names_idempotent_and_reports_conflicts() {
    let db = mem();
    db.set_vm_name("abc-uuid", "web").unwrap();
    let conflicts = db.backfill_vm_names(&["db", "web", "", "db", "abc-uuid"]).unwrap();
    assert_eq!(conflicts, vec!["web".to_string()]);
    assert_eq!(db.get_vm_display("db").unwrap().as_deref(), Some("db"));
    // existing row not overwritten
    assert_eq!(db.get_vm_display("abc-uuid").unwrap().as_deref(), Some("web"));
    assert!(db.backfill_vm_names(&["db"]).unwrap().is_empty());
    let empty: [&str; 0] = [];
    assert!(db.backfill_vm_names(&empty).unwrap().is_empty());
}

// ---------- sessions ----------

#[test]
fn sessions_upsert_list_update() {
    let db = mem();
    let far = now_ms() + 3_600_000;
    let mut s = session("h1", "u1", far);
    db.upsert_session(&s).unwrap();
    s.label = "laptop".into();
    s.role = "admin".into();
    s.user_id = "ignored-on-conflict".into();
    db.upsert_session(&s).unwrap();
    let l = db.list_all_sessions().unwrap();
    assert_eq!(l.len(), 1);
    assert_eq!((l[0].label.as_str(), l[0].role.as_str(), l[0].user_id.as_str()), ("laptop", "admin", "u1"));
    assert!(db.update_session_label_by_hash("h1", "desk").unwrap());
    assert!(!db.update_session_label_by_hash("nope", "x").unwrap());
    assert_eq!(db.update_session_email("u1", "n@x.io").unwrap(), 1);
    let l = db.list_all_sessions().unwrap();
    assert_eq!((l[0].label.as_str(), l[0].email.as_str()), ("desk", "n@x.io"));
}

#[test]
fn sessions_delete_variants() {
    let db = mem();
    let far = now_ms() + 3_600_000;
    for h in ["a", "b", "c"] {
        db.upsert_session(&session(h, "u1", far)).unwrap();
    }
    db.upsert_session(&session("d", "u2", far)).unwrap();
    assert_eq!(db.delete_user_sessions("u1", Some("a")).unwrap(), 2);
    assert_eq!(db.delete_user_sessions("u1", Some("")).unwrap(), 1);
    assert_eq!(db.delete_user_sessions("u1", None).unwrap(), 0);
    assert!(db.delete_session_by_hash("d").unwrap());
    assert!(!db.delete_session_by_hash("d").unwrap());
}

#[test]
fn sessions_expired_purged() {
    let db = mem();
    let now = now_ms();
    db.conn()
        .execute(
            "INSERT INTO user_sessions(token_hash, user_id, created_at, expires) VALUES('old','u',0,?)",
            [now - 1],
        )
        .unwrap();
    db.upsert_session(&session("live", "u", now + 60_000)).unwrap();
    // upsert purged the expired row (no unbounded growth between restarts)
    assert_eq!(db.list_all_sessions().unwrap().len(), 1);
    db.conn()
        .execute("INSERT INTO user_sessions(token_hash, user_id, created_at, expires) VALUES('old2','u',0,1)", [])
        .unwrap();
    assert_eq!(db.delete_expired_sessions(now).unwrap(), 1);
    // defaults from the schema
    db.conn()
        .execute("INSERT INTO user_sessions(token_hash, user_id, created_at, expires) VALUES('dflt','u',0,?)", [now + 1000])
        .unwrap();
    let r = db.list_all_sessions().unwrap().into_iter().find(|s| s.token_hash == "dflt").unwrap();
    assert_eq!((r.role.as_str(), r.client.as_str(), r.ip.as_str()), ("user", "{}", ""));
}

// ---------- store helpers / misc ----------

#[test]
fn json_shapes_snake_case_rows() {
    let db = mem();
    let h = db.create_hypervisor("n", "u", "", "").unwrap();
    let j = serde_json::to_value(&h).unwrap();
    assert!(j.get("created_at").is_some());
    let k = db.add_user_key("u", "l", "t", "b", "f").unwrap();
    let j = serde_json::to_value(&k).unwrap();
    assert!(j.get("key_b64").is_some() && j.get("user_id").is_some());
    let e = EmailChangeRow { user_id: "u".into(), new_email: "e".into(), code_hash: "h".into(), expires: 1, attempts: 0, created: 0 };
    assert!(serde_json::to_value(&e).unwrap().get("new_email").is_some());
}

#[test]
fn concurrent_threads_share_one_db() {
    let db = std::sync::Arc::new(mem());
    let hs: Vec<_> = (0..8)
        .map(|i| {
            let db = db.clone();
            std::thread::spawn(move || {
                for j in 0..20 {
                    db.assign_vm(&format!("vm-{i}-{j}"), "u").unwrap();
                }
            })
        })
        .collect();
    for h in hs {
        h.join().unwrap();
    }
    assert_eq!(db.owned_vms("u").unwrap().len(), 160);
}

#[test]
fn unique_violation_helper() {
    assert!(is_unique_violation(&unique_violation("x")));
    assert!(!is_unique_violation(&rusqlite::Error::QueryReturnedNoRows));
}
