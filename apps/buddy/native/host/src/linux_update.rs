use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::fd::AsFd,
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{FlockOperation, flock},
    process::{Pid, PidfdFlags, geteuid, pidfd_open},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const LOCK: &str = "/run/lexora-buddy-update.lock";
const EXECUTABLE: &str = "/opt/lexora-buddy/lexora-buddy";
const CORE_EXECUTABLE: &str = "/opt/lexora-buddy/resources/lexora-runtime/node";

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    Pacman,
    Deb,
    Rpm,
}

impl Format {
    fn manager(&self) -> &'static str {
        match self {
            Self::Pacman => "/usr/bin/pacman",
            Self::Deb => "/usr/bin/apt-get",
            Self::Rpm => "/usr/bin/dnf",
        }
    }

    fn arguments(&self) -> &'static [&'static str] {
        match self {
            Self::Pacman => &["-U", "--noconfirm", "--"],
            Self::Deb => &["install", "--assume-yes", "--"],
            Self::Rpm => &["install", "--assumeyes"],
        }
    }

    fn extension(&self) -> &'static str {
        match self {
            Self::Pacman => ".pkg.tar.zst",
            Self::Deb => ".deb",
            Self::Rpm => ".rpm",
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Installation {
    format: Format,
    package: PathBuf,
    sha256: String,
    size: u64,
    parent: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    core: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Handoff {
    installation: Installation,
    version: String,
    receipt: PathBuf,
    log: PathBuf,
    arguments: Vec<String>,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "UPDATE_INSTALL_INVALID")
}

fn read_line(reader: &mut impl BufRead) -> io::Result<String> {
    let mut line = String::new();
    reader.take(65_537).read_line(&mut line)?;
    if line.len() > 65_536 || !line.ends_with('\n') {
        return Err(invalid());
    }
    Ok(line)
}

fn send(writer: &mut impl Write, value: &str) -> io::Result<()> {
    writeln!(writer, "{value}")?;
    writer.flush()
}

pub fn installation_active() -> io::Result<bool> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(LOCK)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    match flock(&file, FlockOperation::NonBlockingLockShared) {
        Ok(()) => Ok(false),
        Err(rustix::io::Errno::WOULDBLOCK) => Ok(true),
        Err(error) => Err(error.into()),
    }
}

pub fn launch_supervisor() -> io::Result<()> {
    if geteuid().is_root() {
        return Err(invalid());
    }
    let mut command = supervisor_command(&std::env::current_exe()?);
    // The systemd-run client stays alive until the update finishes. Inheriting Chromium's
    // crash handler socket here would keep Core's host output pipes open until then too.
    close_inherited_on_exec()?;
    Err(command.exec())
}

fn supervisor_command(helper: &Path) -> Command {
    let mut command = Command::new("/usr/bin/systemd-run");
    command
        .args([
            "--user",
            "--pipe",
            "--wait",
            "--collect",
            "--quiet",
            "--property=Type=exec",
        ])
        .arg(format!("--unit=lexora-update-{}", uuid::Uuid::new_v4()))
        .args(["--", "/usr/bin/env", "-i"]);
    // These assignments are visible in the unit command line. In particular, do not
    // forward inherited proxy URLs, arbitrary user variables, or loader flags.
    for key in [
        "HOME",
        "LANG",
        "LC_ALL",
        "USER",
        "LOGNAME",
        "PATH",
        "TZ",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_RUNTIME_DIR",
        "XDG_SESSION_ID",
        "XDG_SESSION_TYPE",
        "XDG_CURRENT_DESKTOP",
        "KDE_SESSION_VERSION",
        "DESKTOP_SESSION",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "DBUS_SESSION_BUS_ADDRESS",
        "LEXORA_HOME",
        "LEXORA_BUDDY_PROFILE",
    ] {
        if let Some(value) = std::env::var_os(key) {
            let mut assignment = std::ffi::OsString::from(format!("{key}="));
            assignment.push(value);
            command.arg(assignment);
        }
    }
    command.arg(helper).arg("--supervise-linux-update");
    command
}

fn close_inherited_on_exec() -> io::Result<()> {
    for entry in fs::read_dir("/proc/self/fd")? {
        let fd: i32 = entry?
            .file_name()
            .to_str()
            .and_then(|s| s.parse().ok())
            .ok_or_else(invalid)?;
        if fd > 2 {
            // SAFETY: this single-threaded launcher is about to exec. F_SETFD takes an integer;
            // descriptors remain valid in this process, including the directory being iterated.
            if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

pub fn supervise() -> io::Result<()> {
    if geteuid().is_root() {
        return Err(invalid());
    }
    let mut input = io::stdin().lock();
    let handoff: Handoff = serde_json::from_str(&read_line(&mut input)?)?;
    let parent = i32::try_from(handoff.installation.parent)
        .ok()
        .and_then(Pid::from_raw)
        .ok_or_else(invalid)?;
    let parent_fd = pidfd_open(parent, PidfdFlags::empty())?;
    let log = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&handoff.log)?;
    let mut child = Command::new("/usr/bin/pkexec")
        .arg("--disable-internal-agent")
        .arg(std::env::current_exe()?)
        .arg("--install-linux-update")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(log)
        .spawn()?;
    let mut child_input = child.stdin.take().ok_or_else(invalid)?;
    let mut output = BufReader::new(child.stdout.take().ok_or_else(invalid)?);
    let sent = send(
        &mut child_input,
        &serde_json::to_string(&handoff.installation)?,
    )
    .is_ok();
    let ready = sent && read_line(&mut output).is_ok_and(|line| line == "ready\n");
    if !ready {
        drop(child_input);
        let cancelled = child.wait()?.code() == Some(126);
        return send(
            &mut io::stdout().lock(),
            if cancelled { "cancelled" } else { "failed" },
        );
    }
    send(&mut io::stdout().lock(), "ready")?;
    if !read_line(&mut input).is_ok_and(|line| line == "commit\n") {
        drop(child_input);
        child.wait()?;
        return Ok(());
    }
    send(&mut child_input, "commit")?;
    drop(child_input);
    let failure = if child.wait()?.success() {
        None
    } else {
        Some(installation_error(&mut output))
    };
    // Publish before the next Host reads the receipt. A failed installation should still
    // return the user to the old application; a failed reopen must not trigger a reinstall.
    let receipt = write_receipt(&handoff, failure, false);
    if exited(&parent_fd, 0)? {
        let mut launcher = Command::new(EXECUTABLE);
        launcher.args(&handoff.arguments).current_dir("/");
        if !reopen(&mut launcher) {
            let updated = write_receipt(&handoff, failure, true);
            notify_reopen_failure(failure.is_none());
            updated?;
            return Err(io::Error::other("UPDATE_REOPEN_FAILED"));
        }
    }
    receipt
}

fn installation_error(output: &mut impl BufRead) -> &'static str {
    match read_line(output).as_deref() {
        Ok("application-running\n") => "application-running",
        Ok("exit-timeout\n") => "exit-timeout",
        Ok("package-manager\n") => "package-manager",
        _ => "unknown",
    }
}

fn exited(fd: &impl AsFd, seconds: i64) -> io::Result<bool> {
    let mut fds = [PollFd::new(fd, PollFlags::IN)];
    poll(
        &mut fds,
        Some(&Timespec {
            tv_sec: seconds,
            tv_nsec: 0,
        }),
    )?;
    Ok(fds[0].revents().contains(PollFlags::IN))
}

fn reopen(launcher: &mut Command) -> bool {
    launcher
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn notify_reopen_failure(installed: bool) {
    let chinese = std::env::var("LC_ALL")
        .or_else(|_| std::env::var("LANG"))
        .is_ok_and(|locale| locale.starts_with("zh"));
    let message = match (installed, chinese) {
        (true, true) => {
            "系统已完成安装，但未能自动打开应用。请手动打开 Lexora Buddy，在“设置 → 关于”确认版本。"
        }
        (false, true) => {
            "更新未完成，应用也未能自动打开。请手动打开 Lexora Buddy，在“设置 → 关于”查看更新。"
        }
        (true, false) => {
            "Installation finished, but the app did not reopen. Open Lexora Buddy and check the version in Settings → About."
        }
        (false, false) => {
            "The update did not finish and the app did not reopen. Open Lexora Buddy and review the update in Settings → About."
        }
    };
    // The desktop may be unavailable. Keep the receipt even if no notification daemon exists.
    let _ = Command::new("/usr/bin/notify-send")
        .args(["Lexora Buddy", message])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn write_receipt(handoff: &Handoff, failure: Option<&str>, reopen_failed: bool) -> io::Result<()> {
    let temporary = handoff.receipt.with_extension("tmp");
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&temporary)?;
    let mut receipt = serde_json::json!({
        "version": handoff.version,
        "outcome": if failure.is_some() { "failed" } else { "installed" },
        "unread": true,
    });
    if let Some(reason) = failure {
        receipt["reason"] = reason.into();
    }
    if reopen_failed {
        receipt["reopenFailed"] = true.into();
    }
    serde_json::to_writer(&mut file, &receipt)?;
    file.sync_all()?;
    fs::rename(temporary, &handoff.receipt)
}

pub fn install() -> io::Result<()> {
    if !geteuid().is_root() {
        return Err(invalid());
    }
    let uid: u32 = std::env::var("PKEXEC_UID")
        .map_err(|_| invalid())?
        .parse()
        .map_err(|_| invalid())?;
    if uid == 0 {
        return Err(invalid());
    }
    let mut input = io::stdin().lock();
    let installation: Installation = serde_json::from_str(&read_line(&mut input)?)?;
    let parent_fd = application_fd(installation.parent, uid, EXECUTABLE)?;
    let core_fd = installation
        .core
        .map(|pid| application_fd(pid, uid, CORE_EXECUTABLE))
        .transpose()?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o644)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(LOCK)?;
    lock.set_permissions(fs::Permissions::from_mode(0o644))?;
    flock(&lock, FlockOperation::NonBlockingLockExclusive)?;
    let staged = stage_package(&installation, uid)?;
    send(&mut io::stdout().lock(), "ready")?;
    if read_line(&mut input)? != "commit\n" {
        return Err(invalid());
    }
    eprintln!("UPDATE_INSTALL_COMMITTED");
    wait_for_exit(&parent_fd, 120)?;
    if let Some(core) = core_fd {
        wait_for_exit(&core, 45)?;
    }
    // Never replace a package still in use by another session or a utility process.
    ensure_application_stopped()?;
    let _ = send(&mut io::stdout().lock(), "package-manager");
    eprintln!("UPDATE_PACKAGE_MANAGER_STARTED");
    let status = Command::new(installation.format.manager())
        .args(installation.format.arguments())
        .arg(&staged.file)
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LANG", "C.UTF-8")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::from(io::stderr().as_fd().try_clone_to_owned()?))
        .stderr(Stdio::inherit())
        .status()?;
    if !status.success() {
        return Err(io::Error::other("UPDATE_PACKAGE_MANAGER_FAILED"));
    }
    Ok(())
}

fn application_fd(pid: u32, uid: u32, executable: &str) -> io::Result<std::os::fd::OwnedFd> {
    let process = i32::try_from(pid)
        .ok()
        .and_then(Pid::from_raw)
        .ok_or_else(invalid)?;
    let fd = pidfd_open(process, PidfdFlags::empty())?;
    let proc = PathBuf::from(format!("/proc/{pid}"));
    if fs::metadata(&proc)?.uid() != uid
        || fs::read_link(proc.join("exe"))? != Path::new(executable)
        || exited(&fd, 0)?
    {
        return Err(invalid());
    }
    Ok(fd)
}

fn wait_for_exit(fd: &impl AsFd, seconds: i64) -> io::Result<()> {
    if exited(fd, seconds)? {
        return Ok(());
    }
    let _ = send(&mut io::stdout().lock(), "exit-timeout");
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "UPDATE_EXIT_TIMEOUT",
    ))
}

fn ensure_application_stopped() -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(15);
    while application_running()? {
        if Instant::now() >= deadline {
            let _ = send(&mut io::stdout().lock(), "application-running");
            return Err(io::Error::other("UPDATE_APPLICATION_RUNNING"));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

fn application_running() -> io::Result<bool> {
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|value| value.parse::<u32>().is_ok())
        {
            match fs::read_link(entry.path().join("exe")) {
                Ok(path) if path == Path::new(EXECUTABLE) || path == Path::new(CORE_EXECUTABLE) => {
                    return Ok(true);
                }
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
        }
    }
    Ok(false)
}

struct StagedPackage {
    directory: PathBuf,
    file: PathBuf,
}

impl Drop for StagedPackage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn stage_package(installation: &Installation, uid: u32) -> io::Result<StagedPackage> {
    let name = installation
        .package
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(invalid)?;
    if !installation.package.is_absolute()
        || !name.starts_with("Lexora-Buddy-")
        || !name.ends_with(installation.format.extension())
        || installation.sha256.len() != 64
        || !installation
            .sha256
            .bytes()
            .all(|value| value.is_ascii_hexdigit())
        || installation.size == 0
        || installation.size > 2 * 1024 * 1024 * 1024
    {
        return Err(invalid());
    }
    let mut source = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&installation.package)?;
    let metadata = source.metadata()?;
    if !metadata.is_file() || metadata.uid() != uid || metadata.len() != installation.size {
        return Err(invalid());
    }
    let directory = PathBuf::from(format!(
        "/var/tmp/lexora-buddy-update-{}",
        uuid::Uuid::new_v4()
    ));
    fs::DirBuilder::new().mode(0o700).create(&directory)?;
    let staged = StagedPackage {
        file: directory.join(name),
        directory,
    };
    let mut target = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&staged.file)?;
    let mut digest = Sha256::new();
    let mut size = 0_u64;
    let mut buffer = [0_u8; 65536];
    loop {
        let count = source.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > installation.size {
            return Err(invalid());
        }
        digest.update(&buffer[..count]);
        target.write_all(&buffer[..count])?;
    }
    if size != installation.size || format!("{:x}", digest.finalize()) != installation.sha256 {
        return Err(io::Error::other("UPDATE_PACKAGE_INVALID"));
    }
    target.sync_all()?;
    Ok(staged)
}

#[cfg(test)]
#[path = "../__tests__/linux_update.rs"]
mod tests;
