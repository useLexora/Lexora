use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    time::Duration,
};

#[cfg(windows)]
static WINDOWS_ENGINE: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct Engine {
    child: Child,
    input: ChildStdin,
    output: Receiver<Value>,
    sequence: u64,
    #[cfg(windows)]
    _windows_instance: std::sync::MutexGuard<'static, ()>,
}
impl Engine {
    fn new(journal: &Path) -> Self {
        Self::with_search_path(journal, None)
    }
    fn with_search_path(journal: &Path, path: Option<&Path>) -> Self {
        #[cfg(windows)]
        let windows_instance = WINDOWS_ENGINE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut command = Command::new(env!("CARGO_BIN_EXE_lexora-buddy-file-reader"));
        if let Some(path) = path {
            command.env("PATH", path);
        }
        let mut child = command
            .args(["--serve", journal.to_str().unwrap()])
            .env(
                "XDG_DATA_HOME",
                journal.parent().unwrap().join("trash-data"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (sender, output) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if sender.send(serde_json::from_str(&line).unwrap()).is_err() {
                    break;
                }
            }
        });
        let engine = Self {
            child,
            input,
            output,
            sequence: 0,
            #[cfg(windows)]
            _windows_instance: windows_instance,
        };
        let ready = engine
            .output
            .recv_timeout(Duration::from_secs(10))
            .expect("File engine did not become ready");
        assert_eq!(ready["event"], "ready");
        assert_eq!(ready["version"], 2);
        let extensions = ready["extensions"].as_array().unwrap();
        assert!(extensions.iter().any(|key| key == "search"));
        assert!(extensions.iter().any(|key| key == "repository"));
        engine
    }
    fn send(&mut self, command: Value) -> u64 {
        self.sequence += 1;
        writeln!(
            self.input,
            "{}",
            json!({"id":self.sequence,"command":command})
        )
        .unwrap();
        self.sequence
    }
    fn response(&self, id: u64) -> Value {
        loop {
            let value = self
                .output
                .recv_timeout(Duration::from_secs(10))
                .unwrap_or_else(|error| panic!("File engine response {id} failed: {error}"));
            if value["id"] == id {
                return value;
            }
            assert!(value.get("event").is_some(), "Unexpected response: {value}");
        }
    }
    fn call(&mut self, command: Value) -> Value {
        let id = self.send(command);
        self.response(id)
    }
    fn register(&mut self, key: &str, path: &Path) {
        assert!(
            self.call(json!({"type":"register","key":key,"path":path}))
                .get("result")
                .is_some()
        );
    }
    fn mutate(&mut self, id: &str, root: &str, path: &str, action: Value) -> Value {
        self.call(json!({"type":"mutate","request":{"operationId":id,"root":root,"path":path,"action":action}}))
    }
}
impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[test]
fn search_combines_filters_and_returns_exact_utf16_edits() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir_all(root.join("src/sub")).unwrap();
    std::fs::write(root.join(".gitignore"), "ignored.ts\n").unwrap();
    std::fs::write(root.join("src/.ignore"), "sub/\n").unwrap();
    std::fs::write(root.join("src/demo.ts"), "💡\r\n中 API5 api7 otherapi6").unwrap();
    for path in ["ignored.ts", "src/sub/a.js", "src/a.test.ts", "src/demo.md"] {
        std::fs::write(root.join(path), "api9").unwrap();
    }
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("workspace", &root);
    let mut request = json!({
        "type":"search", "root":"workspace",
        "options":{"session":"viewer","query":r"api(\d)", "regexp":true,"caseSensitive":false,
                   "wholeWord":true, "names":false, "include":"*.{ts,js}", "exclude":"*.test.ts",
                   "replacement":"server$1","preserveCase":true,"excluded":[]}
    });
    let response = engine.call(request.clone());
    let hits = response["result"]["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["path"], "src/demo.ts");
    assert_eq!(hits[0]["edit"]["start"], 6);
    assert_eq!(hits[0]["edit"]["text"], "SERVER5");
    assert_eq!(hits[1]["edit"]["start"], 11);
    assert_eq!(hits[1]["column"], 8);
    assert_eq!(hits[1]["edit"]["text"], "server7");
    request["options"]["disregardIgnore"] = json!(true);
    assert_eq!(
        engine.call(request.clone())["result"]["hits"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    request["options"]["paths"] = json!(["src/sub/a.js"]);
    let filtered = engine.call(request);
    assert_eq!(filtered["result"]["hits"].as_array().unwrap().len(), 1);
    assert_eq!(filtered["result"]["hits"][0]["path"], "src/sub/a.js");
}

#[test]
fn directory_search_limits_scope_and_reports_utf16_positions() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    let excluded = root.join("private");
    std::fs::create_dir_all(&excluded).unwrap();
    std::fs::write(excluded.join("secret.txt"), "needle").unwrap();
    std::fs::write(root.join("binary"), b"needle\0").unwrap();
    std::fs::write(root.join("notes.txt"), "First\n💡中文NEEDLE").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&excluded, root.join("shortcut")).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("workspace", &root);
    let search = |query: &str, names: bool, regexp: bool| {
        json!({
            "type": "search", "root": "workspace", "options": {
                "session": "viewer", "query":query, "names": names, "regexp":regexp, "caseSensitive":false,
                "excluded": [excluded]
            }
        })
    };
    let result = engine.call(search("needle", false, false));
    assert_eq!(
        result["result"]["hits"],
        json!([{
            "path":"notes.txt","line":2,"column":5,"length":6,"offset":4,"text":"💡中文NEEDLE"
        }])
    );
    #[cfg(unix)]
    {
        let mut aliased = search("needle", false, false);
        aliased["options"]["excluded"] = json!([root.join("shortcut")]);
        let via_alias = engine.call(aliased);
        assert_eq!(via_alias["result"]["hits"], result["result"]["hits"]);
    }
    let paths = engine.call(search(r"\.txt$", true, true));
    assert_eq!(paths["result"]["hits"], json!([{"path":"notes.txt"}]));
    assert_eq!(
        engine.call(search("[", false, true))["result"]["invalid"],
        true
    );
    engine.call(json!({"type":"revoke","key":"workspace"}));
    assert_eq!(
        engine.call(search("needle", false, false))["error"],
        "FILE_PERMISSION_REVOKED"
    );
}

#[test]
fn directory_pages_do_not_cross_roots_or_reuse_a_stale_first_page() {
    let directory = tempfile::tempdir().unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    for key in ["first", "other"] {
        let path = directory.path().join(key);
        std::fs::create_dir(&path).unwrap();
        for index in 0..250 {
            std::fs::write(path.join(format!("{index:03}")), "").unwrap();
        }
        std::fs::write(path.join(key), "").unwrap();
        engine.register(key, &path);
    }
    let first = engine.call(json!({"type":"list","root":"first","path":""}));
    let cursor = &first["result"]["nextCursor"];
    assert_eq!(cursor, "249");
    let other = engine.call(json!({"type":"list","root":"other","path":"","cursor":cursor}));
    assert_eq!(other["result"]["entries"][0]["name"], "other");
    engine.call(json!({"type":"list","root":"first","path":""}));
    std::fs::write(directory.path().join("first/!new"), "").unwrap();
    let refreshed = engine.call(json!({"type":"list","root":"first","path":""}));
    assert_eq!(refreshed["result"]["entries"][0]["name"], "!new");
}

fn init_project(path: &Path) {
    let status = Command::new("git")
        .args(["init", "--quiet", "--initial-branch=main", "--template="])
        .arg(path)
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(target_os = "linux")]
#[test]
fn missing_git_is_distinct_from_an_empty_directory_and_refresh_finds_new_installs() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("project");
    let bin = directory.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    std::fs::create_dir(&root).unwrap();
    let mut engine = Engine::with_search_path(&directory.path().join("journal"), Some(&bin));
    engine.register("project", &root);
    let query = json!({"type":"repository","root":"project","history":false});
    assert_eq!(engine.call(query.clone())["result"], "git_missing");
    assert_eq!(
        engine.call(json!({"type":"gitProgram"}))["result"],
        Value::Null
    );
    let git = std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|dir| dir.join("git"))
        .find(|file| file.is_file())
        .unwrap();
    let manual = engine.call(json!({"type":"gitProgram","executable":git}));
    assert!(
        manual["result"]["version"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    std::os::unix::fs::symlink(git, bin.join("git")).unwrap();
    assert_eq!(
        engine.call(json!({"type":"gitProgram"}))["result"]["version"],
        manual["result"]["version"]
    );
    let invalid = directory.path().join("git");
    std::os::unix::fs::symlink("/bin/false", &invalid).unwrap();
    assert_eq!(
        engine.call(json!({"type":"gitProgram","executable":invalid}))["result"],
        Value::Null
    );
    let empty = engine.call(query.clone());
    assert!(empty.get("error").is_none());
    assert_eq!(empty["result"], Value::Null);
    init_project(&root);
    std::fs::write(root.join("new file.md"), "test").unwrap();
    let mut custom = query.clone();
    custom["executable"] = json!(directory.path().join("removed/git"));
    assert_eq!(engine.call(custom)["result"], "git_invalid");
    assert_eq!(
        engine.call(query)["result"]["changes"],
        json!([{"path":"new file.md","index":"","working":"?"}])
    );
}

#[test]
fn changes_are_literal_and_commit_only_the_reviewed_index() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("project");
    init_project(&root);
    let git = |args: &[&str]| {
        let result = Command::new("git")
            .current_dir(&root)
            .args(args)
            .output()
            .unwrap();
        assert!(result.status.success());
        String::from_utf8(result.stdout).unwrap()
    };
    git(&["config", "user.name", "Fixture"]);
    git(&["config", "user.email", "fixture@example.test"]);
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("project", &root);
    let query = json!({"type":"repository","root":"project","history":false});
    let edit = |stamp: &Value, action: Value| json!({"type":"repositoryAction","root":"project","action":action,"stamp":stamp});
    let path = "-new [x].txt";
    let file = root.join(path);
    let diff =
        |group: &str| json!({"type":"repositoryDiff","root":"project","path":path,"group":group});
    std::fs::write(&file, "first").unwrap();
    std::fs::write(root.join("-new x.txt"), "not selected").unwrap();
    assert_eq!(
        engine.call(diff("working"))["result"],
        json!({"before":"","after":"first"})
    );
    assert_eq!(engine.call(diff("index"))["result"], "clean");
    assert!(engine.call(json!({"type":"repositoryDiff","root":"project","path":"../outside","group":"working"})).get("error").is_some());
    let stage = json!({"kind":"stage","path":path});
    let unstage = json!({"kind":"unstage","path":path});
    let discard = json!({"kind":"discard","path":path});
    let commit = json!({"kind":"commit","message":"Create file\n\nbody"});
    let mut stamp = engine.call(query.clone())["result"]["stamp"].clone();
    assert!(
        engine
            .call(edit(&stamp, discard.clone()))
            .get("error")
            .is_some()
    );
    assert!(
        engine
            .call(edit(&stamp, json!({"kind":"stage","path":"../other"})))
            .get("error")
            .is_some()
    );
    assert_eq!(engine.call(edit(&stamp, stage.clone()))["result"], "ok");
    assert_eq!(git(&["ls-files"]), format!("{path}\n"));
    stamp = engine.call(query.clone())["result"]["stamp"].clone();
    assert_eq!(engine.call(edit(&stamp, unstage.clone()))["result"], "ok");
    assert_eq!(git(&["ls-files"]), "");
    stamp = engine.call(query.clone())["result"]["stamp"].clone();
    assert_eq!(engine.call(edit(&stamp, stage.clone()))["result"], "ok");
    std::fs::write(&file, "second").unwrap();
    stamp = engine.call(query.clone())["result"]["stamp"].clone();
    git(&["config", "commit.gpgSign", "true"]);
    assert_eq!(
        engine.call(edit(&stamp, commit.clone()))["result"],
        "policy"
    );
    git(&["config", "commit.gpgSign", "false"]);
    assert_eq!(engine.call(edit(&stamp, commit.clone()))["result"], "ok");
    assert_eq!(git(&["show", &format!("HEAD:{path}")]), "first");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "second");
    stamp = engine.call(query.clone())["result"]["stamp"].clone();
    assert_eq!(engine.call(edit(&stamp, stage))["result"], "ok");
    std::fs::write(&file, "third").unwrap();
    assert_eq!(
        engine.call(diff("working"))["result"],
        json!({"before":"second","after":"third"})
    );
    assert_eq!(
        engine.call(diff("index"))["result"],
        json!({"before":"first","after":"second"})
    );
    let stale = engine.call(query.clone())["result"]["stamp"].clone();
    std::fs::write(&file, "updated externally").unwrap();
    assert_eq!(
        engine.call(edit(&stale, discard.clone()))["result"],
        "stale"
    );
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "updated externally"
    );
    stamp = engine.call(query.clone())["result"]["stamp"].clone();
    assert_eq!(engine.call(edit(&stamp, discard))["result"], "ok");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "second");
    stamp = engine.call(query.clone())["result"]["stamp"].clone();
    git(&["add", "--", "-new x.txt"]);
    assert_eq!(engine.call(edit(&stamp, commit))["result"], "stale");
    assert_eq!(git(&["rev-list", "--count", "HEAD"]).trim(), "1");
    stamp = engine.call(query)["result"]["stamp"].clone();
    assert_eq!(engine.call(edit(&stamp, unstage))["result"], "ok");
    assert_eq!(
        git(&["diff", "--cached", "--name-only"]).trim(),
        "-new x.txt"
    );
    std::fs::write(&file, b"ab\0cd").unwrap();
    assert_eq!(engine.call(diff("working"))["result"], "binary");
    std::fs::write(&file, vec![b'x'; 2 * 1024 * 1024 + 1]).unwrap();
    assert_eq!(engine.call(diff("working"))["result"], "large");
    std::fs::remove_file(&file).unwrap();
    assert_eq!(
        engine.call(diff("working"))["result"],
        json!({"before":"first","after":""})
    );
    git(&["add", "--", path]);
    assert_eq!(
        engine.call(diff("index"))["result"],
        json!({"before":"first","after":""})
    );
    assert_eq!(engine.call(diff("working"))["result"], "clean");
}

#[test]
fn graph_bounds_history_and_orders_children_before_newer_parents() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("project");
    init_project(&path);
    let mut import = Command::new("git")
        .current_dir(&path)
        .args(["fast-import", "--quiet"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = import.stdin.take().unwrap();
    for index in 0..210 {
        writeln!(input, "commit refs/heads/main\nmark :{}\ncommitter Fixture <fixture@example.test> {} +0000\ndata {}\n{index}\n",
            index + 1, 1700000000 - index, index.to_string().len()).unwrap();
    }
    writeln!(input, "reset refs/heads/alternate\nfrom :206\n").unwrap();
    drop(input);
    assert!(import.wait().unwrap().success());
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("project", &path);
    let response = engine.call(json!({"type":"repository","root":"project","history":true}));
    let result = &response["result"];
    assert_eq!(result["limited"], true);
    let commits = result["commits"].as_array().unwrap();
    assert_eq!(commits.len(), 200);
    assert_eq!(commits[0]["summary"], "209");
    assert_eq!(commits[4]["labels"][0], "alternate");
    assert!(
        commits
            .windows(2)
            .all(|pair| pair[0]["parents"][0] == pair[1]["id"])
    );
}

#[test]
fn repository_snapshot_does_not_follow_a_parent_or_redirected_git_directory() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    let child = root.join("nested");
    init_project(&root);
    std::fs::create_dir(&child).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("nested", &child);
    let query = json!({"type":"repository","root":"nested","history":true});
    assert_eq!(engine.call(query.clone())["result"], Value::Null);
    std::fs::write(child.join(".git"), "gitdir: ../.git").unwrap();
    assert_eq!(engine.call(query)["error"], "FILE_UNSUPPORTED");
    engine.register("project", &root);
    let config = root.join(".git/config");
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(config)
        .unwrap();
    writeln!(file, "[filter \"custom\"]\n    clean = local-program").unwrap();
    assert_eq!(
        engine.call(json!({"type":"repository","root":"project","history":false}))["error"],
        "FILE_UNSUPPORTED"
    );
}

#[test]
fn read_distinguishes_missing_targets_from_revoked_roots_and_recovers() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    let parent = root.join("nested");
    std::fs::create_dir(&root).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);

    for path in ["note.md", "nested/note.md"] {
        assert_eq!(
            engine.call(json!({"type":"read","root":"root","path":path}))["error"],
            "FILE_NOT_FOUND"
        );
    }
    assert_eq!(
        engine.call(json!({"type":"list","root":"root","path":"nested"}))["error"],
        "FILE_IO_FAILED"
    );

    std::fs::create_dir(&parent).unwrap();
    std::fs::write(parent.join("note.md"), "original").unwrap();
    let original = engine.call(json!({"type":"read","root":"root","path":"nested/note.md"}));
    assert_eq!(original["result"]["text"], "original");
    std::fs::remove_file(parent.join("note.md")).unwrap();
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"nested/note.md"}))["error"],
        "FILE_NOT_FOUND"
    );
    std::fs::remove_dir(&parent).unwrap();
    std::fs::write(&parent, "not a directory").unwrap();
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"nested/note.md"}))["error"],
        "FILE_NOT_FOUND"
    );
    assert_eq!(
        engine.call(json!({"type":"acquire","leaseId":id(),"external":false,"claims":[{"root":"root","path":"nested/note.md","subtree":false}]}))["error"],
        "FILE_IO_FAILED"
    );

    std::fs::remove_file(&parent).unwrap();
    std::fs::create_dir(&parent).unwrap();
    std::fs::write(parent.join("note.md"), "restored").unwrap();
    let restored = engine.call(json!({"type":"read","root":"root","path":"nested/note.md"}));
    assert_eq!(restored["result"]["text"], "restored");
    assert_ne!(restored["result"]["etag"], original["result"]["etag"]);

    engine.call(json!({"type":"revoke","key":"root"}));
    for key in ["root", "unknown"] {
        assert_eq!(
            engine.call(json!({"type":"read","root":key,"path":"missing.md"}))["error"],
            "FILE_PERMISSION_REVOKED"
        );
    }
}

#[cfg(unix)]
#[test]
fn read_does_not_classify_unavailable_or_replaced_roots_as_missing_targets() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    let offline = directory.path().join("offline");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("note.md"), "retained").unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);

    std::fs::rename(&root, &offline).unwrap();
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"note.md"}))["error"],
        "FILE_IO_FAILED"
    );
    std::fs::write(&root, "not a root directory").unwrap();
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"note.md"}))["error"],
        "FILE_IO_FAILED"
    );
    std::fs::remove_file(&root).unwrap();
    std::fs::rename(&offline, &root).unwrap();
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"note.md"}))["result"]["text"],
        "retained"
    );

    std::fs::rename(&root, &offline).unwrap();
    std::fs::create_dir(&root).unwrap();
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"missing.md"}))["error"],
        "FILE_PERMISSION_REVOKED"
    );
}

#[cfg(unix)]
#[test]
fn read_preserves_permission_errors_for_files_and_inaccessible_parents() {
    use std::os::unix::fs::PermissionsExt;

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir_all(root.join("private")).unwrap();
    std::fs::write(root.join("note.md"), "private").unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);

    for (restricted, target) in [("note.md", "note.md"), ("private", "private/missing.md")] {
        let path = root.join(restricted);
        let permissions = std::fs::metadata(&path).unwrap().permissions();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o0)).unwrap();
        let response = engine.call(json!({"type":"read","root":"root","path":target}));
        std::fs::set_permissions(&path, permissions).unwrap();
        assert_eq!(response["error"], "FILE_IO_FAILED");
    }
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"note.md"}))["result"]["text"],
        "private"
    );
}

#[test]
fn journal_deduplicates_mutations_and_never_overwrites_a_destination() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir(&root).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("space", &root);
    let operation = id();
    let first = engine.mutate(
        &operation,
        "space",
        "note.md",
        json!({"kind":"write","text":"original"}),
    );
    assert_eq!(first["result"]["status"], "applied");
    std::fs::write(root.join("note.md"), "external").unwrap();
    assert_eq!(
        engine.mutate(
            &operation,
            "space",
            "note.md",
            json!({"kind":"write","text":"original"})
        )["result"],
        first["result"]
    );
    assert_eq!(
        std::fs::read_to_string(root.join("note.md")).unwrap(),
        "external"
    );
    assert_eq!(
        engine.mutate(
            &operation,
            "space",
            "note.md",
            json!({"kind":"write","text":"different"})
        )["error"],
        "FILE_OPERATION_ID_CONFLICT"
    );
    std::fs::write(root.join("occupied.md"), "retained").unwrap();
    let rename = engine.mutate(
        &id(),
        "space",
        "note.md",
        json!({"kind":"rename","destination":"occupied.md"}),
    );
    assert_ne!(rename["result"]["status"], "applied");
    assert_eq!(
        std::fs::read_to_string(root.join("occupied.md")).unwrap(),
        "retained"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("note.md")).unwrap(),
        "external"
    );
}

#[test]
fn existing_file_save_commits_and_rejects_stale_content() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("note.md"), "original").unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("space", &root);
    let first = engine.mutate(
        &id(),
        "space",
        "note.md",
        json!({"kind":"write","text":"saved"}),
    );
    assert_eq!(first["result"]["status"], "applied", "{first}");
    assert_eq!(
        std::fs::read_to_string(root.join("note.md")).unwrap(),
        "saved"
    );
    let expected = &first["result"]["receipt"]["etag"];
    let second = engine.mutate(
        &id(),
        "space",
        "note.md",
        json!({"kind":"write","text":"updated","expected":expected}),
    );
    assert_eq!(second["result"]["status"], "applied", "{second}");
    let stale = engine.mutate(
        &id(),
        "space",
        "note.md",
        json!({"kind":"write","text":"stale","expected":expected}),
    );
    assert_eq!(stale["error"], "FILE_CONFLICT", "{stale}");
    assert_eq!(
        std::fs::read_to_string(root.join("note.md")).unwrap(),
        "updated"
    );
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
}

#[test]
fn shared_roots_and_hardlinks_share_the_same_resource_lease() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("a"), "content").unwrap();
    std::fs::hard_link(root.join("a"), root.join("alias")).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("one", &root);
    engine.register("two", &root);
    let lease = id();
    assert_eq!(engine.call(json!({"type":"acquire","leaseId":lease,"external":false,"claims":[{"root":"one","path":"a","subtree":false}]}))["result"], Value::Null);
    let queued = engine.send(json!({"type":"mutate","request":{"operationId":id(),"root":"two","path":"alias","action":{"kind":"rename","destination":"moved"}}}));
    let release = engine.send(json!({"type":"release","leaseId":lease,"hazard":false}));
    assert_eq!(engine.response(release)["result"], Value::Null);
    assert_eq!(engine.response(queued)["result"]["status"], "applied");
    assert!(root.join("a").exists());
    assert!(!root.join("alias").exists());
    assert!(root.join("moved").exists());
}

#[test]
fn acknowledging_an_interrupted_operation_preserves_later_file_changes() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir(&root).unwrap();
    let journal = directory.path().join("journal");
    let operation = id();
    let mut engine = Engine::new(&journal);
    engine.register("root", &root);
    let mut record =
        engine.mutate(&operation, "root", "a", json!({"kind":"createFile"}))["result"].clone();
    assert_eq!(record["status"], "applied");
    drop(engine);
    let db = rusqlite::Connection::open(journal.join("operations.sqlite")).unwrap();
    record["status"] = json!("executing");
    db.execute(
        "UPDATE operations SET record=?,status=? WHERE id=?",
        rusqlite::params![record.to_string(), "\"executing\"", operation],
    )
    .unwrap();
    drop(db);
    std::fs::rename(root.join("a"), root.join("b")).unwrap();

    let mut engine = Engine::new(&journal);
    engine.register("root", &root);
    assert_eq!(
        engine.call(json!({"type":"acknowledge","root":"root","operationId":operation}))["result"]
            ["status"],
        "acknowledged"
    );
    assert!(!root.join("a").exists());
    assert!(root.join("b").exists());
}

#[cfg(unix)]
#[test]
fn capabilities_reject_symlink_escape_and_revoked_roots() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(directory.path().join("outside"), "private").unwrap();
    std::os::unix::fs::symlink(directory.path(), root.join("escape")).unwrap();
    std::fs::create_dir(root.join("inside")).unwrap();
    std::fs::write(root.join("inside/local"), "retained").unwrap();
    std::os::unix::fs::symlink(root.join("inside"), root.join("alias")).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);
    for path in [
        "alias/local",
        "alias/missing",
        "escape/outside",
        "escape/missing",
    ] {
        assert_eq!(
            engine.call(json!({"type":"read","root":"root","path":path}))["error"],
            "FILE_UNSUPPORTED"
        );
    }
    assert_eq!(
        engine.call(json!({"type":"read","root":"root","path":"../missing"}))["error"],
        "FILE_INVALID_REQUEST"
    );
    assert!(
        engine
            .mutate(&id(), "root", "alias/local", json!({"kind":"trash"}))
            .get("error")
            .is_some()
    );
    assert_eq!(
        std::fs::read(root.join("inside/local")).unwrap(),
        b"retained"
    );
    let result = engine.mutate(
        &id(),
        "root",
        "escape/outside",
        json!({"kind":"write","text":"wrong"}),
    );
    assert!(result.get("error").is_some());
    assert_eq!(
        std::fs::read_to_string(directory.path().join("outside")).unwrap(),
        "private"
    );
    engine.call(json!({"type":"revoke","key":"root"}));
    assert_eq!(
        engine.mutate(&id(), "root", "new", json!({"kind":"createFile"}))["error"],
        "FILE_PERMISSION_REVOKED"
    );
    assert!(!root.join("new").exists());
}

#[cfg(any(target_os = "linux", windows))]
#[test]
fn system_trash_receipts_restore_once_and_preserve_colliding_files() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("note"), "recoverable").unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);
    let trash = id();
    assert_eq!(
        engine.mutate(&trash, "root", "note", json!({"kind":"trash"}))["result"]["status"],
        "applied"
    );
    assert!(!root.join("note").exists());
    std::fs::write(root.join("note"), "new file").unwrap();
    assert_eq!(
        engine.mutate(
            &id(),
            "root",
            "note",
            json!({"kind":"restore","originalOperationId":trash})
        )["error"],
        "FILE_CONFLICT"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("note")).unwrap(),
        "new file"
    );
    std::fs::remove_file(root.join("note")).unwrap();
    assert_eq!(
        engine.mutate(
            &id(),
            "root",
            "note",
            json!({"kind":"restore","originalOperationId":trash})
        )["result"]["status"],
        "applied"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("note")).unwrap(),
        "recoverable"
    );
}

#[test]
fn copy_commits_the_complete_tree_and_preserves_occupied_targets() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir_all(root.join("source/nested")).unwrap();
    std::fs::write(root.join("source/a"), "first").unwrap();
    std::fs::write(root.join("source/nested/b"), "second").unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);
    let result = engine.mutate(
        &id(),
        "root",
        "source",
        json!({"kind":"copy","destinationRoot":"root","destination":"target"}),
    );
    assert_eq!(result["result"]["status"], "applied", "{result}");
    assert_eq!(std::fs::read(root.join("target/a")).unwrap(), b"first");
    assert_eq!(
        std::fs::read(root.join("target/nested/b")).unwrap(),
        b"second"
    );
    assert!(root.join("source/nested/b").exists());
    let conflict = engine.mutate(
        &id(),
        "root",
        "source/a",
        json!({"kind":"copy","destinationRoot":"root","destination":"target/nested/b"}),
    );
    assert_eq!(conflict["error"], "FILE_CONFLICT");
    assert_eq!(
        std::fs::read(root.join("target/nested/b")).unwrap(),
        b"second"
    );
}

#[test]
fn queued_mutation_can_be_cancelled_without_modifying_the_file() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("a"), "retained").unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);
    let lease = id();
    engine.call(json!({"type":"acquire","leaseId":lease,"external":false,"claims":[{"root":"root","path":"a","subtree":false}]}));
    let operation = id();
    let queued = engine.send(json!({"type":"mutate","request":{"operationId":operation,"root":"root","path":"a","action":{"kind":"trash"}}}));
    let cancel = engine.send(json!({"type":"cancel","operationId":operation}));
    assert_eq!(engine.response(queued)["error"], "FILE_OPERATION_CANCELLED");
    assert_eq!(engine.response(cancel)["result"], Value::Null);
    assert_eq!(std::fs::read(root.join("a")).unwrap(), b"retained");
    assert_eq!(
        engine.call(json!({"type":"release","leaseId":lease,"hazard":false}))["result"],
        Value::Null
    );
    assert_eq!(
        engine.call(json!({"type":"query","operationId":operation}))["result"],
        Value::Null
    );
    assert_eq!(std::fs::read(root.join("a")).unwrap(), b"retained");
}

#[path = "file_engine_recovery.rs"]
mod recovery;

#[cfg(windows)]
#[path = "file_engine_windows_protocol.rs"]
mod windows;

#[test]
fn browsed_directories_notify_shared_roots_after_revocation() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    std::fs::create_dir_all(root.join("src/deep")).unwrap();
    std::fs::create_dir_all(root.join("unopened")).unwrap();
    std::fs::write(root.join("src/deep/note.txt"), "original").unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    for key in ["first", "second"] {
        assert!(
            engine
                .call(json!({"type":"register", "key":key, "path":root, "watch":true}))
                .get("result")
                .is_some()
        );
    }
    engine.register("agent", &root);
    let read = engine.call(json!({"type":"read", "root":"first", "path":"src/deep/note.txt"}));
    assert_eq!(read["result"]["text"], "original");
    while engine
        .output
        .recv_timeout(Duration::from_millis(300))
        .is_ok()
    {}
    std::fs::write(root.join("src/deep/note.txt"), "changed").unwrap();
    let change = engine.output.recv_timeout(Duration::from_secs(5)).unwrap();
    let roots = change["roots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
    assert!(roots.contains(&json!("first")) && roots.contains(&json!("second")));

    engine.call(json!({"type":"revoke", "key":"first"}));
    while engine
        .output
        .recv_timeout(Duration::from_millis(300))
        .is_ok()
    {}
    std::fs::write(root.join("src/deep/note.txt"), "after revoke").unwrap();
    let change = engine.output.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(change["roots"], json!(["second"]));
    assert_eq!(
        engine.call(json!({"type":"read", "root":"first", "path":"src/deep/note.txt"}))["error"],
        "FILE_PERMISSION_REVOKED"
    );

    engine.call(json!({"type":"list", "root":"second", "path":"unopened"}));
    while engine
        .output
        .recv_timeout(Duration::from_millis(300))
        .is_ok()
    {}
    std::fs::write(root.join("unopened/new.txt"), "now browsed").unwrap();
    let change = engine.output.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(change["roots"], json!(["second"]));
}

#[cfg(unix)]
#[test]
fn newly_created_files_and_directories_are_private() {
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    let staging = directory.path().join("staging");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&staging).unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o750)).unwrap();
    let bytes = b"private\x00binary";
    std::fs::write(staging.join("upload"), bytes).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);
    engine.register("staging", &staging);
    for (path, action) in [
        ("outputs", json!({"kind":"createDirectory"})),
        ("empty", json!({"kind":"createFile"})),
        (
            "outputs/nested/note.txt",
            json!({"kind":"write","text":"private text"}),
        ),
        (
            "outputs/image.bin",
            json!({"kind":"writeFile","stagingRoot":"staging","stagingPath":"upload","size":bytes.len(),"sha256":format!("{:x}", Sha256::digest(bytes))}),
        ),
    ] {
        assert_eq!(
            engine.mutate(&id(), "root", path, action)["result"]["status"],
            "applied"
        );
    }
    for (path, expected) in [
        ("", 0o750),
        ("outputs", 0o700),
        ("outputs/nested", 0o700),
        ("empty", 0o600),
        ("outputs/nested/note.txt", 0o600),
        ("outputs/image.bin", 0o600),
    ] {
        assert_eq!(
            std::fs::metadata(root.join(path))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            expected,
            "{path}"
        );
    }
    assert_eq!(
        std::fs::read(root.join("outputs/image.bin")).unwrap(),
        bytes
    );
    assert_eq!(
        std::fs::read_to_string(root.join("outputs/nested/note.txt")).unwrap(),
        "private text"
    );
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "writes and verifies a full 2 GiB file; requires sufficient temporary disk space"]
fn staged_creation_publishes_more_than_two_gib_with_a_partial_final_chunk() {
    use sha2::{Digest, Sha256};
    use std::io::{Seek, SeekFrom};

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    let staging = directory.path().join("staging");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&staging).unwrap();
    let mut file = std::fs::File::create(staging.join("upload")).unwrap();
    file.seek(SeekFrom::Start(1 << 31)).unwrap();
    file.write_all(b"lexora-upload-tail").unwrap();
    let size = file.metadata().unwrap().len();
    drop(file);
    let sha256 = "577ba0c85222b34ec77adb5300369aa52ff44c9c561ca91bb050667735a0941e";
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);
    engine.register("staging", &staging);
    let published = engine.mutate(
        &id(),
        "root",
        "output",
        json!({"kind":"writeFile","stagingRoot":"staging","stagingPath":"upload","size":size,"sha256":sha256}),
    );
    assert_eq!(published["result"]["status"], "applied", "{published}");
    assert_eq!(published["result"]["receipt"]["etag"], sha256);
    let mut output = std::fs::File::open(root.join("output")).unwrap();
    let mut hash = Sha256::new();
    assert_eq!(std::io::copy(&mut output, &mut hash).unwrap(), size);
    assert_eq!(format!("{:x}", hash.finalize()), sha256);
    assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
}

#[test]
fn binary_save_checks_staged_bytes_versions_and_replays_receipts_without_writing() {
    use sha2::{Digest, Sha256};
    let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("root");
    let staging = directory.path().join("staging");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&staging).unwrap();
    let original = b"PK\x00\xfforiginal";
    let updated = b"PK\x00\xfeupdated";
    std::fs::write(root.join("report.xlsx"), original).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            root.join("report.xlsx"),
            std::fs::Permissions::from_mode(0o640),
        )
        .unwrap();
    }
    std::fs::write(staging.join("upload"), updated).unwrap();
    let mut engine = Engine::new(&directory.path().join("journal"));
    engine.register("root", &root);
    engine.register("staging", &staging);
    let operation = id();
    let request = json!({"type":"mutate","request":{"operationId":operation,"root":"root","path":"report.xlsx","action":{"kind":"writeFile","stagingRoot":"staging","stagingPath":"upload","size":updated.len(),"sha256":digest(updated),"expected":digest(original)}}});
    let saved = engine.call(request.clone());
    assert_eq!(saved["result"]["status"], "applied");
    assert_eq!(saved["result"]["receipt"]["etag"], digest(updated));
    let query = json!({"type":"query","operationId":operation,"request":request["request"]});
    assert_eq!(engine.call(query.clone())["result"]["status"], "applied");
    let mut mismatched = query;
    mismatched["request"]["action"]["sha256"] = json!(digest(b"different"));
    assert_eq!(
        engine.call(mismatched)["error"],
        "FILE_OPERATION_ID_CONFLICT"
    );
    assert_eq!(std::fs::read(root.join("report.xlsx")).unwrap(), updated);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(root.join("report.xlsx"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o640
        );
    }
    std::fs::write(root.join("report.xlsx"), b"external").unwrap();
    assert_eq!(engine.call(request.clone())["result"]["status"], "applied");
    assert_eq!(
        std::fs::read(root.join("report.xlsx")).unwrap(),
        b"external"
    );
    let mut stale = request.clone();
    stale["request"]["operationId"] = json!(id());
    assert_eq!(engine.call(stale)["error"], "FILE_CONFLICT");
    std::fs::write(staging.join("upload"), b"tampered").unwrap();
    let mut tampered = request;
    tampered["request"]["operationId"] = json!(id());
    assert_eq!(engine.call(tampered)["error"], "FILE_INVALID_REQUEST");
    assert_eq!(
        std::fs::read(root.join("report.xlsx")).unwrap(),
        b"external"
    );
}
