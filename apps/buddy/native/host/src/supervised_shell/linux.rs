use std::{
    fs,
    io::{self, Write},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use super::{Request, Transport};
use rustix::{
    io::Errno,
    process::{
        Pid, PidfdFlags, Signal, WaitOptions, kill_process, pidfd_open, pidfd_send_signal,
        set_child_subreaper, wait, waitpid,
    },
};

pub(super) struct Supervision;

pub(super) fn initialize() -> io::Result<Supervision> {
    set_child_subreaper(Pid::from_raw(1))?;
    Ok(Supervision)
}

pub(super) fn identity(_supervision: &Supervision) -> io::Result<serde_json::Value> {
    let stat = fs::read_to_string("/proc/self/stat")?;
    let start = stat
        .rsplit_once(')')
        .and_then(|(_, fields)| fields.split_whitespace().nth(19))
        .ok_or(io::ErrorKind::InvalidData)?;
    Ok(
        serde_json::json!({"version":2,"pid":std::process::id(),"startTime":start,"bootId":fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim()}),
    )
}

pub(super) fn run(
    _supervision: &Supervision,
    request: &Request,
    cancelled: &AtomicBool,
    receipt: Option<&super::receipt::Receipt>,
) -> io::Result<i32> {
    let result = execute(request, cancelled);
    cleanup()?;
    if let Some(receipt) = receipt {
        receipt.release()?;
    }
    super::released();
    result
}

fn execute(request: &Request, cancelled: &AtomicBool) -> io::Result<i32> {
    if cancelled.load(Ordering::Acquire) {
        return Err(io::ErrorKind::Interrupted.into());
    }
    let stdin_transport = matches!(request.command_transport, Transport::Stdin);
    let mut command = Command::new(&request.shell);
    command.args(&request.args).env_clear();
    if request.wsl_environment {
        if std::env::current_dir()? != std::path::Path::new(&request.cwd) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        for key in [
            "WSL_DISTRO_NAME",
            "WSL_INTEROP",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
    } else {
        command.current_dir(&request.cwd);
    }
    command
        .envs(&request.environment)
        .stdin(if stdin_transport {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::inherit())
        .stderr(Stdio::piped());
    if !stdin_transport {
        command.arg(&request.command);
    }
    let mut child = command.spawn()?;
    let error_output = child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
    let output = std::thread::spawn(move || io::copy(&mut { error_output }, &mut io::stdout()));
    let input = if stdin_transport {
        let mut stdin = child.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let script = request.command.clone();
        Some(std::thread::spawn(move || {
            stdin.write_all(script.as_bytes())
        }))
    } else {
        None
    };
    let result = loop {
        if cancelled.load(Ordering::Acquire) {
            break Err(io::ErrorKind::Interrupted.into());
        }
        if let Some(status) = child.try_wait()? {
            break Ok(status.code().unwrap_or(128));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    if cleanup()? && request.wsl_environment {
        eprintln!(
            "{}",
            serde_json::json!({"type":"children_reaped","protocol":1})
        );
    }
    // The reaper has closed inherited pipes; joining cannot be held open by a detached descendant.
    output.join().map_err(|_| io::ErrorKind::Other)??;
    if let Some(input) = input {
        let _ = input.join();
    }
    result
}

fn cleanup() -> io::Result<bool> {
    let mut reaped = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        // ECHILD proves release even on Linux kernels without the optional
        // /proc/.../children file. Only live children require enumeration.
        match wait(WaitOptions::NOHANG) {
            Err(Errno::CHILD) => return Ok(reaped),
            Ok(Some(_)) => {
                reaped = true;
                continue;
            }
            Ok(None) => {}
            Err(Errno::INTR) => continue,
            Err(error) => return Err(error.into()),
        }
        let path = format!("/proc/self/task/{}/children", std::process::id());
        match fs::read_to_string(path) {
            Ok(children) => {
                for child in children.split_whitespace() {
                    let pid = child
                        .parse::<i32>()
                        .ok()
                        .and_then(Pid::from_raw)
                        .ok_or(io::ErrorKind::InvalidData)?;
                    match kill_process(pid, Signal::KILL) {
                        Ok(()) | Err(Errno::SRCH) => {}
                        Err(error) => return Err(error.into()),
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                cleanup_without_children_file(&mut reaped, deadline)?;
            }
            Err(error) => return Err(error),
        }
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

// Some Linux kernels omit CONFIG_PROC_CHILDREN. Numeric directory names are
// candidates only. Never open a handle until the kernel proves ownership, then
// recheck after pinning the process so PID reuse cannot redirect the signal.
fn cleanup_without_children_file(reaped: &mut bool, deadline: Instant) -> io::Result<()> {
    for entry in fs::read_dir("/proc")? {
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let Some(pid) = entry?
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<i32>().ok())
            .filter(|pid| *pid > 0)
            .and_then(Pid::from_raw)
        else {
            continue;
        };
        if !live_child(pid, reaped)? {
            continue;
        }
        let fd = match pidfd_open(pid, PidfdFlags::empty()) {
            Ok(fd) => fd,
            Err(Errno::SRCH) => continue,
            Err(error) => return Err(error.into()),
        };
        if live_child(pid, reaped)? {
            match pidfd_send_signal(fd, Signal::KILL) {
                Ok(()) | Err(Errno::SRCH) => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(())
}

fn live_child(pid: Pid, reaped: &mut bool) -> io::Result<bool> {
    loop {
        match waitpid(Some(pid), WaitOptions::NOHANG) {
            Ok(None) => return Ok(true),
            Ok(Some(_)) => {
                *reaped = true;
                return Ok(false);
            }
            Err(Errno::CHILD) => return Ok(false),
            Err(Errno::INTR) => continue,
            Err(error) => return Err(error.into()),
        }
    }
}
