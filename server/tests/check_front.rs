//! Static checks of the modular frontend ("Slate" panel), without a browser:
//! - `check_i18n`: every used key (`t("k")`, `t("k", {…})`,
//!   `tn(n, "a", "b")`, `data-t="k"` in `public/ts/**`) exists in FR and
//!   EN, every `data-t` of the `public/index.html` shell exists in FR, and FR/EN
//!   have exactly the same keys (dictionaries `public/ts/i18n/{fr,en}.ts`).
//! - `check_front`: the import closure from `/js/app.js`, static imports
//!   and dynamic `import("./x.js")` (views loaded on demand),
//!   resolves entirely via the server, and every `getElementById("x")` /
//!   `querySelector("#x")` targets an id present in the served shell or created by
//!   the code (`id="x"`, `.id = "x"`, or the `id: "x"` prop of `h()`).

mod common;
use common::*;
use regex::Regex;
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};

fn ts_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())).filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let p = e.path();
        if p.is_dir() {
            ts_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "ts") {
            out.push(p);
        }
    }
}

/// Keys of `export const xx: Dict = { key: "…", … }` (one `key:` per line).
fn dict_keys(file: &Path) -> BTreeSet<String> {
    let re = Regex::new(r"^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:").unwrap();
    let src = std::fs::read_to_string(file).unwrap();
    src.lines().filter_map(|l| re.captures(l).map(|c| c[1].to_string())).collect()
}

#[test]
fn check_i18n() {
    let root = root();
    let fr = dict_keys(&root.join("public/ts/i18n/fr.ts"));
    let en = dict_keys(&root.join("public/ts/i18n/en.ts"));
    assert!(fr.len() > 100 && en.len() > 100, "unreadable dictionaries (fr: {}, en: {})", fr.len(), en.len());
    let re_t = Regex::new(r#"[^a-zA-Z.]t\(["']([a-z0-9_]+)["']"#).unwrap();
    let re_tn = Regex::new(r#"[^a-zA-Z.]tn\([^,()]+,\s*["']([a-z0-9_]+)["'],\s*["']([a-z0-9_]+)["']"#).unwrap();
    let re_data = Regex::new(r#"data-t="([a-z_]+)""#).unwrap();
    let mut files = Vec::new();
    ts_files(&root.join("public/ts"), &mut files);
    let mut used = BTreeSet::new();
    for f in &files {
        let src = std::fs::read_to_string(f).unwrap();
        used.extend(re_t.captures_iter(&src).map(|c| c[1].to_string()));
        for c in re_tn.captures_iter(&src) {
            used.insert(c[1].to_string());
            used.insert(c[2].to_string());
        }
        used.extend(re_data.captures_iter(&src).map(|c| c[1].to_string()));
    }
    let mut bad = Vec::new();
    for k in &used {
        let (f, e) = (fr.contains(k), en.contains(k));
        if !f || !e {
            bad.push(format!("MISSING {k} (fr:{f} en:{e})"));
        }
    }
    // static data-t of the shell
    let shell = std::fs::read_to_string(root.join("public/index.html")).unwrap();
    for c in re_data.captures_iter(&shell) {
        if !fr.contains(&c[1]) {
            bad.push(format!("MISSING shell {}", &c[1]));
        }
    }
    // FR/EN parity (no orphan key on either side).
    for k in fr.symmetric_difference(&en) {
        bad.push(format!("PARITY {k} (fr:{} en:{})", fr.contains(k), en.contains(k)));
    }
    println!("keys used: {}, fr: {}, en: {}", used.len(), fr.len(), en.len());
    assert!(bad.is_empty(), "{} missing:\n{}", bad.len(), bad.join("\n"));
    println!("i18n OK");
}

/// `dir` + relative import, with `.`/`..` segments resolved (URL semantics).
fn resolve(module: &str, dep: &str) -> String {
    let mut parts: Vec<&str> = module.split('/').collect();
    parts.pop();
    for seg in dep.split('/') {
        match seg {
            "." | "" => {}
            ".." => {
                if parts.len() > 1 {
                    parts.pop();
                }
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

/// Ids created outside the patterns the scan understands (none today).
const ID_ALLOWLIST: &[&str] = &[];

#[tokio::test(flavor = "multi_thread")]
async fn check_front() {
    let t = tempdir("check-front-");
    let srv = Server::start(t.path(), ServerOpts::new("f".repeat(40))).await;
    let mut fails = Vec::new();

    // 1. closure
    let re_from = Regex::new(r#"(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']"#).unwrap();
    let mut seen: BTreeSet<String> = BTreeSet::from(["/js/app.js".to_string()]);
    let mut queue = vec!["/js/app.js".to_string()];
    while let Some(p) = queue.pop() {
        let r = srv.http.client.get(format!("{}{p}", srv.base)).send().await.unwrap_or_else(|e| panic!("GET {p}: {e}"));
        if !r.status().is_success() {
            fails.push(format!("GET {p} → {} (frontend not compiled/embedded?)", r.status().as_u16()));
            continue;
        }
        let code = r.text().await.unwrap();
        for c in re_from.captures_iter(&code) {
            let dep = &c[1];
            if !dep.ends_with(".js") {
                continue;
            }
            let norm = resolve(&p, dep);
            if seen.insert(norm.clone()) {
                queue.push(norm);
            }
        }
    }
    println!("{} modules resolved via the server", seen.len());
    for p in &seen {
        println!("  {p}");
    }

    // 2. ids: collect shell + templates
    let shell = srv.http.client.get(format!("{}/", srv.base)).send().await.unwrap().text().await.unwrap();
    let shell_ids: HashSet<String> = Regex::new(r#"(?i)id="([a-z0-9-]+)""#).unwrap().captures_iter(&shell).map(|c| c[1].to_string()).collect();
    let mut files = Vec::new();
    ts_files(&root().join("public/ts"), &mut files);
    let re_id = Regex::new(r#"id="([a-zA-Z0-9-]+)""#).unwrap();
    let re_prop = Regex::new(r#"(?:\.id = |[{,]\s*id:\s*)"([a-zA-Z0-9-]+)""#).unwrap();
    let re_get = Regex::new(r#"getElementById\("([a-zA-Z0-9-]+)"\)"#).unwrap();
    let re_qs = Regex::new(r##"querySelector\("#([a-zA-Z0-9-]+)""##).unwrap();
    let mut tpl_ids = HashSet::new();
    let mut used_ids = BTreeSet::new();
    for f in &files {
        let src = std::fs::read_to_string(f).unwrap();
        tpl_ids.extend(re_id.captures_iter(&src).map(|c| c[1].to_string()));
        tpl_ids.extend(re_prop.captures_iter(&src).map(|c| c[1].to_string()));
        used_ids.extend(re_get.captures_iter(&src).map(|c| c[1].to_string()));
        used_ids.extend(re_qs.captures_iter(&src).map(|c| c[1].to_string()));
    }
    for id in &used_ids {
        if !shell_ids.contains(id) && !tpl_ids.contains(id) && !ID_ALLOWLIST.contains(&id.as_str()) {
            fails.push(format!("id not found: #{id}"));
        }
    }
    println!("ids: shell={} templates={} used={}", shell_ids.len(), tpl_ids.len(), used_ids.len());
    for f in &fails {
        println!("FAIL- {f}");
    }
    assert!(fails.is_empty(), "{} failure(s):\n{}", fails.len(), fails.join("\n"));
    println!("modular frontend OK");
}
