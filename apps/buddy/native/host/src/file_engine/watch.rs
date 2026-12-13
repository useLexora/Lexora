use notify::{RecursiveMode, Watcher};
use std::{
    collections::HashMap,
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant, SystemTime},
};

type Changes = Arc<Mutex<Vec<PathBuf>>>;
type Snapshot = HashMap<OsString, (fs::FileType, u64, Option<SystemTime>)>;
type Subscription = (PathBuf, Option<Snapshot>);

pub struct DirectoryWatches {
    changes: Changes,
    native: Option<notify::RecommendedWatcher>,
    polling: Option<mpsc::Sender<Subscription>>,
}

impl DirectoryWatches {
    pub fn new(changes: Changes) -> Self {
        let output = changes.clone();
        let native =
            notify::recommended_watcher(
                move |result: notify::Result<notify::Event>| match result {
                    Ok(event) if matches!(event.kind, notify::EventKind::Access(_)) => (),
                    Ok(event) => record(&output, event.paths),
                    Err(_) => record(&output, [PathBuf::new()]),
                },
            )
            .ok();
        Self {
            changes,
            native,
            polling: None,
        }
    }

    pub fn watch(&mut self, directory: &Path) -> bool {
        if !needs_polling(directory)
            && self.native.as_mut().is_some_and(|watcher| {
                watcher
                    .watch(directory, RecursiveMode::NonRecursive)
                    .is_ok()
            })
        {
            return true;
        }
        let Ok(initial) = snapshot(directory) else {
            return false;
        };
        let sender = self
            .polling
            .get_or_insert_with(|| start_polling(self.changes.clone()));
        sender.send((directory.to_owned(), Some(initial))).is_ok()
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

fn record(changes: &Mutex<Vec<PathBuf>>, paths: impl IntoIterator<Item = PathBuf>) {
    if let Ok(mut pending) = changes.lock() {
        for path in paths {
            if pending.len() >= 256 {
                pending.clear();
                pending.push(PathBuf::new());
                break;
            }
            pending.push(path);
        }
    }
}

fn snapshot(path: &Path) -> io::Result<Snapshot> {
    if !fs::symlink_metadata(path)?.file_type().is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    fs::read_dir(path)?
        .map(|entry| {
            let entry = entry?;
            let metadata = entry.metadata()?;
            Ok((
                entry.file_name(),
                (
                    metadata.file_type(),
                    metadata.len(),
                    metadata.modified().ok(),
                ),
            ))
        })
        .collect()
}

fn start_polling(changes: Changes) -> mpsc::Sender<Subscription> {
    let (send, receive) = mpsc::channel::<Subscription>();
    std::thread::spawn(move || {
        let interval = Duration::from_secs(2);
        let mut next = Instant::now() + interval;
        let mut directories = HashMap::new();
        loop {
            match receive.recv_timeout(next.saturating_duration_since(Instant::now())) {
                Ok((path, Some(initial))) => {
                    directories.insert(path, Some(initial));
                }
                Ok((path, None)) => {
                    directories.remove(&path);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => (),
            }
            if Instant::now() >= next {
                for (path, previous) in &mut directories {
                    let current = snapshot(path).ok();
                    if *previous != current {
                        *previous = current;
                        record(&changes, [path.clone()]);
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
