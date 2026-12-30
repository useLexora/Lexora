use super::resources::{Root, identity, public_path, relative};
use cap_std::fs::Dir;
use notify::{EventKind, RecursiveMode, Watcher, event::ModifyKind};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Content,
    Structure,
    Unknown,
}

#[derive(serde::Serialize)]
pub struct RelativeChange {
    pub path: String,
    pub kind: ChangeKind,
}

#[derive(Default)]
pub struct Pending(BTreeMap<PathBuf, ChangeKind>);
type Changes = Arc<Mutex<Pending>>;

impl Pending {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn rescan(&self) -> bool {
        self.0.contains_key(Path::new(""))
    }

    fn record(&mut self, path: PathBuf, kind: ChangeKind) {
        if self.rescan() {
            return;
        }
        let path = public_path(path);
        if !path.is_absolute() || (self.0.len() >= 256 && !self.0.contains_key(&path)) {
            self.0.clear();
            self.0.insert(PathBuf::new(), ChangeKind::Unknown);
            return;
        }
        self.0
            .entry(path)
            .and_modify(|current| *current = (*current).max(kind))
            .or_insert(kind);
    }

    fn native(&mut self, event: notify::Event) {
        if event.need_rescan() {
            self.record(PathBuf::new(), ChangeKind::Unknown);
            return;
        }
        let kind = match event.kind {
            EventKind::Access(_) => return,
            EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Modify(ModifyKind::Name(_)) => ChangeKind::Structure,
            EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_)) => ChangeKind::Content,
            // ReadDirectoryChangesW reports FILE_ACTION_MODIFIED without a finer subkind.
            #[cfg(windows)]
            EventKind::Modify(ModifyKind::Any) => ChangeKind::Content,
            _ => ChangeKind::Unknown,
        };
        if event.paths.is_empty() {
            self.record(PathBuf::new(), ChangeKind::Unknown);
        }
        for path in event.paths {
            self.record(path, kind);
        }
    }

    // None means invalidate this entire root. Never forward a name from a moved watch.
    pub fn relative_to(
        &self,
        root: &Root,
        watched: &HashMap<PathBuf, String>,
    ) -> Option<Vec<RelativeChange>> {
        let mut changes = Vec::new();
        let mut checked = HashSet::new();
        for (path, &kind) in &self.0 {
            if path.as_os_str().is_empty()
                || (kind != ChangeKind::Content && root.path.starts_with(path))
            {
                return None;
            }
            let Ok(local) = path.strip_prefix(&root.path) else {
                continue;
            };
            if kind == ChangeKind::Unknown || local.as_os_str().is_empty() {
                return None;
            }
            let local = local.to_str()?.to_owned();
            #[cfg(windows)]
            let local = local.replace('\\', "/");
            relative(&local).ok()?;
            let parent = path.parent()?;
            if checked.insert(parent) {
                let directory = local.rsplit_once('/').map_or("", |(dir, _)| dir);
                root.resolve(directory).ok()?;
                let opened = root
                    .dir
                    .open_dir(if directory.is_empty() { "." } else { directory })
                    .ok()?;
                if identity(&opened.dir_metadata().ok()?).ok()? != *watched.get(parent)? {
                    return None;
                }
            }
            changes.push(RelativeChange { path: local, kind });
        }
        if !changes.is_empty() {
            root.check_canonical().ok()?;
        }
        Some(changes)
    }
}

pub struct DirectoryWatches {
    changes: Changes,
    native: Option<notify::RecommendedWatcher>,
    polling: Option<mpsc::Sender<Subscription>>,
}

impl DirectoryWatches {
    pub fn new(changes: Changes) -> Self {
        let output = changes.clone();
        let native = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
            if let Ok(mut pending) = output.lock() {
                match result {
                    Ok(event) => pending.native(event),
                    Err(_) => pending.record(PathBuf::new(), ChangeKind::Unknown),
                }
            }
        })
        .ok();
        Self {
            changes,
            native,
            polling: None,
        }
    }

    pub fn watch(&mut self, directory: &Path, id: &str) -> bool {
        if !needs_polling(directory)
            && self.native.as_mut().is_some_and(|watcher| {
                watcher
                    .watch(directory, RecursiveMode::NonRecursive)
                    .is_ok()
            })
        {
            return true;
        }
        let Ok(initial) = snapshot(directory, id) else {
            return false;
        };
        let sender = self
            .polling
            .get_or_insert_with(|| start_polling(self.changes.clone()));
        sender
            .send((directory.to_owned(), Some((id.to_owned(), initial))))
            .is_ok()
    }

    pub fn unwatch(&mut self, directory: &Path) {
        if let Some(sender) = &self.polling {
            let _ = sender.send((directory.to_owned(), None));
        }
        if let Some(watcher) = &mut self.native {
            let _ = watcher.unwatch(directory);
        }
    }
}

fn needs_polling(directory: &Path) -> bool {
    #[cfg(windows)]
    return crate::windows_fs::is_wsl_share(directory);
    #[cfg(target_os = "linux")]
    return rustix::fs::statfs(directory).is_ok_and(|fs| fs.f_type == 0x01021997); // V9FS_MAGIC (WSL DrvFs)
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = directory;
        false
    }
}

#[derive(PartialEq, Eq)]
struct ObservedEntry {
    kind: cap_std::fs::FileType,
    identity: Option<String>,
    len: u64,
    modified: Option<cap_std::time::SystemTime>,
    #[cfg(unix)]
    changed: (i64, i64),
}

type Snapshot = HashMap<OsString, ObservedEntry>;
type Subscription = (PathBuf, Option<(String, Snapshot)>);

fn snapshot(path: &Path, id: &str) -> io::Result<Snapshot> {
    #[cfg(unix)]
    use cap_std::fs::MetadataExt;
    if !fs::symlink_metadata(path)?.file_type().is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    let directory = Dir::open_ambient_dir(path, cap_std::ambient_authority())?;
    if identity(&directory.dir_metadata()?).ok().as_deref() != Some(id) {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    fs::read_dir(path)?
        .map(|entry| {
            let name = entry?.file_name();
            let metadata = directory.symlink_metadata(&name)?;
            Ok((
                name,
                ObservedEntry {
                    kind: metadata.file_type(),
                    identity: identity(&metadata).ok(),
                    len: metadata.len(),
                    modified: metadata.modified().ok(),
                    #[cfg(unix)]
                    changed: (metadata.ctime(), metadata.ctime_nsec()),
                },
            ))
        })
        .collect()
}

fn compare(path: &Path, previous: &Snapshot, current: &Snapshot, pending: &mut Pending) {
    for name in previous.keys().filter(|key| !current.contains_key(*key)) {
        pending.record(path.join(name), ChangeKind::Structure);
    }
    for (name, entry) in current {
        let kind = match previous.get(name) {
            Some(old) if old == entry => continue,
            Some(old)
                if old.kind == entry.kind
                    && old.identity.is_some()
                    && old.identity == entry.identity =>
            {
                if entry.kind.is_dir() {
                    continue;
                }
                ChangeKind::Content
            }
            _ => ChangeKind::Structure,
        };
        pending.record(path.join(name), kind);
    }
}

fn start_polling(changes: Changes) -> mpsc::Sender<Subscription> {
    let (send, receive) = mpsc::channel::<Subscription>();
    std::thread::spawn(move || {
        let interval = Duration::from_secs(2);
        let mut next = Instant::now() + interval;
        let mut directories = HashMap::new();
        loop {
            match receive.recv_timeout(next.saturating_duration_since(Instant::now())) {
                Ok((path, Some((id, initial)))) => {
                    directories.insert(path, (id, Some(initial)));
                }
                Ok((path, None)) => {
                    directories.remove(&path);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => (),
            }
            if Instant::now() >= next {
                for (path, (id, previous)) in &mut directories {
                    let current = snapshot(path, id).ok();
                    let mut delta = Pending::default();
                    match (&*previous, &current) {
                        (Some(before), Some(after)) => compare(path, before, after, &mut delta),
                        (None, None) => (),
                        _ => delta.record(path.clone(), ChangeKind::Unknown),
                    }
                    *previous = current;
                    if !delta.is_empty()
                        && let Ok(mut pending) = changes.lock()
                    {
                        for (path, kind) in delta.0 {
                            pending.record(path, kind);
                        }
                    }
                }
                next = Instant::now() + interval;
            }
        }
    });
    send
}

#[cfg(test)]
#[path = "../../__tests__/file_engine_watch.rs"]
mod tests;
