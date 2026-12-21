use super::{
    protocol::{Error, MAX_TEXT, Result},
    resources::{Root, identity, relative},
};
use cap_std::fs::{Dir, DirBuilder, File, Metadata, OpenOptions};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::{
    io::{Read, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn read(root: &Root, path: &str) -> Result<Value> {
    root.resolve(path)
        .map_err(|error| read_target_error(root, error))?;
    let path = relative(path)?;
    root.check()?;
    let file = open_read(&root.dir, &path).map_err(|error| read_target_error(root, error))?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_TEXT as u64 {
        return Err(Error::Unsupported);
    }
    let mut bytes = Vec::new();
    file.take(MAX_TEXT as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_TEXT || bytes.contains(&0) {
        return Err(Error::Unsupported);
    }
    root.check()?;
    let etag = digest(&bytes);
    let text = String::from_utf8(bytes).map_err(|_| Error::Unsupported)?;
    Ok(json!({ "text": text, "etag": etag, "identity": identity(&metadata)? }))
}

fn read_target_error(root: &Root, error: Error) -> Error {
    match error {
        Error::Io(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            match root.check() {
                Ok(()) => Error::NotFound,
                Err(error) => error,
            }
        }
        error => error,
    }
}

#[derive(serde::Serialize)]
struct Entry {
    name: String,
    path: String,
    kind: &'static str,
    unavailable: bool,
    identity: Option<String>,
}

struct Listing {
    root: Arc<Root>,
    directory: String,
    identity: String,
    modified: cap_std::time::SystemTime,
    entries: Vec<Entry>,
    offset: usize,
}

#[derive(Default)]
pub struct ListingCache(Option<Listing>);

impl ListingCache {
    pub fn list(&mut self, root: Arc<Root>, path: &str, cursor: Option<&str>) -> Result<Value> {
        root.resolve(path)?;
        let directory = Path::new(if path.is_empty() { "." } else { path });
        let metadata = root.dir.symlink_metadata(directory)?;
        let id = identity(&metadata)?;
        let modified = metadata.modified().ok();
        let cached = self.0.take().filter(|page| {
            Arc::ptr_eq(&page.root, &root)
                && page.directory == path
                && page.identity == id
                && Some(page.modified) == modified
                && cursor == Some(&page.entries[page.offset - 1].name)
        });
        let (entries, start) = if let Some(page) = cached {
            (page.entries, page.offset)
        } else {
            let entries = list_entries(&root, directory, path)?;
            let start = cursor
                .and_then(|name| entries.iter().position(|entry| entry.name == name))
                .map_or(0, |index| index + 1);
            (entries, start)
        };
        root.check()?;
        let end = (start + 250).min(entries.len());
        let next = (end < entries.len()).then(|| &entries[end - 1].name);
        let result = json!({ "entries": &entries[start..end], "nextCursor": next });
        if end < entries.len()
            && entries.len() <= 50_000
            && let Some(modified) = modified
        {
            self.0 = Some(Listing {
                root,
                directory: path.to_owned(),
                identity: id,
                modified,
                entries,
                offset: end,
            });
        }
        Ok(result)
    }
}

fn list_entries(root: &Root, directory: &Path, path: &str) -> Result<Vec<Entry>> {
    let mut entries = Vec::new();
    for name in entry_names(root, directory)? {
        let Ok(name) = name?.into_string() else {
            continue;
        };
        let entry_path = if path.is_empty() {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        let metadata = root.dir.symlink_metadata(&entry_path);
        let (kind, unavailable, id) = match metadata {
            Ok(metadata) if metadata.is_file() || metadata.is_dir() => (
                if metadata.is_dir() {
                    "directory"
                } else {
                    "file"
                },
                false,
                identity(&metadata).ok(),
            ),
            _ => ("file", true, None),
        };
        entries.push(Entry {
            name,
            path: entry_path,
            kind,
            unavailable,
            identity: id,
        });
    }
    entries.sort_unstable_by(|a, b| a.kind.cmp(b.kind).then_with(|| a.name.cmp(&b.name)));
    Ok(entries)
}

pub fn check(root: &Root, cancelled: &AtomicBool) -> Result<()> {
    root.check()?;
    if cancelled.load(Ordering::SeqCst) {
        return Err(Error::Cancelled);
    }
    Ok(())
}

pub fn sync_dir(_dir: &Dir) -> Result<()> {
    #[cfg(unix)]
    _dir.open(".")?.sync_all()?;
    Ok(())
}

pub fn create_text(root: &Root, path: &str, text: &str, id: &str) -> Result<()> {
    create_file(
        root,
        path,
        id,
        |file| Ok(file.write_all(text.as_bytes())?),
        |_| Ok(()),
    )
}

pub fn read_bytes(root: &Root, path: &str) -> Result<Vec<u8>> {
    root.resolve(path)?;
    root.check()?;
    let file = open_read(&root.dir, &relative(path)?)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > crate::file_writer::MAX_BINARY_BYTES as u64 {
        return Err(Error::Unsupported);
    }
    let mut bytes = Vec::new();
    file.take(crate::file_writer::MAX_BINARY_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > crate::file_writer::MAX_BINARY_BYTES {
        return Err(Error::Unsupported);
    }
    root.check()?;
    Ok(bytes)
}

pub struct StagedFile<'a> {
    root: &'a Root,
    path: &'a str,
    file: File,
    metadata: Metadata,
    sha256: &'a str,
}

impl<'a> StagedFile<'a> {
    pub fn open(
        root: &'a Root,
        path: &'a str,
        size: u64,
        sha256: &'a str,
        claimed_identity: Option<&str>,
    ) -> Result<Self> {
        root.resolve(path)?;
        if !root.dir.symlink_metadata(path)?.is_file() {
            return Err(Error::Unsupported);
        }
        let file = open_regular(&root.dir, &relative(path)?)?;
        let metadata = file.metadata()?;
        #[cfg(unix)]
        if cap_std::fs::MetadataExt::nlink(&metadata) != 1 {
            return Err(Error::Unsupported);
        }
        if claimed_identity != Some(identity(&metadata)?.as_str()) {
            return Err(Error::Conflict);
        }
        if metadata.len() != size
            || sha256.len() != 64
            || !sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(Error::Invalid);
        }
        Ok(Self {
            root,
            path,
            file,
            metadata,
            sha256,
        })
    }

    pub fn create(
        mut self,
        target: &Root,
        path: &str,
        id: &str,
        cancelled: &AtomicBool,
        progress: &dyn Fn(u64),
    ) -> Result<()> {
        let check_access = || {
            check(target, cancelled)?;
            self.root.check()
        };
        create_file(
            target,
            path,
            id,
            |output| {
                let mut remaining = self.metadata.len();
                let mut buffer = vec![0; remaining.clamp(1, 1024 * 1024) as usize];
                let mut hash = Sha256::new();
                loop {
                    check_access()?;
                    let limit = remaining.saturating_add(1).min(buffer.len() as u64) as usize;
                    let count = self.file.read(&mut buffer[..limit])?;
                    if count == 0 {
                        break;
                    }
                    remaining = remaining.checked_sub(count as u64).ok_or(Error::Invalid)?;
                    hash.update(&buffer[..count]);
                    output.write_all(&buffer[..count])?;
                    progress(count as u64);
                }
                if remaining != 0 || format!("{:x}", hash.finalize()) != self.sha256 {
                    return Err(Error::Invalid);
                }
                Ok(())
            },
            |output| {
                self.root.resolve(self.path)?;
                let current = self.root.dir.symlink_metadata(self.path)?;
                if identity(&current)? != identity(&self.metadata)?
                    || current.len() != self.metadata.len()
                    || current.modified()? != self.metadata.modified()?
                    || output.metadata()?.len() != self.metadata.len()
                {
                    return Err(Error::Conflict);
                }
                check_access()
            },
        )
    }
}

pub fn not_applied(error: Error) -> Error {
    Error::NotApplied(Box::new(error))
}

fn create_file(
    root: &Root,
    path: &str,
    id: &str,
    write: impl FnOnce(&mut File) -> Result<()>,
    verify: impl FnOnce(&File) -> Result<()>,
) -> Result<()> {
    let relative = relative(path)?;
    #[cfg(windows)]
    let _parents = crate::windows_fs::ParentGuard::new(&root.path.join(&relative))
        .map_err(|error| not_applied(error.into()))?;
    let temporary = format!(".lexora-{id}.stage");
    let name = relative.file_name().ok_or(Error::Invalid)?;
    if name.eq_ignore_ascii_case(&temporary) {
        return Err(not_applied(Error::Invalid));
    }
    let parent_path = relative
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let parent = root
        .dir
        .open_dir(parent_path)
        .map_err(|error| not_applied(error.into()))?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = parent
        .open_with(&temporary, &options)
        .map_err(creation_error)?;
    let owned =
        identity(&file.metadata().map_err(|_| Error::Recovery)?).map_err(|_| Error::Recovery)?;
    let publish = (|| {
        write(&mut file)?;
        file.sync_all()?;
        root.resolve(path)?;
        if identity(&parent.dir_metadata()?)?
            != identity(&root.dir.open_dir(parent_path)?.dir_metadata()?)?
        {
            return Err(Error::Revoked);
        }
        verify(&file)?;
        rename_new(
            &parent,
            Path::new(&temporary),
            &parent,
            Path::new(name),
            Some(&owned),
        )
        .map_err(|error| match error {
            Error::Io(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                Error::Conflict
            }
            Error::Conflict => Error::Conflict,
            _ => Error::Recovery,
        })
    })();
    if let Err(error) = publish {
        let cleanup = (|| {
            if identity(&parent.symlink_metadata(&temporary)?)? != owned {
                return Err(Error::Recovery);
            }
            parent.remove_file(&temporary)?;
            sync_dir(&parent)
        })();
        return Err(if cleanup.is_err() || matches!(error, Error::Recovery) {
            Error::Recovery
        } else {
            not_applied(error)
        });
    }
    sync_dir(&parent).map_err(|_| Error::Recovery)
}

pub fn entry_names(
    root: &Root,
    path: &Path,
) -> std::io::Result<Box<dyn Iterator<Item = std::io::Result<OsString>>>> {
    let dir = root.dir.open_dir(path)?;
    #[cfg(windows)]
    if crate::windows_fs::is_wsl_share(&root.path) {
        let names = super::windows::with_wsl_directory(&dir, |directory| {
            std::fs::read_dir(directory)?
                .map(|entry| entry.map(|entry| entry.file_name()))
                .collect::<std::io::Result<Vec<_>>>()
        })?;
        return Ok(Box::new(names.into_iter().map(Ok)));
    }
    Ok(Box::new(
        dir.entries()?
            .map(|entry| entry.map(|entry| entry.file_name())),
    ))
}

pub fn create_directory(root: &Root, path: &Path, recursive: bool) -> std::io::Result<()> {
    #[cfg(windows)]
    if crate::windows_fs::is_wsl_share(&root.path) {
        return super::windows::create_wsl_directory(&root.dir, path, recursive);
    }
    let mut builder = DirBuilder::new();
    builder.recursive(recursive);
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    root.dir.create_dir_with(path, &builder)
}

pub fn creation_error(error: std::io::Error) -> Error {
    use std::io::ErrorKind;
    if matches!(
        error.kind(),
        ErrorKind::PermissionDenied
            | ErrorKind::AlreadyExists
            | ErrorKind::NotFound
            | ErrorKind::NotADirectory
            | ErrorKind::ReadOnlyFilesystem
            | ErrorKind::InvalidInput
    ) {
        Error::NotApplied(Box::new(error.into()))
    } else {
        Error::Io(error)
    }
}

pub fn rename_new(
    from: &Dir,
    source: &Path,
    to: &Dir,
    destination: &Path,
    expected: Option<&str>,
) -> Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        if let Some(expected) = expected
            && identity(&from.symlink_metadata(source)?)? != expected
        {
            return Err(Error::Conflict);
        }
        rustix::fs::renameat_with(
            from,
            source,
            to,
            destination,
            rustix::fs::RenameFlags::NOREPLACE,
        )
        .map_err(std::io::Error::from)?;
        Ok(())
    }
    #[cfg(windows)]
    {
        super::windows::rename_new(from, source, to, destination, expected)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Err(Error::Unsupported)
    }
}

pub fn move_entry(
    root: &Root,
    source: &str,
    target: &Root,
    destination: &str,
    expected: Option<&str>,
) -> Result<()> {
    let source = relative(source)?;
    let destination = relative(destination)?;
    let from = root.dir.open_dir(
        source
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?;
    let to = target.dir.open_dir(
        destination
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?;
    root.check()?;
    target.check()?;
    rename_new(
        &from,
        Path::new(source.file_name().ok_or(Error::Invalid)?),
        &to,
        Path::new(destination.file_name().ok_or(Error::Invalid)?),
        expected,
    )?;
    sync_dir(&to)?;
    sync_dir(&from)
}

pub fn copy_entry(
    root: &Root,
    source: &str,
    target: &Root,
    destination: &str,
    cancelled: &Arc<AtomicBool>,
    progress: &dyn Fn(u64),
) -> Result<()> {
    let metadata = root.dir.symlink_metadata(source)?;
    check(root, cancelled)?;
    target.check()?;
    if metadata.is_symlink() {
        return Err(Error::Unsupported);
    }
    if metadata.is_dir() {
        #[cfg(windows)]
        create_directory(target, Path::new(destination), false)?;
        #[cfg(not(windows))]
        target.dir.create_dir(destination)?;
        for entry in entry_names(root, Path::new(source))? {
            let name = entry?.into_string().map_err(|_| Error::Unsupported)?;
            copy_entry(
                root,
                &format!("{source}/{name}"),
                target,
                &format!("{destination}/{name}"),
                cancelled,
                progress,
            )?;
        }
        sync_dir(&target.dir.open_dir(destination)?)?;
    } else if metadata.is_file() {
        let mut input = open_regular(&root.dir, Path::new(source))?;
        if identity(&input.metadata()?)? != identity(&metadata)? {
            return Err(Error::Conflict);
        }
        let mut output = target
            .dir
            .open_with(destination, OpenOptions::new().write(true).create_new(true))?;
        let mut buffer = vec![0; 1024 * 1024];
        loop {
            check(root, cancelled)?;
            target.check()?;
            let count = input.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            output.write_all(&buffer[..count])?;
            progress(count as u64);
        }
        let after = input.metadata()?;
        if after.len() != metadata.len() || after.modified()? != metadata.modified()? {
            return Err(Error::Conflict);
        }
        output.set_permissions(metadata.permissions())?;
        output.sync_all()?;
    } else {
        return Err(Error::Unsupported);
    }
    Ok(())
}

fn open_read(dir: &Dir, path: &Path) -> Result<cap_std::fs::File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(
            (rustix::fs::OFlags::NONBLOCK | rustix::fs::OFlags::NOFOLLOW).bits() as i32,
        );
    }
    Ok(dir.open_with(path, &options)?)
}

pub(super) fn open_regular(dir: &Dir, path: &Path) -> Result<cap_std::fs::File> {
    let file = open_read(dir, path)?;
    if !file.metadata()?.is_file() {
        return Err(Error::Unsupported);
    }
    Ok(file)
}

pub fn tree_fingerprint(root: &Root, path: &str, cancelled: &AtomicBool) -> Result<String> {
    fn visit(root: &Root, path: &str, cancelled: &AtomicBool, hash: &mut Sha256) -> Result<()> {
        check(root, cancelled)?;
        let metadata = root.dir.symlink_metadata(path)?;
        hash.update(path.as_bytes());
        hash.update([0]);
        hash.update(identity(&metadata)?.as_bytes());
        hash.update([0]);
        if metadata.is_symlink() {
            return Err(Error::Unsupported);
        }
        if metadata.is_dir() {
            let mut names = entry_names(root, Path::new(path))?
                .map(|entry| entry?.into_string().map_err(|_| Error::Unsupported))
                .collect::<Result<Vec<_>>>()?;
            names.sort();
            for name in names {
                visit(root, &format!("{path}/{name}"), cancelled, hash)?;
            }
        } else if metadata.is_file() {
            let mut file = open_regular(&root.dir, Path::new(path))?;
            let mut buffer = vec![0; 1024 * 1024];
            loop {
                check(root, cancelled)?;
                let count = file.read(&mut buffer)?;
                if count == 0 {
                    break;
                }
                hash.update(&buffer[..count]);
            }
        } else {
            return Err(Error::Unsupported);
        }
        Ok(())
    }
    let mut hash = Sha256::new();
    visit(root, path, cancelled, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}
