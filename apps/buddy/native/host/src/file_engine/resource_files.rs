use super::{
    protocol::{Error, ResourcePath, Result},
    resources::{Root, identity, relative},
};
use crate::file_reader::{ReadError, linux};
use ignore::WalkBuilder;
use serde_json::{Value, json};
use std::{
    fs::{File, Metadata},
    io::{ErrorKind, Read},
    os::unix::fs::MetadataExt,
    path::Path,
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

// Discovery stays on the target. Re-evaluate ignore rules and missing roots even
// when no file event was delivered (e.g. an unobserved nested directory).
pub fn index(root: &Root, directory: &str) -> Result<Value> {
    if directory.is_empty() {
        return Err(Error::Invalid);
    }
    let start = root.resolve(directory)?;
    let original = match root.dir.symlink_metadata(directory) {
        Err(error) if error.kind() == ErrorKind::NotFound => {
            root.check()?;
            return Ok(json!({"entries": [], "truncated": false}));
        }
        Err(error) => return Err(error.into()),
        Ok(metadata) if !metadata.is_dir() => return Err(Error::Unsupported),
        Ok(metadata) => identity(&metadata)?,
    };
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut truncated = false;
    let deadline = Instant::now() + Duration::from_secs(30);
    let walker = WalkBuilder::new(&start)
        .follow_links(false)
        .max_depth(Some(17))
        .add_custom_ignore_filename(".fdignore")
        .filter_entry(|entry| entry.file_name() != "node_modules")
        .build();
    for item in walker {
        if root.revoked.load(Ordering::SeqCst) || Instant::now() > deadline {
            return Err(Error::Cancelled);
        }
        let entry = item.map_err(|_| Error::Unsupported)?;
        if !entry.file_type().is_some_and(|kind| kind.is_file())
            || !entry.file_name().as_encoded_bytes().ends_with(b".md")
        {
            continue;
        }
        let path = entry
            .path()
            .strip_prefix(&start)
            .map_err(|_| Error::Invalid)?;
        let Some(path) = path.to_str() else { continue };
        bytes += path.len();
        if entries.len() >= 5000 || bytes > 256 * 1024 {
            truncated = true;
            break;
        }
        entries.push(path.to_owned());
    }
    if root.resolve(directory)? != start
        || identity(&root.dir.symlink_metadata(directory)?)? != original
    {
        return Err(Error::Conflict);
    }
    Ok(json!({"entries": entries, "truncated": truncated}))
}

fn version(metadata: &Metadata) -> String {
    format!(
        "{}:{}:{}:{}:{}:{}:{}",
        metadata.dev(),
        metadata.ino(),
        metadata.len(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec()
    )
}

fn read_one(root: &Root, request: &ResourcePath, max_bytes: u64) -> Result<Value> {
    let path = root.path.join(relative(&request.path)?);
    let absolute = path.to_str().ok_or(Error::Invalid)?;
    let directory = root.path.to_str().ok_or(Error::Invalid)?;
    // Even cache hits must successfully open the current, exact file for reading.
    let result = linux::with_file(directory, absolute, true, |file| {
        let stat = |file: &File| file.metadata().map_err(|_| ReadError::ReadFailed);
        let before = stat(file)?;
        if before.len() > max_bytes {
            return Err(ReadError::OutputLimit);
        }
        let current = version(&before);
        let text = if request.version.as_ref() == Some(&current) {
            None
        } else {
            let mut text = String::new();
            file.take(max_bytes + 1)
                .read_to_string(&mut text)
                .map_err(|_| ReadError::ReadFailed)?;
            if text.len() as u64 != before.len() {
                return Err(ReadError::ReadFailed);
            }
            Some(text)
        };
        linux::verify_path(file, Path::new(absolute))?;
        if version(&stat(file)?) != current {
            return Err(ReadError::ReadFailed);
        }
        Ok(json!({"status":"ok", "version":current, "size":before.len(), "text":text}))
    });
    Ok(match result {
        Ok(value) => value,
        Err(ReadError::OutputLimit) => json!({"status":"oversized"}),
        Err(_) => match root.dir.symlink_metadata(&request.path) {
            Err(error) if error.kind() == ErrorKind::NotFound => json!({"status":"missing"}),
            _ => json!({"status":"unreadable"}),
        },
    })
}

pub fn read(root: &Root, paths: &[ResourcePath], max_bytes: u64) -> Result<Value> {
    if paths.len() > 16 || !(1..=256 * 1024).contains(&max_bytes) {
        return Err(Error::Invalid);
    }
    let mut results = Vec::with_capacity(paths.len());
    for request in paths {
        if root.revoked.load(Ordering::SeqCst) {
            return Err(Error::Revoked);
        }
        results.push(read_one(root, request, max_bytes)?);
    }
    root.check()?;
    Ok(Value::Array(results))
}
