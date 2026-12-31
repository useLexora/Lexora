use std::{fs, io::Cursor, os::unix::fs::symlink};

use super::*;

fn package(directory: &Path) -> Installation {
    let path = directory.join("Lexora-Buddy-1.2.3-arch-x86_64.pkg.tar.zst");
    fs::write(&path, b"verified package").unwrap();
    Installation {
        format: Format::Pacman,
        package: path,
        sha256: format!("{:x}", Sha256::digest(b"verified package")),
        size: 16,
        parent: std::process::id(),
        core: None,
    }
}

#[test]
fn launcher_closes_unrelated_fds_but_keeps_the_graphical_session() {
    const PROBE: &str = "LEXORA_TEST_LAUNCH_BOUNDARY";
    if std::env::var_os(PROBE).is_some() {
        let command = supervisor_command(Path::new("/test/helper"));
        let args: Vec<_> = command.get_args().filter_map(|arg| arg.to_str()).collect();
        assert!(args.contains(&"--user"));
        assert!(args.contains(&"XDG_SESSION_ID=probe-session"));
        assert!(args.contains(&"WAYLAND_DISPLAY=wayland-test"));
        assert!(args.contains(&"DISPLAY=:99"));
        assert!(args.contains(&"LEXORA_BUDDY_PROFILE=test"));
        assert!(!args.iter().any(|arg| arg.contains("private-proxy")));
        assert!(args.ends_with(&["/test/helper", "--supervise-linux-update"]));
        assert!(Path::new("/proc/self/fd/9").exists());
        close_inherited_on_exec().unwrap();
        let output = Command::new("/bin/sh")
            .args(["-c", "test ! -e /proc/self/fd/9 && printf 'ready\\n'"])
            .output()
            .unwrap();
        assert_eq!(output.stdout, b"ready\n");
        return;
    }
    // Do not change the descriptor flags of the parent test harness or concurrent tests.
    let output = Command::new("/bin/sh")
        .args(["-c", "exec 9</dev/null; exec \"$1\" --exact linux_update::tests::launcher_closes_unrelated_fds_but_keeps_the_graphical_session", "probe"])
        .arg(std::env::current_exe().unwrap())
        .env_clear()
        .env(PROBE, "1")
        .env("LEXORA_BUDDY_PROFILE", "test")
        .env("DISPLAY", ":99")
        .env("WAYLAND_DISPLAY", "wayland-test")
        .env("XDG_SESSION_ID", "probe-session")
        .env("HTTPS_PROXY", "private-proxy")
        .output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
}

#[test]
fn pins_the_expected_process_until_it_exits() {
    let mut child = Command::new("/usr/bin/cat")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let uid = geteuid().as_raw();
    assert!(application_fd(child.id(), uid, CORE_EXECUTABLE).is_err());
    let path = fs::canonicalize("/usr/bin/cat").unwrap();
    let fd = application_fd(child.id(), uid, path.to_str().unwrap()).unwrap();
    assert!(!exited(&fd, 0).unwrap());
    drop(child.stdin.take());
    assert!(exited(&fd, 3).unwrap());
    assert!(child.wait().unwrap().success());
}

#[test]
fn keeps_installation_and_reopening_outcomes_separate() {
    let directory = tempfile::tempdir().unwrap();
    let handoff = Handoff {
        installation: package(directory.path()),
        version: "1.2.3".to_owned(),
        receipt: directory.path().join("installation.json"),
        log: directory.path().join("installation.log"),
        arguments: Vec::new(),
    };
    let read = || {
        serde_json::from_slice::<serde_json::Value>(&fs::read(&handoff.receipt).unwrap()).unwrap()
    };
    for reason in ["application-running", "exit-timeout", "package-manager"] {
        let reason = installation_error(&mut Cursor::new(format!("{reason}\n")));
        assert_ne!(reason, "unknown");
        write_receipt(&handoff, Some(reason), false).unwrap();
        assert_eq!(
            read(),
            serde_json::json!({"version":"1.2.3", "outcome":"failed", "reason":reason, "unread":true})
        );
    }
    assert_eq!(
        installation_error(&mut Cursor::new("private stderr\n")),
        "unknown"
    );
    assert!(reopen(&mut Command::new("/usr/bin/true")));
    assert!(!reopen(&mut Command::new("/usr/bin/false")));
    assert!(!reopen(&mut Command::new(directory.path().join("missing"))));
    write_receipt(&handoff, None, true).unwrap();
    assert_eq!(
        read(),
        serde_json::json!({"version":"1.2.3", "outcome":"installed", "reopenFailed":true, "unread":true})
    );
}

#[test]
fn staged_package_is_an_independent_verified_snapshot() {
    let directory = tempfile::tempdir().unwrap();
    let installation = package(directory.path());
    let staged = stage_package(&installation, geteuid().as_raw()).unwrap();
    fs::write(&installation.package, b"changed contents").unwrap();
    assert_eq!(fs::read(&staged.file).unwrap(), b"verified package");
    let stage_directory = staged.directory.clone();
    drop(staged);
    assert!(!stage_directory.exists());
}

#[test]
fn rejects_tampering_symlinks_and_wrong_owner() {
    let directory = tempfile::tempdir().unwrap();
    let mut installation = package(directory.path());
    installation.sha256 = "0".repeat(64);
    assert!(stage_package(&installation, geteuid().as_raw()).is_err());
    installation = package(directory.path());
    assert!(stage_package(&installation, geteuid().as_raw() + 1).is_err());
    let link = directory.path().join("Lexora-Buddy-symlink.pkg.tar.zst");
    symlink(&installation.package, &link).unwrap();
    installation.package = link;
    assert!(stage_package(&installation, geteuid().as_raw()).is_err());
}

#[test]
fn install_protocol_requires_complete_bounded_messages() {
    assert_eq!(read_line(&mut Cursor::new("commit\n")).unwrap(), "commit\n");
    assert!(read_line(&mut Cursor::new("commit")).is_err());
    assert!(read_line(&mut Cursor::new(format!("{}\n", "x".repeat(65537)))).is_err());
    assert!(
        serde_json::from_str::<Installation>(
            r#"{"format":"shell","package":"/tmp/p","sha256":"a","size":1,"parent":1}"#
        )
        .is_err()
    );
}
