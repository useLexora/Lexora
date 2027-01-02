use std::{
    env, fs, io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::{Component, Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use portable_pty::{CommandBuilder, ExitStatus};
use win32job::{ExtendedLimitInfo, Job};
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        Console::SetConsoleCtrlHandler,
        JobObjects::IsProcessInJob,
        LibraryLoader::{LOAD_LIBRARY_SEARCH_SYSTEM32, SetDefaultDllDirectories},
        Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
            TerminateProcess, WaitForSingleObject,
        },
    },
};

use crate::Shell;

pub fn initialize() -> Result<()> {
    // SAFETY: This process-wide setting prevents ConPTY's optional DLL lookup from searching the terminal cwd.
    if unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: A null handler clears the inherited Ctrl+C ignore flag before spawning the shell.
    if unsafe { SetConsoleCtrlHandler(None, 0) } == 0 {
        return Err(io::Error::last_os_error()).context("restore Ctrl+C handling");
    }
    Ok(())
}

pub struct Clients(Job);

impl Clients {
    pub fn new() -> Result<Self> {
        let mut limits = ExtendedLimitInfo::new();
        limits.limit_kill_on_job_close();
        let job = Job::create_with_limit_info(&limits)?;
        // ConPTY already exists. Only the helper and subsequent shell clients enter this Job.
        job.assign_current_process()?;
        Ok(Self(job))
    }

    pub fn finish(&self, child: &mut Shell) -> Result<ExitStatus> {
        let start = Instant::now();
        let mut failure = None;
        loop {
            // Terminate the shell through its own live handle as well as sweeping Job members:
            // a shell outside our Job never appears in query_process_id_list, and child.wait()
            // would otherwise block until the shell exits on its own.
            if let Err(error) = terminate_shell(child) {
                failure = Some(error);
            }
            let clients = self
                .0
                .query_process_id_list()
                .context("enumerate terminal Job clients")?
                .into_iter()
                .filter(|id| *id != std::process::id() as usize)
                .collect::<Vec<_>>();
            let no_clients = clients.is_empty();
            for id in clients {
                if let Err(error) = self.terminate_client(id.try_into()?) {
                    failure = Some(error.context(format!("terminate terminal Job client {id}")));
                }
            }
            if no_clients && exited(child)? {
                // `exited` confirmed the process object is signaled, so `wait` cannot block.
                return Ok(child.wait()?);
            }
            if start.elapsed() >= Duration::from_secs(5) {
                return Err(failure.unwrap_or_else(|| {
                    anyhow::anyhow!("terminal processes did not exit within cleanup budget")
                }));
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn terminate_client(&self, id: u32) -> Result<()> {
        // SAFETY: Open a non-inheritable handle, then revalidate Job membership on this exact process object.
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                0,
                id,
            )
        };
        if handle.is_null() {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                return Ok(());
            }
            return Err(error).context("open terminal client");
        }
        // SAFETY: Successful OpenProcess returns an owned handle.
        let process = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut member = 0;
        // SAFETY: Both handles remain live and member is a writable BOOL.
        if unsafe { IsProcessInJob(process.as_raw_handle(), self.0.handle() as _, &mut member) }
            == 0
        {
            return Err(io::Error::last_os_error()).context("check terminal Job membership");
        }
        if member != 0 {
            // SAFETY: The checked handle belongs to our private terminal Job and is not this helper.
            if unsafe { TerminateProcess(process.as_raw_handle(), 1) } == 0 {
                let error = io::Error::last_os_error();
                // SAFETY: A client can exit between enumeration and termination; its handle remains valid.
                if unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } != WAIT_OBJECT_0 {
                    return Err(error).context("terminate live terminal client");
                }
            }
        }
        Ok(())
    }
}

fn shell_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        candidates.push(dir.join(r"PowerShell\7\pwsh.exe"));
    }
    if let Some(dir) = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        candidates.push(dir.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    }
    candidates
}

fn is_windows_apps_path(path: &Path) -> bool {
    path.components()
        .any(|c| matches!(c, Component::Normal(name) if name.eq_ignore_ascii_case("WindowsApps")))
}

fn is_windows_apps_shell(path: &Path) -> bool {
    is_windows_apps_path(path)
        || fs::canonicalize(path).is_ok_and(|resolved| is_windows_apps_path(&resolved))
}

fn choose_shell(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    let existing: Vec<_> = candidates.into_iter().filter(|p| p.is_file()).collect();
    // MSIX PowerShell (typically ProgramFiles\PowerShell\7\pwsh.exe symlinked into WindowsApps)
    // is activated inside the package's Job/silo rather than ours, and assigning it afterwards
    // fails with ERROR_ACCESS_DENIED. Prefer a non-MSIX shell that inherits our Job; only fall
    // back to MSIX when it is the sole PowerShell installed (Clients::finish still kills it).
    existing
        .iter()
        .find(|p| !is_windows_apps_shell(p))
        .or_else(|| existing.first())
        .cloned()
}

pub fn shell() -> Result<CommandBuilder> {
    let shell = choose_shell(shell_candidates()).context("no system PowerShell path")?;
    ensure!(shell.is_file(), "PowerShell not installed");
    let mut cmd = CommandBuilder::new(shell);
    // portable-pty also reads the registry. Pass only the environment supplied by Desktop.
    cmd.env_clear();
    for (key, value) in env::vars_os() {
        cmd.env(key, value);
    }
    cmd.args([
        "-NoLogo",
        "-NoExit",
        "-Command",
        include_str!("integration.ps1"),
    ]);
    cmd.cwd(env::current_dir()?);
    Ok(cmd)
}

fn terminate_shell(child: &Shell) -> Result<()> {
    let handle = child.as_raw_handle().context("missing shell handle")?;
    // SAFETY: `child` owns this exact process handle throughout `finish`.
    if unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0 {
        // Already exited: preserve its real exit code.
        return Ok(());
    }
    // SAFETY: TerminateProcess on our own child handle cannot hit a reused PID or an unrelated process.
    if unsafe { TerminateProcess(handle, 1) } == 0 {
        let error = io::Error::last_os_error();
        // SAFETY: Same live handle; tolerate the shell exiting between the two calls.
        if unsafe { WaitForSingleObject(handle, 0) } != WAIT_OBJECT_0 {
            return Err(error).context("terminate shell process");
        }
    }
    Ok(())
}

pub fn exited(child: &mut Shell) -> Result<bool> {
    let handle = child.as_raw_handle().context("missing shell handle")?;
    // SAFETY: This exact shell handle remains live across the nonblocking wait.
    match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::Error::last_os_error().into()),
    }
}

#[cfg(test)]
mod tests {
    use std::{os::windows::io::RawHandle, process::Stdio};

    use portable_pty::{PtySize, native_pty_system};

    use super::*;

    struct ProcessGuard(std::process::Child);

    impl Drop for ProcessGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    struct PtyChildGuard(Box<dyn portable_pty::Child + Send + Sync>);

    impl Drop for PtyChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
        }
    }

    fn ping_command() -> PathBuf {
        PathBuf::from(env::var_os("SystemRoot").expect("SystemRoot")).join(r"System32\ping.exe")
    }

    fn sleeper() -> std::process::Child {
        std::process::Command::new(ping_command())
            .args(["-n", "60", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleeper")
    }

    fn in_job(handle: RawHandle, job: &Job) -> bool {
        let mut member = 0;
        // SAFETY: Both handles remain live and `member` is a writable BOOL.
        let ok = unsafe { IsProcessInJob(handle, job.handle() as _, &mut member) };
        assert_ne!(ok, 0, "IsProcessInJob failed");
        member != 0
    }

    #[test]
    fn windows_apps_path_matches_only_package_components() {
        assert!(is_windows_apps_path(Path::new(
            r"C:\Program Files\WindowsApps\Microsoft.PowerShell_7.7.1.0_x64__8wekyb3d8bbwe\pwsh.exe"
        )));
        assert!(is_windows_apps_path(Path::new(
            r"C:\Program Files\windowsapps\Microsoft.PowerShell\pwsh.exe"
        )));
        assert!(!is_windows_apps_path(Path::new(
            r"C:\Program Files\PowerShell\7\pwsh.exe"
        )));
        assert!(!is_windows_apps_path(Path::new(
            r"C:\Tools\MyWindowsApps\pwsh.exe"
        )));
    }

    #[test]
    fn choose_shell_skips_windows_apps_and_keeps_regular_pwsh() -> Result<()> {
        let dir = tempfile::TempDir::new()?;
        let normal7 = dir.path().join(r"pf\PowerShell\7\pwsh.exe");
        let system = dir
            .path()
            .join(r"win\System32\WindowsPowerShell\v1.0\powershell.exe");
        fs::create_dir_all(normal7.parent().unwrap())?;
        fs::create_dir_all(system.parent().unwrap())?;
        fs::write(&normal7, b"")?;
        fs::write(&system, b"")?;

        assert_eq!(
            choose_shell(vec![normal7.clone(), system.clone()]),
            Some(normal7)
        );

        let msix = dir.path().join("WindowsApps").join("pwsh.exe");
        fs::create_dir_all(msix.parent().unwrap())?;
        fs::write(&msix, b"")?;
        assert_eq!(
            choose_shell(vec![msix.clone(), system.clone()]),
            Some(system)
        );
        // If MSIX is the only shell installed, still allow startup (finish kills it by handle).
        assert_eq!(choose_shell(vec![msix.clone()]), Some(msix));
        Ok(())
    }

    #[test]
    fn choose_shell_resolves_pwsh_symlink_into_windows_apps() -> Result<()> {
        let dir = tempfile::TempDir::new()?;
        let msix = dir.path().join("WindowsApps").join("pwsh.exe");
        let link = dir.path().join("ProgramFiles").join("pwsh.exe");
        let system = dir.path().join("powershell.exe");
        fs::create_dir_all(msix.parent().unwrap())?;
        fs::create_dir_all(link.parent().unwrap())?;
        fs::write(&msix, b"")?;
        fs::write(&system, b"")?;
        if std::os::windows::fs::symlink_file(&msix, &link).is_err() {
            // File symlinks require Developer Mode or SeCreateSymbolicLinkPrivilege.
            return Ok(());
        }
        assert!(is_windows_apps_shell(&link));
        assert_eq!(choose_shell(vec![link, system.clone()]), Some(system));
        Ok(())
    }

    #[test]
    fn finish_terminates_non_job_shell_and_sweeps_only_job_members() -> Result<()> {
        let mut limits = ExtendedLimitInfo::new();
        limits.limit_kill_on_job_close();
        // Do not assign the shared test runner to a kill-on-close Job; only assign one fixture child.
        let clients = Clients(Job::create_with_limit_info(&limits)?);

        let mut job_member = ProcessGuard(sleeper());
        clients
            .0
            .assign_process(job_member.0.as_raw_handle() as isize)?;
        let mut unrelated = ProcessGuard(sleeper());

        let mut cmd = CommandBuilder::new(ping_command());
        cmd.args(["-n", "60", "127.0.0.1"]);
        let pair = native_pty_system().openpty(PtySize::default())?;
        let mut shell = PtyChildGuard(pair.slave.spawn_command(cmd)?);
        drop(pair.slave);
        // Keep `pair.master` open until `finish` returns so ConPTY teardown cannot kill the shell for us.

        assert!(in_job(job_member.0.as_raw_handle(), &clients.0));
        let shell_handle = shell.0.as_raw_handle().context("shell handle")?;
        assert!(!in_job(shell_handle, &clients.0));
        assert!(!exited(shell.0.as_mut())?);

        let start = Instant::now();
        clients.finish(shell.0.as_mut())?;
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "finish blocked waiting on a non-Job shell"
        );
        assert!(exited(shell.0.as_mut())?);

        let deadline = Instant::now() + Duration::from_secs(2);
        while job_member.0.try_wait()?.is_none() {
            assert!(Instant::now() < deadline, "Job member survived finish");
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            unrelated.0.try_wait()?.is_none(),
            "unrelated non-Job process was killed"
        );
        Ok(())
    }
}
