use std::{
    fs,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tempfile::TempDir;

const TIMEOUT: Duration = Duration::from_secs(15);

struct Terminal {
    directory: TempDir,
    child: Child,
    input: Option<ChildStdin>,
    lines: Receiver<String>,
    bytes: Vec<u8>,
}

impl Terminal {
    fn open() -> Self {
        let directory = TempDir::new().unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_lexora-buddy-terminal"));
        #[cfg(unix)]
        command
            .env("SHELL", "/bin/sh")
            .env("HOME", directory.path())
            .env_remove("ENV")
            .env_remove("BASH_ENV")
            .env("HISTFILE", "/dev/null");
        let mut child = command
            .current_dir(directory.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take();
        let output = child.stdout.take().unwrap();
        let (sender, lines) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(output).lines() {
                if sender.send(line.unwrap()).is_err() {
                    break;
                }
            }
        });
        let mut terminal = Self {
            directory,
            child,
            input,
            lines,
            bytes: Vec::new(),
        };
        assert_eq!(terminal.next(TIMEOUT), json!({"type":"ready"}));
        terminal
    }

    fn send(&mut self, value: Value) {
        let input = self.input.as_mut().unwrap();
        writeln!(input, "{value}").unwrap();
        input.flush().unwrap();
    }

    fn input(&mut self, text: &str) {
        self.send(json!({"type":"input","data":text}));
    }

    fn next(&mut self, timeout: Duration) -> Value {
        let line = self.lines.recv_timeout(timeout).unwrap_or_else(|e| {
            panic!(
                "terminal output: {e} ({:?})",
                String::from_utf8_lossy(&self.bytes)
            )
        });
        self.decode(&line)
    }

    fn decode(&mut self, line: &str) -> Value {
        let event: Value = serde_json::from_str(line).unwrap();
        if event["type"] == "data" {
            let data = STANDARD.decode(event["data"].as_str().unwrap()).unwrap();
            let from = self.bytes.len().saturating_sub(3);
            self.bytes.extend(data);
            if self.bytes[from..].windows(4).any(|w| w == b"\x1b[6n") && self.input.is_some() {
                self.input("\x1b[1;1R");
            }
        }
        event
    }

    fn wait_file(&mut self, name: &str) -> String {
        let deadline = Instant::now() + TIMEOUT;
        let path = self.directory.path().join(name);
        loop {
            if let Ok(s) = fs::read_to_string(&path)
                && !s.is_empty()
            {
                return s;
            }
            assert!(
                Instant::now() < deadline,
                "missing {name}: {:?}",
                String::from_utf8_lossy(&self.bytes)
            );
            // Pump ConPTY cursor requests even when a marker has not yet been written.
            if let Ok(line) = self.lines.recv_timeout(Duration::from_millis(20)) {
                let event = self.decode(&line);
                assert_eq!(event["type"], "data", "{event}");
            }
        }
    }

    fn exit(&mut self) -> u64 {
        let start = Instant::now();
        loop {
            let e = self.next(TIMEOUT.saturating_sub(start.elapsed()));
            if e["type"] == "exit" {
                assert!(self.child.wait().unwrap().success());
                assert!(self.lines.recv_timeout(Duration::from_secs(1)).is_err());
                return e["code"].as_u64().unwrap();
            }
            assert_eq!(e["type"], "data");
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.input.take();
        let start = Instant::now();
        while matches!(self.child.try_wait(), Ok(None)) && start.elapsed() < Duration::from_secs(6)
        {
            thread::sleep(Duration::from_millis(10));
        }
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[test]
fn interactive_tty_starts_in_cwd_resizes_and_drains_before_exit() {
    let mut terminal = Terminal::open();
    terminal.send(json!({"type":"resize", "cols":93, "rows":31}));
    #[cfg(unix)]
    terminal.input("test -t 0 && test -t 1 && stty size > size; printf '\\377\\376'; exit 23\r");
    #[cfg(windows)]
    terminal.input("if (![Console]::IsInputRedirected -and ![Console]::IsOutputRedirected) { [IO.File]::WriteAllText((Join-Path $pwd 'size'), \"$([Console]::WindowHeight) $([Console]::WindowWidth)\") }; exit 23\r");
    assert_eq!(terminal.exit(), 23);
    assert_eq!(
        fs::read_to_string(terminal.directory.path().join("size"))
            .unwrap()
            .trim(),
        "31 93"
    );
    #[cfg(unix)]
    assert!(terminal.bytes.windows(2).any(|w| w == [255, 254]));
}

#[test]
fn ctrl_c_interrupts_the_foreground_command_but_not_the_shell() {
    let mut terminal = Terminal::open();
    #[cfg(unix)]
    terminal.input("sh -c 'echo start > running; exec sleep 60'\r");
    #[cfg(windows)]
    terminal
        .input("function prompt { [IO.File]::WriteAllText((Join-Path $pwd 'resumed'), 'ready'); '> ' }; [IO.File]::WriteAllText((Join-Path $pwd 'running'), 'start'); Start-Sleep 60\r");
    terminal.wait_file("running");
    terminal.input("\u{3}");
    #[cfg(windows)]
    terminal.wait_file("resumed");
    terminal.input("exit 42\r");
    assert_eq!(terminal.exit(), 42);
}

#[cfg(unix)]
fn live(pid: i32) -> bool {
    use rustix::process::{Pid, test_kill_process};
    test_kill_process(Pid::from_raw(pid).unwrap()).is_ok()
}

#[cfg(windows)]
fn live(pid: i32) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, WAIT_TIMEOUT},
        System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
    };
    // SAFETY: This read-only probe opens only the exact fixture PID and closes any handle acquired.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid as u32);
        if handle.is_null() {
            return false;
        }
        let active = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
        CloseHandle(handle);
        active
    }
}

fn cleanup_job(eof: bool) {
    let mut terminal = Terminal::open();
    #[cfg(unix)]
    terminal.input("stty raw -echo; sleep 60 & echo $! > background; sh -c 'echo $$ > foreground; exec sleep 60'\r");
    #[cfg(windows)]
    terminal.input("$p = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -WindowStyle Hidden -PassThru; [IO.File]::WriteAllText((Join-Path $pwd 'background'), [string]$p.Id); [IO.File]::WriteAllText((Join-Path $pwd 'foreground'), [string]$PID); Start-Sleep 60\r");
    let pids = ["background", "foreground"]
        .map(|name| terminal.wait_file(name).trim().parse::<i32>().unwrap());
    assert!(pids.iter().all(|p| live(*p)));
    #[cfg(unix)]
    for _ in 0..128 {
        terminal.input(&"x".repeat(4096));
    }
    if eof {
        terminal.input.take();
    } else {
        terminal.send(json!({"type":"close"}));
    }
    terminal.exit();
    let start = Instant::now();
    while pids.iter().any(|p| live(*p)) {
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "surviving terminal fixture: {pids:?}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(unix)]
#[test]
fn paste_burst_is_delivered_without_dropping_input_or_exiting_the_session() {
    let mut terminal = Terminal::open();
    terminal.input(
        "stty raw -echo; printf start > receiving; head -c 1048576 > payload; stty sane; exit 37\r",
    );
    terminal.wait_file("receiving");
    let chunk = "abcd".repeat(1024);
    for _ in 0..256 {
        terminal.input(&chunk);
    }
    assert_eq!(terminal.exit(), 37);
    assert_eq!(
        fs::read(terminal.directory.path().join("payload")).unwrap(),
        chunk.repeat(256).as_bytes()
    );
}

#[test]
fn close_releases_foreground_and_background_jobs() {
    cleanup_job(false);
}

#[test]
fn stdin_eof_releases_foreground_and_background_jobs() {
    cleanup_job(true);
}
