//! Static assets embedded at build time (see `build.rs`): `public/**` and
//! the panel's JavaScript compiled from `public/ts`. The binary is
//! self-contained; `PUBLIC_DIR` / `JS_DIR` can still point at folders on disk
//! (development: edit CSS/HTML without rebuilding).

include!(concat!(env!("OUT_DIR"), "/assets.rs"));

/// Bytes of an embedded asset (`"css/base.css"`, `"js/app.js"`, `"index.html"`).
pub fn get(path: &str) -> Option<&'static [u8]> {
    ASSETS.binary_search_by(|(p, _)| (*p).cmp(path)).ok().map(|i| ASSETS[i].1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_is_sorted_and_unique() {
        assert!(ASSETS.windows(2).all(|w| w[0].0 < w[1].0));
    }

    #[test]
    fn shell_and_entry_module_are_embedded() {
        let index = std::str::from_utf8(get("index.html").expect("index.html")).unwrap();
        assert!(index.contains(r#"src="/js/app.js""#));
        let app = std::str::from_utf8(get("js/app.js").expect("js/app.js")).unwrap();
        assert!(app.contains("./store.js"), "imports must be kept as-is");
        assert!(get("css/base.css").is_some());
        assert!(get("js/views/detail.js").is_some());
        assert!(get("nope.txt").is_none());
    }

    #[test]
    fn typescript_is_compiled_not_shipped() {
        assert!(ASSETS.iter().all(|(p, _)| !p.ends_with(".ts")));
        let app = std::str::from_utf8(get("js/app.js").unwrap()).unwrap();
        // Type annotations / imports of types are gone.
        assert!(!app.contains("import type"));
        assert!(!app.contains(": Promise<void>"));
        // Test files are not shipped.
        assert!(ASSETS.iter().all(|(p, _)| !p.contains(".test.")));
    }
}
