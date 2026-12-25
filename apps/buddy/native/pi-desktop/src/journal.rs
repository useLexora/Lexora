//! Regression fixtures for legacy snapshots. No file reader is linked into the model loop.
use crate::session::{MAX_BYTES, MAX_RECORDS, Records};
use base64::{Engine, engine::general_purpose::STANDARD};
use lexora_pi_coding_agent::journal::SessionManager;
use ring::digest::{SHA256, digest};
use serde_json::json;
use std::{fs, io::Read, path::PathBuf};

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

struct Snapshot {
    directory: PathBuf,
    file: PathBuf,
    session_id: String,
    leaf_id: String,
}

impl Snapshot {
    fn read(&self) -> Option<(String, usize, Records)> {
        if !self.directory.is_absolute()
            || !self.file.is_absolute()
            || self.file.extension()? != "jsonl"
        {
            return None;
        }
        let root = self.directory.canonicalize().ok()?;
        let parent = self.file.parent()?.canonicalize().ok()?;
        if !parent.starts_with(&root) {
            return None;
        }
        let path = parent.join(self.file.file_name()?);
        let metadata = fs::symlink_metadata(&path).ok()?;
        if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
            return None;
        }
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
            return None;
        }
        self.read_prefix(file, meta.len() as usize)
    }

    // The SDK can append setup metadata while we read. A later leaf cannot
    // change the ancestry of the selected leaf. Read exactly the committed
    // length from this handle and let the host verify the projected content.
    fn read_prefix(&self, mut file: fs::File, len: usize) -> Option<(String, usize, Records)> {
        let mut data = vec![0; len];
        file.read_exact(&mut data).ok()?;
        let journal = SessionManager::from_jsonl_snapshot(&data).ok()?;
        if journal.session_id() != self.session_id {
            return None;
        }
        let messages = journal.into_branch_messages(&self.leaf_id).ok()?;
        let count = messages.len();
        if count == 0 || count > MAX_RECORDS {
            return None;
        }
        let bytes = serde_json::to_vec(&messages).ok()?;
        if bytes.len() > MAX_BYTES {
            return None;
        }
        let fingerprint = STANDARD.encode(digest(&SHA256, &bytes));
        Some((fingerprint, count, Records::restored(messages, bytes.len())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::{TempDir, tempdir};

    const MATERIAL: &str = r#"{"type":"session","version":3,"id":"s"}
{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"青岚🧭"}}
{"type":"message","id":"b","parentId":null,"message":{"role":"user","content":"other"}}"#;

    fn fixture() -> (TempDir, Snapshot) {
        let dir = tempdir().unwrap();
        let directory = dir.path().canonicalize().unwrap();
        let file = directory.join("tree.jsonl");
        fs::write(&file, MATERIAL).unwrap();
        (
            dir,
            Snapshot {
                directory,
                file,
                session_id: "s".into(),
                leaf_id: "a".into(),
            },
        )
    }

    #[test]
    fn fingerprints_only_the_selected_branch_without_repairing_the_file() {
        let (_dir, request) = fixture();
        let (hash, count, records) = request.read().unwrap();
        let expected = r#"[{"role":"user","content":"青岚🧭"}]"#;
        assert_eq!(hash, STANDARD.encode(digest(&SHA256, expected.as_bytes())));
        assert_eq!(count, 1);
        let change = serde_json::from_value(json!({ "keep": 1, "append": [] })).unwrap();
        assert_eq!(records.project(change).unwrap()[0]["content"], "青岚🧭");
        assert_eq!(fs::read_to_string(request.file).unwrap(), MATERIAL);
    }

    #[test]
    fn appends_after_open_do_not_invalidate_the_selected_prefix() {
        use std::io::Write;
        let (_dir, request) = fixture();
        let file = fs::File::open(&request.file).unwrap();
        let len = file.metadata().unwrap().len() as usize;
        let mut writer = fs::OpenOptions::new()
            .append(true)
            .open(&request.file)
            .unwrap();
        // Even a partially appended line must not invalidate the older prefix.
        writer
            .write_all(b"\n{\"type\":\"thinking_level_change\"")
            .unwrap();
        let (_, count, _) = request.read_prefix(file, len).unwrap();
        assert_eq!(count, 1);
        assert!(request.read().is_none());
    }

    #[test]
    fn truncation_after_open_never_claims_a_partial_snapshot() {
        let (_dir, request) = fixture();
        let file = fs::File::open(&request.file).unwrap();
        let len = file.metadata().unwrap().len() as usize;
        fs::OpenOptions::new()
            .write(true)
            .open(&request.file)
            .unwrap()
            .set_len((len - 1) as u64)
            .unwrap();
        assert!(request.read_prefix(file, len).is_none());
    }

    #[test]
    fn stale_or_missing_journals_do_not_advance_the_cursor_or_create_files() {
        let (_dir, mut request) = fixture();
        request.leaf_id = "missing".into();
        assert!(request.read().is_none());
        request.leaf_id = "a".into();
        request.session_id = "wrong".into();
        assert!(request.read().is_none());
        request.session_id = "s".into();
        fs::remove_file(&request.file).unwrap();
        assert!(request.read().is_none());
        assert!(!request.file.exists());
    }

    #[test]
    fn rejects_unrelated_or_oversized_files() {
        let (_dir, mut request) = fixture();
        let outside = tempdir().unwrap();
        let previous = request.directory;
        request.directory = outside.path().into();
        assert!(request.read().is_none());
        request.directory = previous;
        let file = fs::OpenOptions::new()
            .write(true)
            .open(&request.file)
            .unwrap();
        file.set_len(MAX_FILE_BYTES + 1).unwrap();
        assert!(request.read().is_none());
        fs::rename(&request.file, request.file.with_extension("txt")).unwrap();
        request.file.set_extension("txt");
        fs::write(&request.file, MATERIAL).unwrap();
        assert!(request.read().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_final_symlinks_and_directory_escapes() {
        use std::os::unix::fs::symlink;
        let (_dir, mut request) = fixture();
        let link = request.directory.join("link.jsonl");
        symlink(&request.file, &link).unwrap();
        request.file = link;
        assert!(request.read().is_none());
        let outside = tempdir().unwrap();
        fs::write(outside.path().join("copy.jsonl"), MATERIAL).unwrap();
        symlink(outside.path(), request.directory.join("link")).unwrap();
        request.file = request.directory.join("link/copy.jsonl");
        assert!(request.read().is_none());
    }
}
