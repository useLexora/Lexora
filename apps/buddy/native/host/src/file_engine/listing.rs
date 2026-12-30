use super::{
    io::entry_names,
    protocol::{DirectoryVersion, Error, Result},
    resources::{Root, contains, identity, relative},
    watch::{ChangeKind, RelativeChange},
};
#[cfg(unix)]
use cap_std::fs::MetadataExt;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

const PAGE: usize = 250;
const WINDOW: usize = 10_000;
const MAX_WINDOWS: usize = 8;
const MAX_VERSIONS: usize = 512;
const WINDOW_LIFETIME: Duration = Duration::from_secs(60);
// Observers can miss changes and some volumes expose only coarse directory timestamps.
// Neither checking nor paging extends a snapshot's absolute lifetime.
const VERSION_LIFETIME: Duration = Duration::from_secs(15 * 60);

#[derive(PartialEq, Eq)]
struct Stamp {
    identity: String,
    modified: Option<cap_std::time::SystemTime>,
    #[cfg(unix)]
    changed: (i64, i64),
}

impl Stamp {
    fn read(root: &Root, path: &str) -> Result<Self> {
        root.resolve(path)?;
        let directory = root
            .dir
            .open_dir(if path.is_empty() { "." } else { path })?;
        let metadata = directory.dir_metadata()?;
        Ok(Self {
            identity: identity(&metadata)?,
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}

// Keep the sort key first. Do not store the repeated parent path for every entry.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Entry {
    kind: &'static str,
    name: String,
    unavailable: bool,
    identity: Option<String>,
}

fn child(path: &str, name: &str) -> String {
    if path.is_empty() {
        name.to_owned()
    } else {
        format!("{path}/{name}")
    }
}

fn window(root: &Root, path: &str, after: Option<(&str, &str)>) -> Result<(Vec<Entry>, bool)> {
    let directory = Path::new(if path.is_empty() { "." } else { path });
    let mut entries = Vec::new();
    let mut more = false;
    for name in entry_names(root, directory)? {
        let Ok(name) = name?.into_string() else {
            continue;
        };
        let metadata = root.dir.symlink_metadata(child(path, &name)).ok();
        let kind = if metadata.as_ref().is_some_and(|m| m.is_dir()) {
            "directory"
        } else {
            "file"
        };
        if after.is_some_and(|key| (kind, name.as_str()) <= key) {
            continue;
        }
        let available = metadata.filter(|m| m.is_dir() || m.is_file());
        entries.push(Entry {
            kind,
            name,
            unavailable: available.is_none(),
            identity: available.and_then(|m| identity(&m).ok()),
        });
        // Retain only the earliest window, even for a directory that exceeds the cache.
        if entries.len() == WINDOW * 2 {
            entries.select_nth_unstable(WINDOW);
            entries.truncate(WINDOW);
            more = true;
        }
    }
    entries.sort_unstable();
    more |= entries.len() > WINDOW;
    entries.truncate(WINDOW);
    Ok((entries, more))
}

struct Listing {
    root: Arc<Root>,
    path: String,
    stamp: Stamp,
    created: Instant,
    version: Option<String>,
    // Consumers sharing the first page can replay the same cursor within this bounded window.
    cursors: BTreeMap<usize, String>,
    entries: Vec<Entry>,
    more: bool,
}

impl Listing {
    fn matches(&self, root: &Arc<Root>, path: &str) -> bool {
        Arc::ptr_eq(&self.root, root) && self.path == path
    }

    fn release_window(&mut self) {
        self.entries = Vec::new();
        self.cursors.clear();
        self.more = false;
    }

    fn page(&mut self, mut start: usize) -> Result<Value> {
        if start == self.entries.len() && self.more {
            if self.stamp.modified.is_none() || self.stamp != Stamp::read(&self.root, &self.path)? {
                return Err(Error::CursorExpired);
            }
            let after = self
                .entries
                .last()
                .map(|entry| (entry.kind, entry.name.as_str()));
            (self.entries, self.more) = window(&self.root, &self.path, after)?;
            let current = self.cursors.remove(&start).ok_or(Error::CursorExpired)?;
            self.cursors.clear();
            self.cursors.insert(0, current);
            start = 0;
        }
        if self.stamp != Stamp::read(&self.root, &self.path)? {
            return Err(Error::CursorExpired);
        }
        self.root.check_canonical()?;
        let end = (start + PAGE).min(self.entries.len());
        let entries: Vec<_> = self.entries[start..end]
            .iter()
            .map(|entry| {
                json!({
                    "kind":entry.kind, "name":entry.name, "path":child(&self.path, &entry.name),
                    "unavailable":entry.unavailable, "identity":entry.identity,
                })
            })
            .collect();
        let next = if end < self.entries.len() || self.more {
            // A slash cannot occur in a legacy filename, including on a connection downgrade.
            Some(
                self.cursors
                    .entry(end)
                    .or_insert_with(|| {
                        if self.version.is_some() {
                            format!("d/{}", uuid::Uuid::new_v4())
                        } else {
                            self.entries[end - 1].name.clone()
                        }
                    })
                    .as_str(),
            )
        } else {
            if self.cursors.is_empty() || self.version.is_none() {
                self.release_window();
            }
            None
        };
        let mut result = json!({ "entries":entries, "nextCursor":next });
        if let Some(version) = &self.version {
            result["version"] = json!(version);
        }
        Ok(result)
    }
}

#[derive(Default)]
pub struct ListingCache {
    items: VecDeque<Listing>,
    next_window_expiry: Option<Instant>,
}

impl ListingCache {
    pub fn expire(&mut self) {
        let now = Instant::now();
        while self
            .items
            .front()
            .is_some_and(|item| item.created + VERSION_LIFETIME <= now)
        {
            self.items.pop_front();
        }
        // The server calls this on every request. Only walk the queue when a window is due.
        if self
            .next_window_expiry
            .is_none_or(|deadline| deadline > now)
        {
            return;
        }
        self.next_window_expiry = None;
        self.items.retain_mut(|item| {
            if !item.cursors.is_empty() {
                let deadline = item.created + WINDOW_LIFETIME;
                if deadline <= now {
                    item.release_window();
                } else {
                    self.next_window_expiry.get_or_insert(deadline);
                }
            }
            item.version.is_some() || !item.cursors.is_empty()
        });
    }

    fn discard_window(&mut self, index: usize) {
        if self.items[index].version.is_some() {
            self.items[index].release_window();
        } else {
            self.items.remove(index);
        }
    }

    pub fn invalidate(&mut self, root: &Arc<Root>, changes: Option<&[RelativeChange]>) {
        let Some(changes) = changes else {
            self.items.retain(|item| !Arc::ptr_eq(&item.root, root));
            return;
        };
        for change in changes
            .iter()
            .filter(|change| change.kind == ChangeKind::Structure)
        {
            let parent = change.path.rsplit_once('/').map_or("", |(dir, _)| dir);
            self.items.retain(|item| {
                !Arc::ptr_eq(&item.root, root)
                    || (item.path != parent && !contains(&change.path, &item.path))
            });
        }
    }

    pub fn check(&mut self, root: &Arc<Root>, directories: &[DirectoryVersion]) -> Result<Value> {
        if !(1..=128).contains(&directories.len()) {
            return Err(Error::Invalid);
        }
        root.check_canonical()?;
        let mut unchanged = Vec::with_capacity(directories.len());
        for query in directories {
            relative(&query.path)?;
            if query.version.is_empty() || query.version.len() > 256 {
                return Err(Error::Invalid);
            }
            let index = self.items.iter().position(|item| {
                item.matches(root, &query.path) && item.version.as_deref() == Some(&query.version)
            });
            let current = index.is_some_and(|index| {
                let item = &self.items[index];
                item.stamp.modified.is_some()
                    && Stamp::read(root, &query.path).is_ok_and(|stamp| stamp == item.stamp)
                    && item.created.elapsed() < VERSION_LIFETIME
            });
            if !current && let Some(index) = index {
                self.items.remove(index);
            }
            unchanged.push(current);
        }
        root.check_canonical()?;
        Ok(json!(unchanged))
    }

    pub fn list(
        &mut self,
        root: Arc<Root>,
        path: &str,
        cursor: Option<&str>,
        versioned: bool,
    ) -> Result<Value> {
        root.check_canonical()?;
        if let Some(cursor) = cursor {
            let saved = self
                .items
                .iter()
                .enumerate()
                .filter(|(_, item)| {
                    item.matches(&root, path) && item.version.is_some() == versioned
                })
                .find_map(|(index, item)| {
                    item.cursors
                        .iter()
                        .find_map(|(&start, token)| (token == cursor).then_some((index, start)))
                });
            if let Some((index, start)) = saved {
                let result = self.items[index].page(start);
                if result.is_err() {
                    self.items.remove(index);
                } else if self.items[index].created.elapsed() >= WINDOW_LIFETIME {
                    self.discard_window(index);
                } else {
                    return result;
                }
                root.check_canonical()?;
            }
            if versioned {
                return Err(Error::CursorExpired);
            }
        }
        let stamp = Stamp::read(&root, path)?;
        // Older clients may replace a cursor with the last visible filename after filtering.
        let after = cursor
            .filter(|name| !name.is_empty() && !name.contains('/') && relative(name).is_ok())
            .and_then(|name| {
                root.dir
                    .symlink_metadata(child(path, name))
                    .ok()
                    .map(|meta| (if meta.is_dir() { "directory" } else { "file" }, name))
            });
        let (entries, more) = window(&root, path, after)?;
        let mut item = Listing {
            root,
            path: path.to_owned(),
            stamp,
            created: Instant::now(),
            version: versioned.then(|| uuid::Uuid::new_v4().to_string()),
            cursors: BTreeMap::new(),
            entries,
            more,
        };
        let result = item.page(0)?;
        if !item.cursors.is_empty() {
            if let Some((index, _)) = self
                .items
                .iter()
                .enumerate()
                .rev()
                .filter(|(_, saved)| !saved.cursors.is_empty())
                .nth(MAX_WINDOWS - 1)
            {
                self.discard_window(index);
            }
            self.next_window_expiry
                .get_or_insert(item.created + WINDOW_LIFETIME);
        }
        if !item.cursors.is_empty() || versioned {
            if self.items.len() == MAX_VERSIONS {
                self.items.pop_front();
            }
            self.items.push_back(item);
        }
        Ok(result)
    }
}

#[cfg(test)]
#[path = "../../__tests__/file_engine_listing.rs"]
mod tests;
