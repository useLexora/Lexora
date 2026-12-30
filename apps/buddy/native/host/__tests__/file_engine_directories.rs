use super::Engine;
use serde_json::{Value, json};
use std::fs;

fn page(engine: &mut Engine, root: &str, path: &str, cursor: Option<&Value>) -> Value {
    engine.call(json!({"type":"list", "root":root,"path":path,"cursor":cursor,"versioned":true}))
}

#[test]
fn batch_checks_are_bound_to_the_registered_root_and_directory_not_file_contents() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("workspace");
    for dir in ["a", "b"] {
        fs::create_dir_all(path.join(dir)).unwrap();
    }
    fs::write(path.join("a/file"), "old").unwrap();
    let mut engine = Engine::new(&tmp.path().join("journal"));
    engine.register("first", &path);
    engine.register("alias", &path);
    let a = page(&mut engine, "first", "a", None);
    let b = page(&mut engine, "first", "b", None);
    let directories = json!([
        {"path":"a","version":a["result"]["version"]},
        {"path":"b","version":b["result"]["version"]},
        {"path":"b","version":a["result"]["version"]},
        {"path":"missing","version":"unknown"},
    ]);
    let check = |key: &str| json!({"type":"checkDirectories","root":key,"directories":directories});
    fs::write(path.join("a/file"), "new content").unwrap();
    assert_eq!(
        engine.call(check("first"))["result"],
        json!([true, true, false, false])
    );
    assert_eq!(
        engine.call(check("alias"))["result"],
        json!([false, false, false, false])
    );
    fs::rename(path.join("b"), path.join("moved")).unwrap();
    fs::create_dir(path.join("b")).unwrap();
    assert_eq!(
        engine.call(check("first"))["result"],
        json!([true, false, false, false])
    );
    fs::remove_dir_all(path.join("a")).unwrap();
    assert_eq!(
        engine.call(check("first"))["result"],
        json!([false, false, false, false])
    );
    for invalid in [
        json!([]),
        json!([{"path":"../outside","version":"v"}]),
        json!(vec![&directories[0]; 129]),
    ] {
        assert_eq!(
            engine.call(json!({"type":"checkDirectories","root":"first","directories":invalid}))["error"],
            "FILE_INVALID_REQUEST"
        );
    }
    engine.call(json!({"type":"revoke","key":"first"}));
    assert_eq!(
        engine.call(check("first"))["error"],
        "FILE_PERMISSION_REVOKED"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn missed_structure_change_is_detected_even_if_the_directory_mtime_is_restored() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("root");
    fs::create_dir(&path).unwrap();
    let mut engine = Engine::new(&tmp.path().join("journal"));
    engine.register("r", &path); // No watcher: only the directory checks can detect this change.
    let before = page(&mut engine, "r", "", None);
    let directory = fs::File::open(&path).unwrap();
    let modified = directory.metadata().unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(10));
    fs::write(path.join("new"), "content").unwrap();
    directory.set_modified(modified).unwrap();
    assert_eq!(directory.metadata().unwrap().modified().unwrap(), modified);
    let result = engine.call(json!({"type":"checkDirectories","root":"r","directories":[
        {"path":"","version":before["result"]["version"]}
    ]}));
    assert_eq!(result["result"], json!([false]));
}

#[cfg(unix)]
#[test]
fn checks_cannot_reuse_a_link_to_a_moved_root_or_subdirectory() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("root");
    fs::create_dir_all(path.join("src")).unwrap();
    fs::write(path.join("file"), "original").unwrap();
    let mut engine = Engine::new(&tmp.path().join("journal"));
    engine.register("r", &path);
    let directory = page(&mut engine, "r", "src", None);
    let check = json!({"type":"checkDirectories","root":"r","directories":[{"path":"src","version":directory["result"]["version"]}]});
    fs::rename(path.join("src"), path.join("moved")).unwrap();
    symlink(path.join("moved"), path.join("src")).unwrap();
    assert_eq!(engine.call(check.clone())["result"], json!([false]));
    fs::rename(&path, tmp.path().join("private")).unwrap();
    symlink(tmp.path().join("private"), &path).unwrap();
    for command in [
        check,
        json!({"type":"read","root":"r","path":"file"}),
        json!({"type":"list","root":"r","path":"","versioned":true}),
    ] {
        assert_eq!(engine.call(command)["error"], "FILE_PERMISSION_REVOKED");
    }
}

#[test]
fn opaque_pages_can_interleave_but_not_cross_paths_roots_or_changed_snapshots() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("root");
    let mut engine = Engine::new(&tmp.path().join("journal"));
    for dir in ["a", "b"] {
        fs::create_dir_all(path.join(dir)).unwrap();
        for index in 0..501 {
            fs::write(path.join(dir).join(format!("{dir}{index:03}")), "").unwrap();
        }
    }
    engine.register("r", &path);
    engine.register("second", &path);
    let a = page(&mut engine, "r", "a", None);
    let b = page(&mut engine, "r", "b", None);
    let cursor = &a["result"]["nextCursor"];
    assert!(cursor.as_str().unwrap().contains('/'));
    for (key, dir) in [("second", "a"), ("r", "b")] {
        assert_eq!(
            page(&mut engine, key, dir, Some(cursor))["error"],
            "CURSOR_EXPIRED"
        );
    }
    let a_next = page(&mut engine, "r", "a", Some(cursor));
    assert_eq!(a_next["result"]["version"], a["result"]["version"]);
    assert_eq!(a_next["result"]["entries"][0]["name"], "a250");
    assert_eq!(
        page(&mut engine, "r", "a", Some(cursor))["result"],
        a_next["result"]
    );
    let b_next = page(&mut engine, "r", "b", Some(&b["result"]["nextCursor"]));
    assert_eq!(b_next["result"]["entries"][0]["name"], "b250");
    fs::rename(path.join("a/a500"), path.join("a/!first")).unwrap();
    assert_eq!(
        page(&mut engine, "r", "a", Some(&a_next["result"]["nextCursor"]))["error"],
        "CURSOR_EXPIRED"
    );
    let last = page(&mut engine, "r", "b", Some(&b_next["result"]["nextCursor"]));
    assert_eq!(last["result"]["entries"].as_array().unwrap().len(), 1);
    assert_eq!(last["result"]["entries"][0]["name"], "b500");
    assert_eq!(last["result"]["version"], b["result"]["version"]);
    assert_eq!(last["result"]["nextCursor"], Value::Null);
    assert_eq!(
        page(&mut engine, "r", "b", Some(&b["result"]["nextCursor"]))["result"],
        b_next["result"]
    );
    assert_eq!(
        page(&mut engine, "r", "b", Some(&b_next["result"]["nextCursor"]))["result"],
        last["result"]
    );
    assert_eq!(
        page(&mut engine, "r", "a", None)["result"]["entries"][0]["name"],
        "!first"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn cross_root_move_and_an_unrelated_write_publish_only_local_paths() {
    use std::{
        collections::BTreeSet,
        time::{Duration, Instant},
    };
    let tmp = tempfile::tempdir().unwrap();
    let one = tmp.path().join("one");
    let two = tmp.path().join("two");
    for dir in [one.join("a"), one.join("b"), two.clone()] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(one.join("a/source"), "one").unwrap();
    fs::write(one.join("b/other"), "two").unwrap();
    let mut engine = Engine::new(&tmp.path().join("journal"));
    for (key, path) in [("one", &one), ("two", &two)] {
        assert!(
            engine.call(json!({"type":"register","key":key,"path":path,"watch":true}))["result"]
                .is_object()
        );
    }
    let a = page(&mut engine, "one", "a", None);
    let b = page(&mut engine, "one", "b", None);
    fs::rename(one.join("a/source"), two.join("dest")).unwrap();
    fs::write(one.join("b/other"), "new").unwrap();
    let mut received = BTreeSet::new();
    let end = Instant::now() + Duration::from_secs(5);
    while received.len() < 3 {
        let event = engine
            .output
            .recv_timeout(end.saturating_duration_since(Instant::now()))
            .unwrap();
        for detail in event["details"].as_array().unwrap() {
            assert!(event["roots"].as_array().unwrap().contains(&detail["root"]));
            for change in detail["changes"].as_array().unwrap() {
                received.insert(format!(
                    "{}:{}:{}",
                    detail["root"].as_str().unwrap(),
                    change["kind"].as_str().unwrap(),
                    change["path"].as_str().unwrap()
                ));
            }
        }
    }
    assert_eq!(
        received,
        BTreeSet::from([
            "one:structure:a/source".to_owned(),
            "one:content:b/other".to_owned(),
            "two:structure:dest".to_owned()
        ])
    );
    let result = engine.call(json!({"type":"checkDirectories","root":"one","directories":[
        {"path":"a","version":a["result"]["version"]}, {"path":"b","version":b["result"]["version"]}
    ]}));
    assert_eq!(result["result"], json!([false, true]));
}
