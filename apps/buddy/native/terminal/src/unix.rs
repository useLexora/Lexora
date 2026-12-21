use std::{path::Path, thread, time::Duration};

use anyhow::{Context, Result, ensure};
use portable_pty::{CommandBuilder, ExitStatus};
use rustix::{
    io::Errno,
    process::{Pid, Signal, WaitId, WaitIdOptions, kill_process, waitid},
};

use crate::Shell;

pub struct Clients;

impl Clients {
    pub fn new() -> Result<Self> {
        #[cfg(target_os = "linux")]
        rustix::process::set_child_subreaper(Pid::from_raw(1))?;
        Ok(Self)
    }
}

pub fn shell() -> Result<CommandBuilder> {
    let mut defaults = CommandBuilder::new_default_prog();
    if defaults
        .get_env("SHELL")
        .is_some_and(|path| !Path::new(path).is_absolute())
    {
        defaults.env_remove("SHELL");
    }
    let path = defaults.get_shell();
    ensure!(Path::new(&path).is_absolute(), "invalid login shell path");
    let mut cmd = CommandBuilder::new(&path);
    cmd.env("SHELL", path);
    cmd.env("TERM", "xterm-256color");
    cmd.cwd(".");
    Ok(cmd)
}

#[cfg(target_os = "linux")]
pub fn with_bash_integration(
    mut cmd: CommandBuilder,
) -> (CommandBuilder, Option<tempfile::TempPath>) {
    use std::io::Write;

    fn init_file() -> std::io::Result<tempfile::TempPath> {
        let mut file = tempfile::NamedTempFile::with_prefix("lexora-bash-")?;
        file.write_all(include_bytes!("integration.bash"))?;
        Ok(file.into_temp_path())
    }

    if matches!(
        cmd.get_env("SHELL").and_then(|s| s.to_str()),
        Some("/bin/bash" | "/usr/bin/bash")
    ) && let Ok(path) = init_file()
    {
        cmd.arg("--rcfile");
        cmd.arg(&path);
        return (cmd, Some(path));
    }
    (cmd, None)
}

#[cfg(target_os = "linux")]
pub fn init_zsh(cmd: &mut CommandBuilder) -> Option<tempfile::TempDir> {
    use std::{fs, os::unix::fs::PermissionsExt};

    if !matches!(
        cmd.get_env("SHELL").and_then(|s| s.to_str()),
        Some("/bin/zsh" | "/usr/bin/zsh")
    ) || cmd.get_env("LEXORA_ORIGINAL_ZDOTDIR").is_some()
    {
        return None;
    }
    let dir = tempfile::Builder::new()
        .prefix("lexora-zsh-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .ok()?;
    fs::write(
        dir.path().join(".zshenv"),
        include_bytes!("integration.zsh"),
    )
    .ok()?;
    if let Some(original) = cmd.get_env("ZDOTDIR").map(ToOwned::to_owned) {
        cmd.env("LEXORA_ORIGINAL_ZDOTDIR", original);
    }
    cmd.env("ZDOTDIR", dir.path());
    Some(dir)
}

fn shell_pid(child: &Shell) -> Result<Pid> {
    child
        .process_id()
        .and_then(|id| i32::try_from(id).ok())
        .and_then(Pid::from_raw)
        .context("missing shell pid")
}

pub fn exited(child: &mut Shell) -> Result<bool> {
    // Keep the session leader's PID reserved until all signals have been delivered.
    let flags = WaitIdOptions::EXITED | WaitIdOptions::NOWAIT | WaitIdOptions::NOHANG;
    Ok(waitid(WaitId::Pid(shell_pid(child)?), flags)?.is_some())
}

fn signal(pid: Pid, signal: Signal) -> Result<()> {
    match kill_process(pid, signal) {
        Ok(()) | Err(Errno::SRCH) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

impl Clients {
    pub fn finish(&self, child: &mut Shell) -> Result<ExitStatus> {
        let pid = shell_pid(child)?;
        if !exited(child)? {
            signal(pid, Signal::HUP)?;
            for _ in 0..10 {
                if exited(child)? {
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            signal(pid, Signal::KILL)?;
        }
        #[cfg(target_os = "macos")]
        kill_session_jobs(pid)?;
        let status = child.wait()?;
        #[cfg(target_os = "linux")]
        reap_descendants()?;
        Ok(status)
    }
}

#[cfg(target_os = "linux")]
fn reap_descendants() -> Result<()> {
    use rustix::process::{WaitOptions, wait};
    let children = format!("/proc/self/task/{}/children", std::process::id());
    let start = std::time::Instant::now();
    loop {
        // These are our own unreaped children (including adopted background jobs), not a system PID snapshot.
        for id in std::fs::read_to_string(&children)?.split_whitespace() {
            signal(
                Pid::from_raw(id.parse()?).context("invalid child pid")?,
                Signal::KILL,
            )?;
        }
        loop {
            match wait(WaitOptions::NOHANG) {
                Ok(Some(_)) | Err(Errno::INTR) => continue,
                Ok(None) => break,
                Err(Errno::CHILD) => return Ok(()),
                Err(error) => return Err(error.into()),
            }
        }
        ensure!(
            start.elapsed() < Duration::from_secs(5),
            "terminal descendants did not exit"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(target_os = "macos")]
fn kill_session_jobs(session: Pid) -> Result<()> {
    use rustix::process::getsid;
    // SAFETY: A null buffer queries the number of process IDs required by libproc.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    ensure!(count > 0, "cannot list terminal jobs");
    let mut pids = vec![0i32; count as usize + 128];
    loop {
        // SAFETY: The allocated i32 buffer is writable up to the supplied byte length.
        let n = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                size_of_val(pids.as_slice()).try_into()?,
            )
        };
        ensure!(n > 0, "cannot list terminal jobs");
        if (n as usize) < pids.len() {
            for &id in &pids[..n as usize] {
                if let Some(pid) = Pid::from_raw(id)
                    && getsid(Some(pid)) == Ok(session)
                {
                    signal(pid, Signal::KILL)?;
                }
            }
            return Ok(());
        }
        pids.resize(pids.len() * 2, 0);
    }
}
