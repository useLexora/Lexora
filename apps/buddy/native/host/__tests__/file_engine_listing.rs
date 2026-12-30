use super::super::resources::Roots;
use super::*;
use std::{fs, sync::atomic::AtomicBool};

fn register(path: &Path) -> Arc<Root> {
    Roots::default()
        .register(
            "key".to_owned(),
            path.to_str().unwrap().to_owned(),
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap()
}

fn query(path: &str, page: &Value) -> DirectoryVersion {
    DirectoryVersion {
        path: path.to_owned(),
        version: page["version"].as_str().unwrap().to_owned(),
    }
}

fn advance(cache: &mut ListingCache, elapsed: Duration) {
    for item in &mut cache.items {
        item.created -= elapsed;
    }
    if let Some(deadline) = &mut cache.next_window_expiry {
        *deadline -= elapsed;
    }
    cache.expire();
}

#[test]
fn window_capacity_evicts_entries_and_cursors_but_not_directory_stamps() {
    let directory = tempfile::tempdir().unwrap();
    let root = register(directory.path());
    for i in 0..=PAGE {
        fs::write(directory.path().join(format!("entry-{i:03}")), "").unwrap();
    }
    let mut cache = ListingCache::default();
    let oldest = cache.list(root.clone(), "", None, true).unwrap();
    for _ in 0..MAX_WINDOWS {
        cache.list(root.clone(), "", None, true).unwrap();
    }
    assert_eq!(cache.items.len(), MAX_WINDOWS + 1);
    assert_eq!(
        cache
            .items
            .iter()
            .filter(|item| !item.cursors.is_empty())
            .count(),
        MAX_WINDOWS
    );
    assert_eq!(cache.items[0].entries.capacity(), 0);
    assert!(matches!(
        cache.list(root.clone(), "", oldest["nextCursor"].as_str(), true),
        Err(Error::CursorExpired)
    ));
    assert_eq!(
        cache.check(&root, &[query("", &oldest)]).unwrap(),
        json!([true])
    );
}

#[test]
fn expired_pages_keep_checkable_stamps_until_changed_or_absolutely_expired() {
    let directory = tempfile::tempdir().unwrap();
    let root = register(directory.path());
    fs::create_dir(directory.path().join("stable")).unwrap();
    for i in 0..PAGE {
        fs::write(directory.path().join(i.to_string()), "").unwrap();
    }
    let mut cache = ListingCache::default();
    let first = cache.list(root.clone(), "", None, true).unwrap();
    let stable = cache.list(root.clone(), "stable", None, true).unwrap();
    cache.list(root.clone(), "", None, false).unwrap();
    let queries = [query("", &first), query("stable", &stable)];

    advance(&mut cache, Duration::from_secs(61));
    assert!(cache.next_window_expiry.is_none());
    assert_eq!(cache.items.len(), 2); // Legacy pages have no version to retain.
    assert!(
        cache
            .items
            .iter()
            .all(|item| item.entries.capacity() == 0 && item.cursors.is_empty())
    );
    assert!(matches!(
        cache.list(root.clone(), "", first["nextCursor"].as_str(), true),
        Err(Error::CursorExpired)
    ));
    let created = cache.items[1].created;
    assert_eq!(cache.check(&root, &queries).unwrap(), json!([true, true]));
    assert_eq!(cache.items[1].created, created);
    fs::write(directory.path().join("new"), "changed").unwrap();
    assert_eq!(cache.check(&root, &queries).unwrap(), json!([false, true]));

    advance(&mut cache, Duration::from_secs(14 * 60));
    assert!(cache.items.is_empty());
    assert_eq!(cache.check(&root, &queries).unwrap(), json!([false, false]));
}

#[test]
fn lightweight_stamps_still_obey_the_version_limit() {
    let directory = tempfile::tempdir().unwrap();
    let root = register(directory.path());
    let mut cache = ListingCache::default();
    let oldest = cache.list(root.clone(), "", None, true).unwrap();
    for _ in 1..MAX_VERSIONS {
        cache.list(root.clone(), "", None, true).unwrap();
    }
    let newest = cache.list(root.clone(), "", None, true).unwrap();
    assert_eq!(cache.items.len(), MAX_VERSIONS);
    assert_eq!(
        cache
            .check(&root, &[query("", &oldest), query("", &newest)])
            .unwrap(),
        json!([false, true])
    );
}

#[test]
fn unknown_changes_invalidate_the_root_while_a_structural_change_only_invalidates_its_branch() {
    let directory = tempfile::tempdir().unwrap();
    let root = register(directory.path());
    fs::create_dir_all(directory.path().join("a/b/c")).unwrap();
    fs::create_dir(directory.path().join("a/b2")).unwrap();
    let mut cache = ListingCache::default();
    let queries = ["", "a", "a/b", "a/b/c", "a/b2"].map(|path| {
        let page = cache.list(root.clone(), path, None, true).unwrap();
        query(path, &page)
    });
    cache.invalidate(
        &root,
        Some(&[RelativeChange {
            path: "a/b".into(),
            kind: ChangeKind::Structure,
        }]),
    );
    assert_eq!(
        cache.check(&root, &queries).unwrap(),
        json!([true, false, false, false, true])
    );
    cache.invalidate(&root, None);
    assert_eq!(cache.check(&root, &queries).unwrap(), json!(vec![false; 5]));
}
