use super::*;

#[test]
fn external_change_is_reported_when_native_watches_are_unavailable() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_owned();
    let changes = Arc::new(Mutex::new(Vec::new()));
    let mut watcher = DirectoryWatches {
        changes: changes.clone(),
        native: None,
        polling: None,
    };
    assert!(watcher.watch(&path));
    fs::write(path.join("external.txt"), "changed").unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    while !changes.lock().unwrap().contains(&path) {
        assert!(
            Instant::now() < deadline,
            "no change for the subscribed directory"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}
