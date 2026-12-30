use super::{Context, Error, MAX_BYTES, Result, descriptor};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{
        Access, AtFlags, CWD, Mode, OFlags, ResolveFlags, accessat, fcntl_getfl, fcntl_setfl,
        openat2,
    },
    io::{Errno, FdFlags, fcntl_setfd},
    process::{
        Pid, PidfdFlags, Signal, WaitId, WaitIdOptions, getpid, getppid, kill_process_group,
        pidfd_open, set_parent_process_death_signal, waitid,
    },
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env,
    fs::File,
    io::{self, ErrorKind, Read, Write},
    os::{
        fd::AsFd,
        unix::{ffi::OsStrExt, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

fn directories(context: &Context) -> Result<Vec<PathBuf>> {
    let path = env::var_os("LEXORA_WORKSPACE_PROGRAM_PATH")
        .or_else(|| env::var_os("PATH"))
        .unwrap_or_default();
    let mut paths = Vec::new();
    for entry in env::split_paths(&path) {
        context.check()?;
        if !entry.is_absolute() || entry.starts_with(&context.root.path) {
            continue;
        }
        if let Ok(dir) = entry.canonicalize()
            && !dir.starts_with(&context.root.path)
            && !dir.as_os_str().as_bytes().contains(&b':')
            && dir.is_dir()
            && !paths.contains(&dir)
        {
            paths.push(dir);
        }
    }
    Ok(paths)
}

fn executable(root: &Path, path: &Path) -> Option<(PathBuf, File)> {
    let path = path.canonicalize().ok()?;
    if path.starts_with(root) {
        return None;
    }
    let fd = File::from(
        openat2(
            CWD,
            &path,
            OFlags::PATH | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_MAGICLINKS,
        )
        .ok()?,
    );
    if !fd.metadata().ok()?.is_file() || std::fs::read_link(descriptor(&fd)).ok()? != path {
        return None;
    }
    accessat(CWD, descriptor(&fd), Access::EXEC_OK, AtFlags::empty()).ok()?;
    Some((path, fd))
}

pub(super) fn run(
    context: &Context,
    program: &str,
    args: &[String],
    stdin: &[u8],
    environment: &BTreeMap<String, String>,
) -> Result<Value> {
    let paths = directories(context)?;
    for dir in &paths {
        context.check()?;
        let Some((path, file)) = executable(&context.root.path, &dir.join(program)) else {
            continue;
        };
        let mut command = Command::new(descriptor(&file));
        command
            .arg0(path)
            .args(args)
            .process_group(0)
            .current_dir(descriptor(&context.root.dir))
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for key in [
            "HOME",
            "USER",
            "LOGNAME",
            "LANG",
            "LC_ALL",
            "TMPDIR",
            "XDG_CONFIG_HOME",
            "TEMP",
            "TMP",
        ] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .envs(environment)
            .env("PATH", env::join_paths(&paths).map_err(|_| Error::Invalid)?);
        let parent = getpid();
        // SAFETY: Only prctl, getppid and fcntl run after fork. Keep the pinned executable available to shebang interpreters.
        unsafe {
            command.pre_exec(move || {
                set_parent_process_death_signal(Some(Signal::KILL))?;
                if getppid() != Some(parent) {
                    return Err(ErrorKind::Interrupted.into());
                }
                fcntl_setfd(&file, FdFlags::empty())?;
                Ok(())
            });
        }
        context.check_root()?;
        match command.spawn() {
            Ok(child) => return supervise(context, child, stdin),
            Err(error) if error.kind() == ErrorKind::NotFound => break,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(json!({"code":-1, "stdout":"", "stderr":"", "binary":false, "truncated":false}))
}

#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Capture {
    fn read(&mut self, pipe: &mut Option<impl Read>, buffer: &mut [u8]) -> io::Result<bool> {
        let Some(stream) = pipe else { return Ok(false) };
        match stream.read(buffer) {
            Ok(0) => *pipe = None,
            Ok(size) => {
                let count = size.min(MAX_BYTES - self.bytes.len());
                self.bytes.extend_from_slice(&buffer[..count]);
                self.truncated |= size > count;
                return Ok(true);
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => (),
            Err(error) if error.kind() == ErrorKind::Interrupted => return Ok(true),
            Err(error) => return Err(error),
        }
        Ok(false)
    }

    fn text(&self) -> (std::borrow::Cow<'_, str>, bool) {
        match str::from_utf8(&self.bytes) {
            Ok(text) => (text.into(), false),
            Err(error) if self.truncated && error.error_len().is_none() => (
                String::from_utf8_lossy(&self.bytes[..error.valid_up_to()]),
                false,
            ),
            Err(_) => (String::from_utf8_lossy(&self.bytes), true),
        }
    }
}

fn nonblocking(fd: &impl AsFd) -> io::Result<()> {
    fcntl_setfl(fd, fcntl_getfl(fd)? | OFlags::NONBLOCK)?;
    Ok(())
}

fn communicate(
    context: &Context,
    child: &mut Child,
    mut input: &[u8],
    stdout: &mut Capture,
    stderr: &mut Capture,
    buffer: &mut [u8],
) -> Result<()> {
    let pid = Pid::from_child(child);
    let pidfd = pidfd_open(pid, PidfdFlags::empty()).ok();
    if let Some(pipe) = &child.stdout {
        nonblocking(pipe)?;
    }
    if let Some(pipe) = &child.stderr {
        nonblocking(pipe)?;
    }
    if let Some(pipe) = &child.stdin {
        nonblocking(pipe)?;
    }
    let mut checked = Instant::now();
    loop {
        context.check()?;
        if checked.elapsed() >= Duration::from_millis(100) {
            context.check_root()?;
            checked = Instant::now();
        }
        if input.is_empty() {
            child.stdin = None;
        }
        let mut fds = Vec::with_capacity(4);
        if let Some(fd) = &pidfd {
            fds.push(PollFd::new(fd, PollFlags::IN));
        }
        if let Some(pipe) = &child.stdout {
            fds.push(PollFd::new(pipe, PollFlags::IN));
        }
        if let Some(pipe) = &child.stderr {
            fds.push(PollFd::new(pipe, PollFlags::IN));
        }
        if let Some(pipe) = &child.stdin {
            fds.push(PollFd::new(pipe, PollFlags::OUT));
        }
        let timeout = Timespec {
            tv_sec: 0,
            tv_nsec: 10_000_000,
        };
        match poll(&mut fds, Some(&timeout)) {
            Err(Errno::INTR) => continue,
            Err(error) => return Err(Error::Io(error.into())),
            Ok(_) => (),
        }
        stdout.read(&mut child.stdout, buffer)?;
        stderr.read(&mut child.stderr, buffer)?;
        if let Some(pipe) = &mut child.stdin {
            match pipe.write(input) {
                Ok(n) => input = &input[n..],
                Err(error)
                    if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                Err(error) if error.kind() == ErrorKind::BrokenPipe => child.stdin = None,
                Err(error) => return Err(error.into()),
            }
        }
        let options = WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT;
        match waitid(WaitId::Pid(pid), options) {
            Ok(Some(_)) => return Ok(()),
            Ok(None) | Err(Errno::INTR) => (),
            Err(error) => return Err(Error::Io(error.into())),
        }
    }
}

fn supervise(context: &Context, mut child: Child, input: &[u8]) -> Result<Value> {
    let mut stdout = Capture::default();
    let mut stderr = Capture::default();
    let mut buffer = vec![0; 64 * 1024];
    let result = communicate(
        context,
        &mut child,
        input,
        &mut stdout,
        &mut stderr,
        &mut buffer,
    );
    // WNOWAIT keeps the leader's PID reserved until we have signalled its entire group.
    let killed = kill_process_group(Pid::from_child(&child), Signal::KILL);
    if killed.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    result?;
    if let Err(error) = killed
        && error != Errno::SRCH
    {
        return Err(Error::Io(error.into()));
    }
    while stdout.read(&mut child.stdout, &mut buffer)?
        || stderr.read(&mut child.stderr, &mut buffer)?
    {
        context.check()?;
    }
    let (out, invalid_out) = stdout.text();
    let (err, invalid_err) = stderr.text();
    Ok(json!({
        "code": status.code().unwrap_or(-1), "stdout": out, "stderr": err,
        "binary": invalid_out || invalid_err, "truncated": stdout.truncated || stderr.truncated,
    }))
}
