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
        Self::open_with(|_, _| {})
    }

    fn open_with(configure: impl FnOnce(&mut Command, &std::path::Path)) -> Self {
        let directory = TempDir::new().unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_lexora-buddy-terminal"));
        #[cfg(unix)]
        command
            .env("SHELL", "/bin/sh")
            .env("HOME", directory.path())
            .env_remove("ENV")
            .env_remove("BASH_ENV")
            .env("HISTFILE", "/dev/null");
        configure(&mut command, directory.path());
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

    #[cfg(target_os = "linux")]
    fn wait_output(&mut self, text: &str) {
        let start = Instant::now();
        while !self.bytes.windows(text.len()).any(|w| w == text.as_bytes()) {
            let event = self.next(TIMEOUT.saturating_sub(start.elapsed()));
            assert_eq!(event["type"], "data", "{event}");
        }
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
        self.exit_within(TIMEOUT)
    }

    fn exit_within(&mut self, timeout: Duration) -> u64 {
        let start = Instant::now();
        loop {
            let e = self.next(timeout.saturating_sub(start.elapsed()));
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

#[cfg(target_os = "linux")]
#[test]
fn bash_marks_only_visible_input_and_preserves_profile_editing_and_status() {
    let mut terminal = Terminal::open_with(|cmd, dir| {
        let tmp = dir.join("tmp");
        fs::create_dir(&tmp).unwrap();
        cmd.env("SHELL", "/bin/bash").env("TMPDIR", tmp);
        fs::write(
            dir.join(".bashrc"),
            r#"printf x >> loaded
PS1='fixture> '
PROMPT_COMMAND='printf "hook:%s" "$?"'
bind '"\C-x\C-g":"false"'
"#,
        )
        .unwrap();
    });
    let prompt = "\x1b]133;D\x07\x1b]133;A\x07fixture> \x1b]133;B\x07";
    terminal.wait_output(prompt);
    terminal.input("\x18\x07");
    terminal.wait_output(&format!("{prompt}false"));
    assert!(!String::from_utf8_lossy(&terminal.bytes).contains("\x1b]133;C"));
    terminal.input("\r");
    terminal.wait_output("\x1b]133;C\x07hook:1");
    terminal.input("printf 'status:%s' \"$?\"; read -rs -p 'hidden> ' value\r");
    terminal.wait_output("\x1b]133;C\x07status:1hidden> ");
    terminal.input("private-fixture\r");
    terminal.wait_output("hidden> hook:0");
    terminal.input("exit 29\r");
    assert_eq!(terminal.exit(), 29);
    assert_eq!(terminal.wait_file("loaded"), "x");
    let output = String::from_utf8_lossy(&terminal.bytes);
    assert!(!output.contains("private-fixture"));
    assert_eq!(output.matches("false").count(), 1);
    assert_eq!(output.matches("\x1b]133;C\x07").count(), 3);
    assert!(
        fs::read_dir(terminal.directory.path().join("tmp"))
            .unwrap()
            .next()
            .is_none()
    );
}

#[cfg(target_os = "linux")]
#[test]
fn bash_preserves_existing_markers_and_loads_profile_without_a_temp_directory() {
    for existing in [true, false] {
        let mut terminal = Terminal::open_with(|cmd, dir| {
            cmd.env("SHELL", "/bin/bash");
            let profile = if existing {
                cmd.env("TMPDIR", dir);
                r#"PS1='\[\e]633;A\a\]own> \[\e]633;B\a\]'"#
            } else {
                cmd.env("TMPDIR", dir.join("missing"));
                "PS1='own> '"
            };
            fs::write(dir.join(".bashrc"), profile).unwrap();
        });
        terminal.wait_output("own> ");
        terminal.input("exit 17\r");
        assert_eq!(terminal.exit(), 17);
        let output = String::from_utf8_lossy(&terminal.bytes);
        assert!(!output.contains("\x1b]133;"));
        assert_eq!(
            output.contains("\x1b]633;A\x07own> \x1b]633;B\x07"),
            existing
        );
    }
}

#[cfg(target_os = "linux")]
fn zsh_terminal(configure: impl FnOnce(&mut Command, &std::path::Path)) -> Option<Terminal> {
    let shell = ["/usr/bin/zsh", "/bin/zsh"]
        .into_iter()
        .find(|path| std::path::Path::new(path).is_file())?;
    Some(Terminal::open_with(|cmd, home| {
        let tmp = home.join("tmp");
        fs::create_dir(&tmp).unwrap();
        cmd.env("SHELL", shell)
            .env("TMPDIR", tmp)
            .env_remove("ZDOTDIR")
            .env_remove("LEXORA_ORIGINAL_ZDOTDIR");
        configure(cmd, home);
    }))
}

#[cfg(target_os = "linux")]
#[test]
fn zsh_honors_zdotdir_changes_and_preserves_editing_hooks_and_command_status() {
    let Some(mut terminal) = zsh_terminal(|cmd, home| {
        let first = home.join("first rc");
        let next = home.join("next rc");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&next).unwrap();
        cmd.env("ZDOTDIR", &first);
        fs::write(
            first.join(".zshenv"),
            r#"print -r -- "env:${ZDOTDIR:t}:$+LEXORA_ORIGINAL_ZDOTDIR" >> loaded
ZDOTDIR="$HOME/next rc"
"#,
        )
        .unwrap();
        fs::write(
            next.join(".zshrc"),
            r#"print -r -- "rc:${ZDOTDIR:t}" >> loaded
function precmd { PS1='z[%?]> ' }
function on_prompt { print -nr -- hook:$? }
precmd_functions+=(on_prompt)
bindkey -s '^X^G' 'false'
"#,
        )
        .unwrap();
    }) else {
        return;
    };
    terminal.wait_output("\x1b]133;D\x07\x1b]133;A\x07z[0]> \x1b]133;B\x07");
    assert_eq!(terminal.wait_file("loaded"), "env:first rc:0\nrc:next rc\n");
    terminal.input("\x18\x07");
    terminal.wait_output("false");
    assert!(!String::from_utf8_lossy(&terminal.bytes).contains("\x1b]133;C"));
    terminal.input("\r");
    terminal.wait_output("\x1b]133;D\x07\x1b]133;A\x07z[1]> \x1b]133;B\x07");
    assert!(String::from_utf8_lossy(&terminal.bytes).contains("hook:1"));
    terminal
        .input("print -r -- status:$?\rtrue | false | true\rprint -r -- pipeline:$pipestatus\r");
    terminal.wait_output("\x1b]133;C\x07pipeline:0 1 0");
    terminal.input("exit 19\r");
    assert_eq!(terminal.exit(), 19);
    let output = String::from_utf8_lossy(&terminal.bytes);
    assert!(output.contains("\x1b]133;C\x07status:1"));
    assert_eq!(output.matches("\x1b]133;B\x07").count(), 5);
    assert_eq!(output.matches("\x1b]133;C\x07").count(), 5);
}

#[cfg(target_os = "linux")]
#[test]
fn zsh_restores_unset_zdotdir_keeps_existing_integration_and_cleans_up_on_close() {
    let Some(mut terminal) = zsh_terminal(|_, home| {
        fs::write(home.join(".zshenv"), "print -r -- $+ZDOTDIR > loaded").unwrap();
        fs::write(
            home.join(".zshrc"),
            r#"PS1='own> '
function existing { print -nr -- $'\e]633;C\a' }
preexec_functions+=(existing)
"#,
        )
        .unwrap();
    }) else {
        return;
    };
    terminal.wait_output("own> ");
    assert_eq!(terminal.wait_file("loaded"), "0\n");
    let tmp = terminal.directory.path().join("tmp");
    assert!(fs::read_dir(&tmp).unwrap().next().is_some());
    terminal.input("print -r -- hello\r");
    terminal.wait_output("\x1b]633;C\x07hello");
    terminal.send(json!({"type":"close"}));
    terminal.exit();
    assert!(!String::from_utf8_lossy(&terminal.bytes).contains("\x1b]133;"));
    assert!(fs::read_dir(tmp).unwrap().next().is_none());
}

#[cfg(windows)]
#[test]
fn powershell_preserves_the_prompt_and_returns_the_line_without_printing_it() {
    let shell = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let script = format!(
        r#"$ErrorActionPreference = 'Stop'
New-Module -Name PSReadLine -ScriptBlock {{
    function PSConsoleHostReadLine {{ 'private-fixture' }}
}} | Import-Module
$original = prompt
{}
[Console]::Write((prompt).Replace($original, 'original'))
if ((PSConsoleHostReadLine) -cne 'private-fixture') {{ exit 23 }}
"#,
        include_str!("../src/integration.ps1")
    );
    let result = Command::new(shell)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &script,
        ])
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        result.stdout,
        b"\x1b]133;D\x07\x1b]133;A\x07original\x1b]133;B\x07\x1b]133;C\x07"
    );
}

#[test]
fn ctrl_c_interrupts_the_foreground_command_but_not_the_shell() {
    #[cfg(unix)]
    let mut terminal = Terminal::open();
    #[cfg(windows)]
    let mut terminal = Terminal::open_with(|command, _| {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP);
    });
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
    // Finish well before DesktopTerminalSession's 12s SIGKILL fallback; a hung shell must fail here.
    terminal.exit_within(Duration::from_secs(10));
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
