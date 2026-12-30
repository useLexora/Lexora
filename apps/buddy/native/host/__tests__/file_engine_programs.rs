use super::{Engine, id};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt, symlink},
    path::Path,
    process::Command,
    thread,
    time::{Duration, Instant},
};

fn start(home: &Path, path: &str) -> Engine {
    let root = home.join("project");
    fs::create_dir_all(&root).unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_lexora-buddy-file-reader"));
    command
        .env("HOME", home)
        .env("LEXORA_WORKSPACE_PROGRAM_PATH", path)
        .env("SYNTHETIC_KEY", "must-not-inherit")
        .env("GIT_DIR", home.join("decoy"));
    let mut engine = Engine::start(&home.join("journal"), command);
    engine.register("project", &root);
    engine
}

fn request(operation: Value) -> Value {
    json!({"type":"workspaceProgram", "root":"project", "operationId":id(), "operation":operation})
}

fn invoke(engine: &mut Engine, operation: Value) -> Value {
    let response = engine.call(request(operation));
    response
        .get("result")
        .unwrap_or_else(|| panic!("{response}"))
        .clone()
}

#[test]
fn programs_use_the_registered_project_for_metadata_read_and_git_writes() {
    let home = tempfile::tempdir().unwrap();
    let mut engine = start(home.path(), "/usr/local/bin:/usr/bin:/bin");
    let root = home.path().join("project");
    let git = |args: &[&str], write: &[&str]| {
        json!({
            "kind":"run", "program":"git", "args":args, "write":write,
            "env":{"GIT_CONFIG_NOSYSTEM":"1", "GIT_CONFIG_GLOBAL":"/dev/null", "GIT_TERMINAL_PROMPT":"0"}
        })
    };
    let init = invoke(
        &mut engine,
        git(
            &["init", "--quiet", "--initial-branch=main", "--template="],
            &[".git"],
        ),
    );
    assert_eq!(init["code"], 0, "{init}");
    let meta = fs::metadata(root.join(".git/HEAD")).unwrap();
    let modified = i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec());
    let mut paths = vec![".git", ".git/HEAD", "missing/child"];
    paths.resize(550, "missing");
    let result = invoke(&mut engine, json!({"kind":"stat", "paths":paths}));
    assert_eq!(result.as_array().unwrap().len(), 550);
    assert_eq!(result[0]["kind"], "directory");
    assert_eq!(
        result[1],
        json!({"kind":"file", "size":meta.len(), "modified":modified.to_string(), "executable":false})
    );
    assert_eq!(
        result[2],
        json!({"kind":"missing", "size":0, "modified":"", "executable":false})
    );
    assert_eq!(
        invoke(&mut engine, json!({"kind":"readText", "path":".git/HEAD"})),
        json!({"text":"ref: refs/heads/main\n"})
    );
    let name = "-note '$(echo test)' 中文.txt";
    fs::write(root.join(name), "content").unwrap();
    let add = invoke(&mut engine, git(&["add", "--", name], &[".git"]));
    assert_eq!(add["code"], 0, "{add}");
    let staged = invoke(&mut engine, git(&["ls-files", "-z"], &[]));
    assert_eq!(
        staged,
        json!({"code":0, "stdout":format!("{name}\0"), "stderr":"", "binary":false, "truncated":false})
    );
    assert!(!home.path().join("decoy").exists());
}

const LIMIT: usize = 2 * 1024 * 1024;

fn script(file: &Path, source: &str) {
    fs::write(file, source).unwrap();
    fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
}

fn fixture(home: &Path, source: &str) -> Engine {
    let bin = home.join("bin");
    fs::create_dir(&bin).unwrap();
    script(&bin.join("fixture"), source);
    start(home, &format!("{}:/usr/bin:/bin", bin.display()))
}

#[test]
fn streams_keep_literal_arguments_nul_and_nonzero_exits_without_ambient_env() {
    let home = tempfile::tempdir().unwrap();
    let mut engine = fixture(
        home.path(),
        r#"#!/bin/sh
printf '%s\n%s\n%s\n%s' "$1" "$EXPLICIT" "${SYNTHETIC_KEY-unset}" "${LEXORA_WORKSPACE_PROGRAM_PATH-unset}" >&2
cat
exit 9
"#,
    );
    let arg = "$(touch unwanted) ; & \"$HOME\"";
    let stdin = "\u{feff}正文\0\n".repeat(24_000);
    let result = invoke(
        &mut engine,
        json!({"kind":"run", "program":"fixture", "args":[arg], "env":{"EXPLICIT":"中文"}, "stdin":stdin}),
    );
    assert_eq!(
        result,
        json!({"code":9, "stdout":stdin, "stderr":format!("{arg}\n中文\nunset\nunset"), "binary":false, "truncated":false})
    );
    assert!(!home.path().join("project/unwanted").exists());
}

#[test]
fn both_pipes_are_bounded_and_invalid_utf8_is_distinct_from_a_split_character() {
    let home = tempfile::tempdir().unwrap();
    let mut engine = fixture(
        home.path(),
        r#"#!/bin/sh
if [ "$1" = invalid ]; then printf '\377' >&2; exit; fi
head -c 2097151 /dev/zero
printf '字'
head -c 2097160 /dev/zero >&2
"#,
    );
    let run = |arg: &str| json!({"kind":"run", "program":"fixture", "args":[arg]});
    let bad = invoke(&mut engine, run("invalid"));
    assert_eq!(bad["binary"], true);
    assert_eq!(bad["truncated"], false);
    let cut = invoke(&mut engine, run("cut"));
    assert_eq!(cut["stdout"].as_str().unwrap().len(), LIMIT - 1);
    assert_eq!(cut["stderr"].as_str().unwrap().len(), LIMIT);
    assert_eq!(cut["binary"], false);
    assert_eq!(cut["truncated"], true);
    assert_eq!(cut["code"], 0);
}

#[test]
fn bounded_file_access_and_declared_writes_never_traverse_symlinks() {
    let home = tempfile::tempdir().unwrap();
    let mut engine = fixture(home.path(), "#!/bin/sh\ntouch executed\n");
    let root = home.path().join("project");
    fs::create_dir(root.join("dir")).unwrap();
    fs::write(root.join("dir/file"), "abc").unwrap();
    fs::hard_link(root.join("dir/file"), root.join("hardlink")).unwrap();
    symlink("dir", root.join("alias")).unwrap();
    symlink(home.path(), root.join("outside")).unwrap();
    let stat = |path: &str| json!({"kind":"stat", "paths":[path]});
    let read = |path: &str| json!({"kind":"readText", "path":path});
    let write = |path: &str| json!({"kind":"run", "program":"fixture", "args":[], "write":[path]});
    for path in ["outside", "alias"] {
        assert_eq!(invoke(&mut engine, stat(path))[0]["kind"], "other");
        assert_eq!(
            engine.call(request(write(path)))["error"],
            "FILE_UNSUPPORTED"
        );
    }
    for path in ["alias/file", "outside/bin/fixture"] {
        for operation in [stat(path), read(path), write(path)] {
            assert_eq!(engine.call(request(operation))["error"], "FILE_UNSUPPORTED");
        }
    }
    assert!(!root.join("executed").exists());
    for path in ["hardlink", "dir"] {
        assert_eq!(
            engine.call(request(read(path)))["error"],
            "FILE_UNSUPPORTED"
        );
    }
    for contents in [b"\0".as_slice(), b"\xff"] {
        fs::write(root.join("binary"), contents).unwrap();
        assert_eq!(invoke(&mut engine, read("binary")), "binary");
    }
    fs::File::create(root.join("large"))
        .unwrap()
        .set_len((LIMIT + 1) as u64)
        .unwrap();
    assert_eq!(invoke(&mut engine, read("large")), "large");
}

#[test]
fn rejects_unclean_paths_and_untrusted_executables_and_validates_request_limits() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("project");
    let bin = home.path().join("bin");
    fs::create_dir(&bin).unwrap();
    fs::create_dir(&root).unwrap();
    script(&root.join("projectcmd"), "#!/bin/sh\nexit 42\n");
    symlink(root.join("projectcmd"), bin.join("projectcmd")).unwrap();
    symlink(&root, home.path().join("alias")).unwrap();
    let mut engine = start(
        home.path(),
        &format!(
            ".:../bin:{}:{}:{}",
            root.display(),
            home.path().join("alias").display(),
            bin.display()
        ),
    );
    let run = json!({"kind":"run", "program":"projectcmd", "args":[]});
    assert_eq!(
        invoke(&mut engine, run.clone()),
        json!({"code":-1, "stdout":"", "stderr":"", "binary":false, "truncated":false})
    );
    let mut invalid = vec![json!({"kind":"stat", "paths":vec!["file";551]})];
    for path in [
        "",
        "../file",
        "./file",
        "dir//file",
        "dir/",
        "/etc",
        "C:/test",
        "a\\b",
        "a\0",
    ] {
        invalid.push(json!({"kind":"stat", "paths":[path]}));
    }
    for (key, value) in [
        ("program", json!("./projectcmd")),
        ("program", json!("/bin/sh")),
        ("program", json!("-a")),
        ("args", json!(["nul\0"])),
        ("args", json!(vec!["x"; 2049])),
        ("args", json!(["x".repeat(131073)])),
        ("env", json!({"PATH":"/tmp"})),
        ("env", json!({"Path":"."})),
        ("env", json!({"a-b":""})),
        ("env", json!({"OK":"a\0"})),
        ("write", json!(["../file"])),
    ] {
        let mut bad = run.clone();
        bad[key] = value;
        invalid.push(bad);
    }
    for operation in invalid {
        assert_eq!(
            engine.call(request(operation))["error"],
            "FILE_INVALID_REQUEST"
        );
    }
}

fn until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() {
        assert!(Instant::now() < deadline, "process state did not settle");
        thread::sleep(Duration::from_millis(10));
    }
}

fn running(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        stat.rsplit_once(") ")
            .is_some_and(|(_, fields)| !fields.starts_with(['Z', 'X']))
    })
}

fn exchange_project(home: &Path) {
    rustix::fs::renameat_with(
        rustix::fs::CWD,
        home.join("project"),
        rustix::fs::CWD,
        home.join("replacement"),
        rustix::fs::RenameFlags::EXCHANGE,
    )
    .unwrap();
}

#[test]
fn a_symlink_back_to_the_moved_root_cannot_authorize_a_result_or_another_operation() {
    let home = tempfile::tempdir().unwrap();
    let mut engine = fixture(
        home.path(),
        r#"#!/bin/sh
if [ "$1" = wait ]; then
    touch started
    while [ ! -f resume ]; do sleep 0.01; done
    printf stale
else
    touch forbidden
fi
"#,
    );
    let project = home.path().join("project");
    let moved = home.path().join("replacement");
    let before = fs::metadata(&project).unwrap();
    let command = engine.send(request(
        json!({"kind":"run", "program":"fixture", "args":["wait"], "write":["started"]}),
    ));
    until(|| project.join("started").is_file());
    symlink("replacement", &moved).unwrap();
    exchange_project(home.path());
    let after = fs::metadata(&project).unwrap();
    assert_eq!((before.dev(), before.ino()), (after.dev(), after.ino()));
    assert_eq!(
        project.canonicalize().unwrap(),
        moved.canonicalize().unwrap()
    );
    fs::write(moved.join("resume"), "ready").unwrap();
    assert_eq!(engine.response(command)["error"], "FILE_PERMISSION_REVOKED");
    for operation in [
        json!({"kind":"stat", "paths":["started"]}),
        json!({"kind":"readText", "path":"resume"}),
        json!({"kind":"run", "program":"fixture", "args":[], "write":["forbidden"]}),
    ] {
        assert_eq!(
            engine.call(request(operation))["error"],
            "FILE_PERMISSION_REVOKED"
        );
    }
    assert!(!moved.join("forbidden").exists());
}

#[test]
fn cancellation_revocation_and_disconnect_kill_the_group_even_with_blocked_stdin() {
    for mode in ["cancel", "revoke", "replace", "disconnect", "shutdown"] {
        let home = tempfile::tempdir().unwrap();
        let mut engine = fixture(
            home.path(),
            r#"#!/bin/sh
sleep 60 &
printf '%s %s' "$$" "$!" > started
wait
"#,
        );
        let operation = request(
            json!({"kind":"run", "program":"fixture", "args":[], "stdin":"x".repeat(300_000), "write":["started"]}),
        );
        let command = engine.send(operation.clone());
        let started = home.path().join("project/started");
        until(|| fs::read_to_string(&started).is_ok_and(|s| s.split_whitespace().count() == 2));
        let pids = fs::read_to_string(started)
            .unwrap()
            .split_whitespace()
            .map(|s| s.parse::<u32>().unwrap())
            .collect::<Vec<_>>();
        assert!(pids.iter().all(|&pid| running(pid)));
        let stats = invoke(&mut engine, json!({"kind":"stat", "paths":["started"]}));
        assert_eq!(stats[0]["kind"], "file");
        assert_eq!(
            engine.call(operation.clone())["error"],
            "FILE_OPERATION_ID_CONFLICT"
        );
        if mode == "disconnect" {
            engine.input = None;
        } else if mode == "replace" {
            fs::create_dir(home.path().join("replacement")).unwrap();
            exchange_project(home.path());
            assert_eq!(engine.response(command)["error"], "FILE_PERMISSION_REVOKED");
        } else {
            let stop = match mode {
                "cancel" => json!({"type":"cancel", "operationId":operation["operationId"]}),
                "revoke" => json!({"type":"revoke", "key":"project"}),
                _ => json!({"type":"shutdown"}),
            };
            let stop_id = engine.send(stop);
            let mut replies = std::array::from_fn::<_, 2, _>(|_| {
                engine.output.recv_timeout(Duration::from_secs(5)).unwrap()
            });
            replies.sort_by_key(|reply| reply["id"].as_u64().unwrap());
            let error = if mode == "revoke" {
                "FILE_PERMISSION_REVOKED"
            } else {
                "FILE_OPERATION_CANCELLED"
            };
            assert_eq!(replies[0], json!({"id":command,"error":error}));
            assert_eq!(replies[1], json!({"id":stop_id,"result":null}));
        }
        until(|| pids.iter().all(|&pid| !running(pid)));
        if matches!(mode, "disconnect" | "shutdown") {
            until(|| engine.child.try_wait().unwrap().is_some());
        }
    }
}
