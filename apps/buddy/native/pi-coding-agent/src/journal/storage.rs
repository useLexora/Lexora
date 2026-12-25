//! File-backed tree journals. Pi's permissive parser can skip malformed lines;
//! Buddy validates the entire tree before allowing a write. Use the stricter
//! boundary here so an invalid checkpoint never silently changes ancestry.
use super::{JournalError, Kind, Result, SessionManager, VERSION, validate_record};
use serde_json::Value;
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(super) struct JournalFile {
    pub(super) path: PathBuf,
    stamp: Option<FileStamp>,
}

/// Remember the identity of the file we indexed, not just its byte length.
/// Use the same metadata query already needed for the stale-writer check.
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(not(unix))]
    created: Option<std::time::SystemTime>,
}

impl From<fs::Metadata> for FileStamp {
    fn from(metadata: fs::Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            len: metadata.len(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
            #[cfg(not(unix))]
            created: metadata.created().ok(),
        }
    }
}

fn line(out: &mut Vec<u8>, e: &Value) -> Result<()> {
    serde_json::to_writer(&mut *out, e)?;
    out.push(b'\n');
    Ok(())
}

fn parse_snapshot(bytes: &[u8]) -> Result<Vec<Value>> {
    let records = bytes
        .split(|&byte| byte == b'\n')
        .filter(|line| !line.iter().all(u8::is_ascii_whitespace))
        .map(serde_json::from_slice)
        .collect::<serde_json::Result<Vec<_>>>()?;
    Ok(records)
}

fn read_records(mut reader: impl BufRead) -> Result<(Vec<Value>, bool)> {
    let mut entries = Vec::new();
    let mut raw = Vec::new();
    let mut terminated = true;
    loop {
        raw.clear();
        if reader.read_until(b'\n', &mut raw)? == 0 {
            break;
        }
        terminated = raw.last() == Some(&b'\n');
        if !raw.iter().all(u8::is_ascii_whitespace) {
            entries.push(serde_json::from_slice(&raw)?);
        }
    }
    Ok((entries, terminated))
}

fn create_file(path: &Path) -> io::Result<File> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

impl JournalFile {
    /// Only an explicit open of a bound v2 tree may replace its source. Read
    /// again under the writer lock so a concurrent update cannot be lost
    /// between identifying the version and acquiring exclusive access.
    fn upgrade_v2(&mut self) -> Result<SessionManager> {
        let source = File::open(&self.path)?;
        source.lock()?;
        if Some(FileStamp::from(source.metadata()?)) != self.stamp
            || Some(FileStamp::from(fs::metadata(&self.path)?)) != self.stamp
        {
            return Err(JournalError::Stale);
        }
        let (records, _) = read_records(BufReader::new(&source))?;
        if !is_v2_tree(&records) {
            return Err(JournalError::Stale);
        }
        let session = SessionManager::from_entries("", records)?;
        let mut replacement = Self {
            path: self.path.with_file_name(format!(".{}.tmp", Uuid::new_v4())),
            stamp: None,
        };
        replacement.create(
            std::iter::once(&session.header).chain(&session.entries),
            true,
        )?;
        if let Err(error) = fs::rename(&replacement.path, &self.path) {
            let _ = fs::remove_file(&replacement.path);
            return Err(error.into());
        }
        self.stamp = replacement.stamp;
        Ok(session)
    }

    fn append(&mut self, stamp: FileStamp, bytes: &[u8], durable: bool) -> Result<()> {
        self.append_with(
            stamp,
            bytes,
            |file| if durable { file.sync_all() } else { Ok(()) },
        )
    }

    fn append_with(
        &mut self,
        stamp: FileStamp,
        bytes: &[u8],
        finish: impl FnOnce(&File) -> io::Result<()>,
    ) -> Result<()> {
        // File::lock requires read access on Windows for append handles.
        let mut file = OpenOptions::new()
            .read(true)
            .append(true)
            .open(&self.path)?;
        file.lock()?;
        if FileStamp::from(file.metadata()?) != stamp {
            return Err(JournalError::Stale);
        }
        let result = file.write_all(bytes).and_then(|()| finish(&file));
        if let Err(error) = result {
            // Restore the previous line boundary before the exclusive lock drops.
            file.set_len(stamp.len)?;
            file.sync_all()?;
            return Err(error.into());
        }
        self.stamp = Some(FileStamp {
            len: stamp.len + bytes.len() as u64,
            ..stamp
        });
        Ok(())
    }

    fn create<'a>(
        &mut self,
        entries: impl IntoIterator<Item = &'a Value>,
        durable: bool,
    ) -> Result<()> {
        let mut bytes = Vec::new();
        for entry in entries {
            line(&mut bytes, entry)?;
        }
        // Do not touch a file owned by another writer if create_new fails.
        let mut file = create_file(&self.path)?;
        let result = file
            .lock()
            .and_then(|()| file.write_all(&bytes))
            .and_then(|()| if durable { file.sync_all() } else { Ok(()) })
            .and_then(|()| file.metadata());
        self.stamp = Some(
            result
                .inspect_err(|_| {
                    let _ = fs::remove_file(&self.path);
                })?
                .into(),
        );
        Ok(())
    }

    pub(super) fn persist(
        &mut self,
        header: &Value,
        existing: &[Value],
        next: &Value,
        durable: bool,
    ) -> Result<()> {
        if let Some(stamp) = self.stamp {
            let mut bytes = Vec::new();
            line(&mut bytes, next)?;
            self.append(stamp, &bytes, durable)?;
        } else if durable
            || (next["type"] == "message"
                && matches!(next["message"]["role"].as_str(), Some("user" | "assistant")))
        {
            self.create(
                std::iter::once(header)
                    .chain(existing)
                    .chain(std::iter::once(next)),
                durable,
            )?;
        }
        Ok(())
    }
}

fn is_v2_tree(records: &[Value]) -> bool {
    records
        .first()
        .is_some_and(|header| header["type"] == "session" && header["version"] == 2)
}

impl SessionManager {
    /// Parse a complete v3 snapshot without opening a file, repairing its last
    /// line or migrating a legacy journal. All branches must be well formed.
    pub fn from_jsonl_snapshot(bytes: &[u8]) -> Result<Self> {
        Self::from_v3_records(parse_snapshot(bytes)?)
    }

    /// Read a legacy or current session for display or import. Unlike a bound
    /// journal, a preview migrates old records purely in memory.
    pub fn from_jsonl_preview(cwd: &str, bytes: &[u8]) -> Result<Self> {
        let records = parse_snapshot(bytes)?;
        if !records
            .first()
            .is_some_and(|header| header["type"] == "session")
        {
            return Err(JournalError::Invalid("missing header"));
        }
        Self::from_entries(cwd, records)
    }

    fn from_v3_records(entries: Vec<Value>) -> Result<Self> {
        let header = entries
            .first()
            .ok_or(JournalError::Invalid("missing header"))?;
        if header["type"] != "session" || header["version"] != VERSION {
            return Err(JournalError::Invalid("expected Pi v3 header"));
        }
        Self::from_entries("", entries)
    }

    /// Reserve a new path. Setup entries are first flushed with a user/assistant
    /// message, so a discarded setup creates no directory and no empty session.
    pub fn create(cwd: &str, path: impl AsRef<Path>) -> Result<Self> {
        let path = std::path::absolute(path)?;
        if path.try_exists()? {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists).into());
        }
        let mut session = Self::in_memory(cwd);
        session.file = Some(JournalFile { path, stamp: None });
        Ok(session)
    }

    /// Reserve a host-selected path and v3 header. Setup entries remain in
    /// memory until the first conversation message or an explicit sync.
    pub fn create_with_header(path: impl AsRef<Path>, header: Value) -> Result<Self> {
        Self::create_with_entries(path, vec![header])
    }

    /// Attach a new path to a staged v3 journal without flushing its setup.
    pub fn create_with_entries(path: impl AsRef<Path>, records: Vec<Value>) -> Result<Self> {
        let mut session = Self::from_v3_records(records)?;
        let path = std::path::absolute(path)?;
        if path.try_exists()? {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists).into());
        }
        session.file = Some(JournalFile { path, stamp: None });
        Ok(session)
    }

    /// Write a complete new tree with its header and root before the host
    /// publishes the binding. Never replace a tree created by another writer.
    pub fn create_exclusive(path: impl AsRef<Path>, records: Vec<Value>) -> Result<Self> {
        let mut session = Self::from_v3_records(records)?;
        if session.entries.is_empty() {
            return Err(JournalError::Invalid("missing tree root"));
        }
        let mut file = JournalFile {
            path: std::path::absolute(path)?,
            stamp: None,
        };
        file.create(
            std::iter::once(&session.header).chain(&session.entries),
            true,
        )?;
        session.file = Some(file);
        Ok(session)
    }

    /// Open an already bound tree. Missing or empty files are failures here,
    /// never implicit permission to create a new identity for the binding.
    pub fn open_existing(path: impl AsRef<Path>) -> Result<Self> {
        Self::load(path.as_ref(), false)
    }

    /// Explicit paths are selected by the host. Reading a missing path creates
    /// an unflushed journal. A valid unterminated line is repaired under lock.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::load(path.as_ref(), true)
    }

    fn load(path: &Path, allow_new: bool) -> Result<Self> {
        let path = std::path::absolute(path)?;
        let reader = match File::open(&path) {
            Ok(f) => BufReader::new(f),
            Err(e) if allow_new && e.kind() == io::ErrorKind::NotFound => {
                return Self::create(&std::env::current_dir()?.to_string_lossy(), path);
            }
            Err(e) => return Err(e.into()),
        };
        reader.get_ref().lock_shared()?;
        let stamp = FileStamp::from(reader.get_ref().metadata()?);
        let (entries, terminated) = read_records(reader)?;
        let mut file = JournalFile {
            path,
            stamp: Some(stamp),
        };
        let mut session = if allow_new && stamp.len == 0 {
            let s = Self::in_memory(&std::env::current_dir()?.to_string_lossy());
            let mut bytes = Vec::new();
            line(&mut bytes, s.header())?;
            file.append(stamp, &bytes, true)?;
            s
        } else if !allow_new && is_v2_tree(&entries) {
            drop(entries);
            file.upgrade_v2()?
        } else {
            let s = Self::from_v3_records(entries)?;
            if !terminated {
                file.append(stamp, b"\n", true)?;
            }
            s
        };
        session.file = Some(file);
        Ok(session)
    }

    /// Import a legacy subtree with its existing IDs. Validate every link and
    /// synchronize one encoded batch before publishing any of its entries.
    /// The active branch stays selected even when the imported tip is newer.
    pub fn import_entries(&mut self, entries: Vec<Value>) -> Result<()> {
        if entries.is_empty() {
            return Ok(());
        }
        self.prepare_import(&entries)?;
        if let Some(file) = &mut self.file {
            if let Some(stamp) = file.stamp {
                let mut bytes = Vec::new();
                for entry in &entries {
                    line(&mut bytes, entry)?;
                }
                file.append(stamp, &bytes, true)?;
            } else {
                file.create(
                    std::iter::once(&self.header)
                        .chain(&self.entries)
                        .chain(&entries),
                    true,
                )?;
            }
        }
        self.publish_import(entries);
        Ok(())
    }

    pub(super) fn prepare_import(&mut self, entries: &[Value]) -> Result<()> {
        let mut staged = HashSet::with_capacity(entries.len());
        for entry in entries {
            let known = |id: &str| self.by_id.contains_key(id) || staged.contains(id);
            let (id, parent, kind) = validate_record(entry)?;
            if parent.is_some_and(|id| !known(id)) {
                return Err(JournalError::Invalid("missing or forward parent"));
            }
            if known(id) {
                return Err(JournalError::Invalid("duplicate entry id"));
            }
            match kind {
                Kind::Edit | Kind::Label if !entry["targetId"].as_str().is_some_and(known) => {
                    return Err(JournalError::Invalid("missing edit or label target"));
                }
                Kind::Compaction
                    if !entry["firstKeptEntryId"]
                        .as_str()
                        .is_some_and(|kept| kept == id || known(kept)) =>
                {
                    return Err(JournalError::Invalid("missing compaction boundary"));
                }
                _ => {}
            }
            staged.insert(id);
        }
        self.entries.reserve(entries.len());
        self.links.reserve(entries.len());
        self.by_id.reserve(entries.len());
        Ok(())
    }

    pub(super) fn publish_import(&mut self, entries: Vec<Value>) {
        for entry in entries {
            let id = entry["id"]
                .as_str()
                .expect("validated import id")
                .to_owned();
            let parent = entry["parentId"].as_str().map(|id| self.by_id[id]);
            let kind = Kind::parse(&entry).expect("validated import");
            self.publish(id, parent, kind, entry);
        }
    }

    pub fn set_session_file(&mut self, path: impl AsRef<Path>) -> Result<()> {
        *self = Self::open(path)?;
        Ok(())
    }

    /// Explicit durability boundary for Buddy's root and checkpoint entries.
    pub fn sync(&mut self) -> Result<()> {
        let Some(file) = self.file.as_mut() else {
            return Ok(());
        };
        if file.stamp.is_none() {
            return file.create(std::iter::once(&self.header).chain(&self.entries), true);
        }
        let fd = OpenOptions::new().write(true).open(&file.path)?;
        fd.lock()?;
        if Some(FileStamp::from(fd.metadata()?)) != file.stamp {
            return Err(JournalError::Stale);
        }
        fd.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_failure_after_write_restores_the_previous_line_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("journal.jsonl");
        let mut manager = SessionManager::create("/", &path).unwrap();
        manager.sync().unwrap();
        let original = fs::read(&path).unwrap();
        let file = manager.file.as_mut().unwrap();
        let stamp = file.stamp.unwrap();
        let result = file.append_with(stamp, b"checkpoint\n", |fd| {
            assert!(fd.metadata()?.len() > stamp.len);
            Err(io::Error::other("simulated sync error"))
        });
        assert!(matches!(result, Err(JournalError::Io(_))));
        assert_eq!(fs::read(&path).unwrap(), original);
        manager
            .append_durable(serde_json::json!({"type": "custom", "customType": "retry"}))
            .unwrap();
        assert_eq!(
            SessionManager::open_existing(&path).unwrap().entries(),
            manager.entries()
        );
    }
}
