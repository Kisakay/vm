//! Avatars: paths, validation, storage (port of `src/avatars.ts`).

use crate::config::cfg;
use crate::parse::AvatarKind;
use std::path::{Path, PathBuf};

/// Max avatar size.
pub const AVATAR_MAX: usize = 512 * 1024;
/// Max multipart body accepted for an avatar upload (file + form overhead).
/// The TS buffered the whole `formData()` before looking at the size.
pub const AVATAR_BODY_MAX: usize = AVATAR_MAX + 16 * 1024;

fn is_hex_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Extension stored for a detected image kind.
pub fn ext_of(kind: AvatarKind) -> &'static str {
    match kind {
        AvatarKind::Png => "png",
        AvatarKind::Jpeg => "jpg",
        AvatarKind::Webp => "webp",
    }
}

/// `<dir>/<id>.<ext>` (only hex ids and png/jpg/webp).
pub fn avatar_path_in(dir: &Path, user_id: &str, ext: &str) -> Option<PathBuf> {
    if !is_hex_id(user_id) || !matches!(ext, "png" | "jpg" | "webp") {
        return None;
    }
    Some(dir.join(format!("{user_id}.{ext}")))
}

/// File of the stored avatar column (`<id>.<ext>`, must match the account id).
pub fn file_of_in(dir: &Path, id: &str, avatar: &str) -> Option<PathBuf> {
    let (stem, ext) = avatar.rsplit_once('.')?;
    if stem != id {
        return None;
    }
    avatar_path_in(dir, stem, ext)
}

pub fn file_of(id: &str, avatar: &str) -> Option<PathBuf> {
    file_of_in(Path::new(&cfg().avatar_dir), id, avatar)
}

/// Write the avatar atomically (temp file + rename) and remove a previous
/// file with another extension. Returns the stored column value.
pub fn store_in(dir: &Path, user_id: &str, prev_avatar: &str, kind: AvatarKind, bytes: &[u8]) -> std::io::Result<String> {
    let ext = ext_of(kind);
    let path = avatar_path_in(dir, user_id, ext).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid avatar"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{user_id}.{}.tmp", hex::encode(rand::random::<[u8; 6]>())));
    if let Err(e) = std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, &path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Some(prev) = file_of_in(dir, user_id, prev_avatar)
        && prev != path
    {
        let _ = std::fs::remove_file(prev);
    }
    Ok(format!("{user_id}.{ext}"))
}

/// Delete the stored avatar file (best-effort).
pub fn remove(id: &str, avatar: &str) {
    if let Some(f) = file_of(id, avatar) {
        let _ = std::fs::remove_file(f);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_confined() {
        let d = Path::new("/av");
        assert_eq!(avatar_path_in(d, "abc123", "png"), Some(PathBuf::from("/av/abc123.png")));
        assert_eq!(avatar_path_in(d, "../x", "png"), None);
        assert_eq!(avatar_path_in(d, "abc", "svg"), None);
        assert_eq!(avatar_path_in(d, "ABC", "png"), None);
        assert_eq!(file_of_in(d, "abc", "abc.webp"), Some(PathBuf::from("/av/abc.webp")));
        assert_eq!(file_of_in(d, "abc", "def.webp"), None);
        assert_eq!(file_of_in(d, "abc", ""), None);
        assert_eq!(file_of_in(d, "abc", "abc.png.exe"), None);
    }

    #[test]
    fn store_replaces_previous_extension() {
        let dir = tempfile::tempdir().unwrap();
        let a = store_in(dir.path(), "ab12", "", AvatarKind::Png, b"png").unwrap();
        assert_eq!(a, "ab12.png");
        let b = store_in(dir.path(), "ab12", &a, AvatarKind::Jpeg, b"jpg").unwrap();
        assert_eq!(b, "ab12.jpg");
        assert!(!dir.path().join("ab12.png").exists());
        assert_eq!(std::fs::read(dir.path().join("ab12.jpg")).unwrap(), b"jpg");
        // No temp file left behind.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(store_in(dir.path(), "../x", "", AvatarKind::Png, b"x").is_err());
    }
}
