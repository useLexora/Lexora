use std::{
    env, io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::PathBuf,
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
        loop {
            let mut clients = self
                .0
                .query_process_id_list()
                .context("enumerate terminal Job clients")?
                .into_iter()
                .filter(|id| *id != std::process::id() as usize)
                .peekable();
            if clients.peek().is_none() {
                break;
            }
            let mut failure = None;
            for id in clients {
                if let Err(error) = self.terminate_client(id.try_into()?) {
                    failure = Some(error.context(format!("terminate terminal Job client {id}")));
                }
            }
            if start.elapsed() >= Duration::from_secs(5) {
                return Err(
                    failure.unwrap_or_else(|| anyhow::anyhow!("terminal Job did not empty"))
                );
            }
            thread::sleep(Duration::from_millis(10));
        }
        Ok(child.wait()?)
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

pub fn shell() -> Result<CommandBuilder> {
    let shell = env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(r"PowerShell\7\pwsh.exe"))
        .filter(|p| p.is_file())
        .or_else(|| {
            env::var_os("SystemRoot")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        })
        .context("no system PowerShell path")?;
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

pub fn exited(child: &mut Shell) -> Result<bool> {
    let handle = child.as_raw_handle().context("missing shell handle")?;
    // SAFETY: This exact shell handle remains live across the nonblocking wait.
    match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::Error::last_os_error().into()),
    }
}
