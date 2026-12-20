use super::{
    protocol::{Error, RepositoryAction, RepositoryGroup, Result},
    resources::{Root, path_key},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    time::Duration,
};

const MAX_COMMITS: usize = 200;
const MAX_CHANGES: usize = 500;
const MAX_DIFF_BYTES: u64 = 2 * 1024 * 1024;
const MAX_OUTPUT: u64 = 4 * 1024 * 1024;

fn executable(configured: Option<&str>, root: Option<&Root>) -> Option<PathBuf> {
    let name = if cfg!(windows) { "git.exe" } else { "git" };
    let project = root.map(|root| path_key(&root.path));
    let usable = |path: &Path| {
        if !path.is_absolute() || !path.file_name()?.eq_ignore_ascii_case(name) {
            return None;
        }
        let real = path.canonicalize().ok()?;
        if let Some(project) = &project {
            let target = super::resources::public_path(real.clone());
            if Path::new(&path_key(&target)).starts_with(project)
                || Path::new(&path_key(path)).starts_with(project)
            {
                return None;
            }
        }
        let metadata = real.metadata().ok()?;
        if !metadata.is_file() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o111 == 0 {
                return None;
            }
        }
        #[cfg(target_os = "macos")]
        if real == Path::new("/usr/bin/git")
            && !Command::new("/usr/bin/xcode-select")
                .arg("-p")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        {
            return None;
        }
        Some(path.to_owned())
    };
    if let Some(path) = configured {
        return usable(Path::new(path));
    }
    let path = env::var_os("PATH").unwrap_or_default();
    let directories = env::split_paths(&path);
    #[cfg(windows)]
    let directories = directories.chain(
        [
            ("ProgramFiles", "Git/cmd"),
            ("LOCALAPPDATA", "Programs/Git/cmd"),
        ]
        .into_iter()
        .filter_map(|(key, suffix)| env::var_os(key).map(|dir| PathBuf::from(dir).join(suffix))),
    );
    #[cfg(target_os = "macos")]
    let directories = [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]
    .into_iter()
    .chain(directories);
    directories
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| usable(&dir.join(name)))
}

pub fn program(configured: Option<&str>) -> Result<Value> {
    let Some(path) = executable(configured, None) else {
        return Ok(Value::Null);
    };
    let mut command = git_command(&path);
    command.arg("--version");
    let Ok(output) = output(command, "version", 4096, Duration::from_secs(3)) else {
        return Ok(Value::Null);
    };
    let Some(version) = std::str::from_utf8(&output)
        .ok()
        .and_then(|value| value.trim().strip_prefix("git version "))
    else {
        return Ok(Value::Null);
    };
    if !version.starts_with(|c: char| c.is_ascii_digit())
        || version.len() > 120
        || version.contains(['\n', '\r'])
    {
        return Ok(Value::Null);
    }
    Ok(json!({ "path": path, "version": version }))
}

fn git_command(git: &Path) -> Command {
    let mut command = Command::new(git);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    for (key, _) in env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            command.env_remove(key);
        }
    }
    command
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "");
    command
}

fn run(git: &Path, root: &Root, args: &[&str]) -> Result<Vec<u8>> {
    root.check()?;
    let mut command = git_command(git);
    command
        .current_dir(&root.path)
        .args([
            "--no-pager",
            "--no-optional-locks",
            "--literal-pathspecs",
            "--no-replace-objects",
            "--git-dir=.git",
            "--work-tree=.",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "maintenance.auto=false",
            "-c",
            "gc.auto=0",
            "-c",
            "status.submoduleSummary=false",
        ])
        .args(args);
    let operation = args.first().copied().ok_or(Error::Invalid)?;
    let bytes = output(
        command,
        operation,
        if operation == "cat-file" {
            MAX_DIFF_BYTES + 1
        } else {
            MAX_OUTPUT
        },
        Duration::from_secs(10),
    )?;
    root.check()?;
    Ok(bytes)
}

fn output(mut command: Command, operation: &str, limit: u64, timeout: Duration) -> Result<Vec<u8>> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().ok_or(Error::Unsupported)?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let read = stdout.take(limit).read_to_end(&mut bytes);
        let _ = tx.send(read.map(|_| bytes));
    });
    let result = rx.recv_timeout(timeout);
    let truncated = matches!(&result, Ok(Ok(bytes)) if bytes.len() as u64 == limit);
    if truncated || !matches!(result, Ok(Ok(_))) {
        let _ = child.kill();
    }
    let status = child.wait()?;
    let bytes = result.map_err(|_| Error::Unsupported)??;
    if !status.success() || truncated {
        if truncated
            && (operation == "cat-file"
                || (operation == "status"
                    && bytes.iter().filter(|&&b| b == 0).count() > MAX_CHANGES))
        {
            return Ok(bytes);
        }
        return Err(Error::Unsupported);
    }
    Ok(bytes)
}

pub fn snapshot(root: &Root, history: bool, configured: Option<&str>) -> Result<Value> {
    root.check()?;
    let Some(git) = executable(configured, Some(root)) else {
        return Ok(json!(if configured.is_some() {
            "git_invalid"
        } else {
            "git_missing"
        }));
    };
    if !validate(&git, root)? {
        return Ok(Value::Null);
    }
    let value = if history {
        let mut head = String::new();
        root.dir
            .open(".git/HEAD")?
            .take(4096)
            .read_to_string(&mut head)?;
        let branch = head
            .trim()
            .strip_prefix("ref: refs/heads/")
            .unwrap_or("HEAD");
        log(&git, root, branch)?
    } else {
        status(&git, root)?
    };
    root.check()?;
    Ok(value)
}

fn validate(git: &Path, root: &Root) -> Result<bool> {
    match root.dir.symlink_metadata(".git") {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => (),
        _ => return Err(Error::Unsupported),
    }
    for path in [
        ".git/commondir",
        ".git/objects/info/alternates",
        ".git/objects/info/http-alternates",
    ] {
        if root.dir.symlink_metadata(path).is_ok() {
            return Err(Error::Unsupported);
        }
    }
    for path in [
        ".git/HEAD",
        ".git/objects",
        ".git/refs",
        ".git/config",
        ".git/index",
        ".git/packed-refs",
        ".git/shallow",
        ".git/info",
        ".git/objects/pack",
        ".git/objects/info",
    ] {
        root.resolve(path)?;
    }
    let config = run(
        git,
        root,
        &[
            "config",
            "--local",
            "--no-includes",
            "--name-only",
            "--null",
            "--list",
        ],
    )?;
    if config.split(|&b| b == 0).any(|key| {
        key.starts_with(b"include.")
            || key.starts_with(b"includeif.")
            || key.starts_with(b"filter.")
            || key == b"extensions.worktreeconfig"
            || key == b"core.worktree"
    }) {
        return Err(Error::Unsupported);
    }
    Ok(true)
}

struct Change<'a> {
    path: &'a str,
    index: &'static str,
    working: &'static str,
    head_oid: &'a str,
    index_oid: &'a str,
}

fn parse_change(entry: &[u8]) -> Option<Change<'_>> {
    let code = |byte: &u8| match byte {
        b'A' => "A",
        b'D' => "D",
        b'M' | b'T' => "M",
        _ => "",
    };
    let text = std::str::from_utf8(entry).ok()?;
    let (index, working, head_oid, index_oid, path) = match entry {
        [b'?', b' ', ..] => ("", "?", "", "", &text[2..]),
        [b'u', ..] => ("", "U", "", "", text.splitn(11, ' ').nth(10)?),
        [b'1', b' ', x, y, b' ', b'N', ..] => {
            let mut fields = text.splitn(9, ' ').skip(6);
            (
                code(x),
                code(y),
                fields.next()?,
                fields.next()?,
                fields.next()?,
            )
        }
        _ => return None,
    };
    Some(Change {
        path,
        index,
        working,
        head_oid,
        index_oid,
    })
}

fn read_status(git: &Path, root: &Root, path: Option<&str>) -> Result<Vec<u8>> {
    let mut args = vec![
        "status",
        "--porcelain=v2",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--ignore-submodules=dirty",
    ];
    if let Some(path) = path {
        args.extend(["--", path]);
    } else {
        args.extend(["--branch", "--no-ahead-behind"]);
    }
    run(git, root, &args)
}

fn status(git: &Path, root: &Root) -> Result<Value> {
    let bytes = read_status(git, root, None)?;
    let mut digest = Sha256::new();
    digest.update(&bytes);
    let mut branch = "HEAD";
    let mut changes = Vec::new();
    let mut limited = false;
    for entry in bytes.split(|&b| b == 0).filter(|entry| !entry.is_empty()) {
        if let Some(name) = entry.strip_prefix(b"# branch.head ") {
            if name != b"(detached)" {
                branch = std::str::from_utf8(name).map_err(|_| Error::Unsupported)?;
            }
            continue;
        }
        if entry.starts_with(b"# ") {
            continue;
        }
        if changes.len() >= MAX_CHANGES {
            limited = true;
            break;
        }
        let Some(Change {
            path,
            index,
            working,
            ..
        }) = parse_change(entry)
        else {
            limited = true;
            continue;
        };
        if path.is_empty()
            || path.len() > 4096
            || root.resolve(path).is_err()
            || (index.is_empty() && working.is_empty())
        {
            limited = true;
            continue;
        }
        if let Ok(metadata) = root.dir.symlink_metadata(path) {
            digest.update(metadata.len().to_le_bytes());
            if let Ok(modified) = metadata.modified()
                && let Ok(time) = modified.into_std().duration_since(std::time::UNIX_EPOCH)
            {
                digest.update(time.as_nanos().to_le_bytes());
            }
        }
        changes.push(json!({"path":path,"index":index,"working":working}));
    }
    Ok(
        json!({"branch":branch,"changes":changes,"commits":[],"limited":limited,"stamp":format!("{:x}",digest.finalize())}),
    )
}

fn blob(git: &Path, root: &Root, oid: &str) -> Result<Vec<u8>> {
    if oid.is_empty() || oid.bytes().all(|b| b == b'0') {
        return Ok(Vec::new());
    }
    if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::Invalid);
    }
    run(git, root, &["cat-file", "blob", oid])
}

pub fn diff(
    root: &Root,
    configured: Option<&str>,
    path: &str,
    group: RepositoryGroup,
) -> Result<Value> {
    if path.is_empty() {
        return Err(Error::Invalid);
    }
    root.resolve(path)?;
    let git = executable(configured, Some(root)).ok_or(Error::Unsupported)?;
    if !validate(&git, root)? {
        return Ok(json!("clean"));
    }
    let status = read_status(&git, root, Some(path))?;
    let Some(change) = status
        .split(|&b| b == 0)
        .filter_map(parse_change)
        .find(|item| {
            item.path == path
                && match group {
                    RepositoryGroup::Index => !item.index.is_empty(),
                    RepositoryGroup::Working => !item.working.is_empty(),
                }
        })
    else {
        return Ok(json!("clean"));
    };
    if change.working == "U" {
        return Ok(json!("conflict"));
    }
    let (before, after) = match group {
        RepositoryGroup::Index => (
            blob(&git, root, change.head_oid)?,
            blob(&git, root, change.index_oid)?,
        ),
        RepositoryGroup::Working => {
            let mut after = Vec::new();
            if change.working != "D" {
                let file = super::io::open_regular(&root.dir, Path::new(path))?;
                file.take(MAX_DIFF_BYTES + 1).read_to_end(&mut after)?;
            }
            (blob(&git, root, change.index_oid)?, after)
        }
    };
    root.check()?;
    if before.len().max(after.len()) as u64 > MAX_DIFF_BYTES {
        return Ok(json!("large"));
    }
    if before.contains(&0) || after.contains(&0) {
        return Ok(json!("binary"));
    }
    let (Ok(before), Ok(after)) = (String::from_utf8(before), String::from_utf8(after)) else {
        return Ok(json!("binary"));
    };
    if before == after {
        return Ok(json!("identical"));
    }
    Ok(json!({ "before": before, "after": after }))
}

fn commit_options(git: &Path, root: &Root) -> Result<Option<(String, String)>> {
    for hook in [
        "pre-commit",
        "prepare-commit-msg",
        "commit-msg",
        "post-commit",
        "reference-transaction",
    ] {
        let path = format!(".git/hooks/{hook}");
        root.resolve(&path)?;
        if let Ok(metadata) = root.dir.symlink_metadata(path) {
            #[cfg(unix)]
            {
                use cap_std::fs::PermissionsExt;
                if metadata.permissions().mode() & 0o111 == 0 {
                    continue;
                }
            }
            if metadata.is_file() {
                return Err(Error::Unsupported);
            }
        }
    }
    let mut command = git_command(git);
    command
        .current_dir(&root.path)
        .env_remove("GIT_CONFIG_GLOBAL")
        .args([
            "--git-dir=.git",
            "--work-tree=.",
            "config",
            "--no-includes",
            "-z",
            "--get-regexp",
            r"^(user\.(name|email)|commit\.gpgsign|core\.(hookspath|repositoryformatversion))$",
        ]);
    let bytes = output(command, "config", MAX_OUTPUT, Duration::from_secs(3))?;
    let mut name = "";
    let mut email = "";
    let mut sign = false;
    let mut hooks = "";
    for record in bytes.split(|&b| b == 0) {
        if record == b"commit.gpgsign" {
            sign = true;
        }
        let Some((key, value)) = std::str::from_utf8(record)
            .ok()
            .and_then(|entry| entry.split_once('\n'))
        else {
            continue;
        };
        match key {
            "user.name" => name = value.trim(),
            "user.email" => email = value.trim(),
            "commit.gpgsign" => {
                sign = !matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "false" | "0" | "off" | "no"
                )
            }
            "core.hookspath" => hooks = value.trim(),
            _ => (),
        }
    }
    if sign || (!hooks.is_empty() && hooks != "/dev/null") {
        return Err(Error::Unsupported);
    }
    Ok([name, email]
        .iter()
        .all(|s| !s.is_empty() && !s.contains(['\n', '\r']))
        .then(|| (name.to_owned(), email.to_owned())))
}

pub fn apply(
    root: &Root,
    configured: Option<&str>,
    stamp: &str,
    action: &RepositoryAction,
) -> Result<Value> {
    let git = executable(configured, Some(root)).ok_or(Error::Unsupported)?;
    if !validate(&git, root)? {
        return Err(Error::Unsupported);
    }
    let state = status(&git, root)?;
    if state["stamp"] != stamp {
        return Ok(json!("stale"));
    }
    let changes = state["changes"].as_array().ok_or(Error::Unsupported)?;
    if let RepositoryAction::Commit { message } = action {
        if message.trim().is_empty()
            || message.contains('\0')
            || message.len() > 16_384
            || state["limited"] != false
            || !changes.iter().any(|row| row["index"] != "")
            || changes.iter().any(|row| row["working"] == "U")
        {
            return Err(Error::Invalid);
        }
        for file in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
            "sequencer",
        ] {
            if root.dir.symlink_metadata(format!(".git/{file}")).is_ok() {
                return Ok(json!("in_progress"));
            }
        }
        root.resolve(".git/COMMIT_EDITMSG")?;
        root.resolve(".git/logs")?;
        let (name, email) = match commit_options(&git, root) {
            Ok(Some(info)) => info,
            Ok(None) => return Ok(json!("identity")),
            Err(Error::Unsupported) => return Ok(json!("policy")),
            Err(error) => return Err(error),
        };
        root.resolve(".git/logs/HEAD")?;
        if let Some(branch) = state["branch"].as_str().filter(|name| *name != "HEAD") {
            root.resolve(&format!(".git/refs/heads/{branch}"))?;
            root.resolve(&format!(".git/logs/refs/heads/{branch}"))?;
        }
        run(
            &git,
            root,
            &[
                "-c",
                &format!("user.name={name}"),
                "-c",
                &format!("user.email={email}"),
                "commit",
                "--quiet",
                "-m",
                message,
            ],
        )?;
    } else {
        let path = match action {
            RepositoryAction::Stage { path }
            | RepositoryAction::Unstage { path }
            | RepositoryAction::Discard { path } => path,
            _ => unreachable!(),
        };
        let row = changes
            .iter()
            .find(|row| row["path"] == *path)
            .ok_or(Error::Invalid)?;
        root.resolve(path)?;
        if let Ok(meta) = root.dir.symlink_metadata(path)
            && !meta.is_file()
        {
            return Err(Error::Unsupported);
        }
        let args: &[&str] = match action {
            RepositoryAction::Stage { .. } if row["working"] != "" && row["working"] != "U" => {
                &["add", "--", path]
            }
            RepositoryAction::Unstage { .. } if row["index"] != "" => {
                &["reset", "--quiet", "--", path]
            }
            RepositoryAction::Discard { .. } if row["working"] == "M" || row["working"] == "D" => {
                &["restore", "--worktree", "--", path]
            }
            _ => return Err(Error::Invalid),
        };
        run(&git, root, args)?;
    }
    Ok(json!("ok"))
}

fn log(git: &Path, root: &Root, branch: &str) -> Result<Value> {
    let limit = format!("--max-count={}", MAX_COMMITS + 1);
    let mut args = vec![
        "log",
        "--branches",
        "--topo-order",
        &limit,
        "--no-show-signature",
        "--no-patch",
        "--decorate=short",
        "--decorate-refs=refs/heads/*",
        "--decorate-refs=refs/tags/*",
        "--format=%H%x00%P%x00%ct%x00%an%x00%s%x00%D",
        "-z",
    ];
    if branch == "HEAD" {
        args.push("HEAD");
    }
    args.push("--");
    let bytes = run(git, root, &args)?;
    let output = String::from_utf8_lossy(&bytes);
    let mut fields = output.split_terminator('\0');
    let mut commits = Vec::new();
    while commits.len() < MAX_COMMITS {
        let Some(id) = fields.next() else { break };
        let mut field = || fields.next().ok_or(Error::Unsupported);
        let parents: Vec<_> = field()?.split_whitespace().take(16).collect();
        let time = field()?.parse::<i64>().map_err(|_| Error::Unsupported)?;
        let author: String = field()?.chars().take(100).collect();
        let summary: String = field()?.chars().take(300).collect();
        let labels: Vec<String> = field()?
            .split(", ")
            .filter(|label| !label.is_empty())
            .take(4)
            .map(|label| {
                label
                    .trim_start_matches("tag: ")
                    .chars()
                    .take(100)
                    .collect()
            })
            .collect();
        commits.push(json!({"id":id,"parents":parents,"labels":labels,"author":author,"summary":summary,"time":time}));
    }
    Ok(json!({"branch":branch,"changes":[],"commits":commits,"limited":fields.next().is_some()}))
}
