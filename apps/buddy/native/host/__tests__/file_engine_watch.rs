use super::super::resources::Roots;
use super::*;
use notify::{
    Event,
    event::{AccessKind, DataChange, Flag, RenameMode},
};
use std::sync::atomic::AtomicBool;

fn directory_identity(path: &Path) -> String {
    let dir = Dir::open_ambient_dir(path, cap_std::ambient_authority()).unwrap();
    identity(&dir.dir_metadata().unwrap()).unwrap()
}

#[test]
fn rescan_unknown_and_overflow_never_emit_partial_changes() {
    let directory = tempfile::tempdir().unwrap();
    let mut roots = Roots::default();
    let root = roots
        .register(
            "root".to_owned(),
            directory.path().to_str().unwrap().to_owned(),
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
    let watched = HashMap::from([(root.path.clone(), root.identity.clone())]);
    let src = root.path.join("src");
    let dst = root.path.join("dest");
    let mut pending = Pending::default();
    pending.native(Event::new(EventKind::Access(AccessKind::Any)).add_path(src.clone()));
    assert!(pending.is_empty());
    for _ in 0..300 {
        pending.native(
            Event::new(EventKind::Modify(ModifyKind::Data(DataChange::Content)))
                .add_path(src.clone()),
        );
    }
    assert_eq!(
        pending.relative_to(&root, &watched).unwrap()[0].kind,
        ChangeKind::Content
    );
    pending.native(
        Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
            .add_path(src.clone())
            .add_path(dst.clone()),
    );
    let changes = pending.relative_to(&root, &watched).unwrap();
    assert_eq!(
        changes
            .iter()
            .map(|change| (&*change.path, change.kind))
            .collect::<Vec<_>>(),
        [
            ("dest", ChangeKind::Structure),
            ("src", ChangeKind::Structure)
        ]
    );
    pending.native(Event::new(EventKind::Any).add_path(dst));
    assert!(pending.relative_to(&root, &watched).is_none());
    let mut pending = Pending::default();
    pending.native(Event::new(EventKind::Access(AccessKind::Any)).set_flag(Flag::Rescan));
    pending.record(src, ChangeKind::Content);
    assert!(pending.relative_to(&root, &watched).is_none());
    let mut overflow = Pending::default();
    for i in 0..300 {
        overflow.record(root.path.join(i.to_string()), ChangeKind::Content);
    }
    assert!(overflow.relative_to(&root, &watched).is_none());
    assert_eq!(overflow.0.len(), 1);
}

#[test]
fn polling_separates_content_from_names_and_rejects_replaced_directories() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("root");
    fs::create_dir(&path).unwrap();
    let id = directory_identity(&path);
    fs::write(path.join("text"), "one").unwrap();
    fs::write(path.join("old"), "two").unwrap();
    let before = snapshot(&path, &id).unwrap();
    fs::write(path.join("text"), "updated").unwrap();
    fs::rename(path.join("old"), path.join("new")).unwrap();
    let mut pending = Pending::default();
    compare(&path, &before, &snapshot(&path, &id).unwrap(), &mut pending);
    assert_eq!(
        pending.0,
        BTreeMap::from([
            (path.join("text"), ChangeKind::Content),
            (path.join("old"), ChangeKind::Structure),
            (path.join("new"), ChangeKind::Structure)
        ])
    );
    fs::rename(&path, directory.path().join("original")).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(snapshot(&path, &id).is_err());
}

#[cfg(unix)]
#[test]
fn moved_watch_cannot_leak_names_from_the_former_directory() {
    let directory = tempfile::tempdir().unwrap();
    let mut roots = Roots::default();
    let root = roots
        .register(
            "root".to_owned(),
            directory.path().join(".").to_str().unwrap().to_owned(),
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
    let path = root.path.join("sub");
    fs::create_dir(&path).unwrap();
    let watched = HashMap::from([(path.clone(), directory_identity(&path))]);
    let mut pending = Pending::default();
    pending.record(path.join("hidden"), ChangeKind::Content);
    fs::rename(&path, root.path.join("moved")).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(pending.relative_to(&root, &watched).is_none());
}

#[test]
fn external_change_is_reported_when_native_watches_are_unavailable() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_owned();
    let changes = Arc::new(Mutex::new(Pending::default()));
    let mut watcher = DirectoryWatches {
        changes: changes.clone(),
        native: None,
        polling: None,
    };
    assert!(watcher.watch(&path, &directory_identity(&path)));
    fs::write(path.join("external.txt"), "changed").unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    while changes.lock().unwrap().0.get(&path.join("external.txt")) != Some(&ChangeKind::Structure)
    {
        assert!(
            Instant::now() < deadline,
            "no change for the subscribed directory"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}
