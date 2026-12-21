use std::{
    io::{self, BufRead, Read, Write},
    sync::{
        Arc,
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
    },
    thread,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use portable_pty::{Child, CommandBuilder, MasterPty, PtyPair, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};

#[cfg(unix)]
#[path = "unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;

mod input;
mod ssh_askpass;
use input::InputQueue;

type Shell = dyn Child + Send + Sync;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
    Close {},
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Event {
    Ready,
    Data { data: String },
    Exit { code: u32 },
}

impl Event {
    fn emit(&self) -> Result<()> {
        let mut out = io::stdout().lock();
        serde_json::to_writer(&mut out, self)?;
        out.write_all(b"\n")?;
        out.flush()?;
        Ok(())
    }
}

enum Control {
    Input(String),
    Resize(PtySize),
    Stop(Result<()>),
}

fn read_requests(control: &SyncSender<Control>) -> Result<()> {
    const MAX_FRAME: usize = 1024 * 1024;
    let mut stdin = io::stdin().lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        if stdin
            .by_ref()
            .take(MAX_FRAME as u64 + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        ensure!(
            line.len() <= MAX_FRAME && line.last() == Some(&b'\n'),
            "invalid terminal frame"
        );
        match serde_json::from_slice(&line).context("invalid terminal request")? {
            Request::Input { data } => control.send(Control::Input(data))?,
            Request::Resize { cols, rows } => {
                ensure!(
                    (1..=32767).contains(&cols) && (1..=32767).contains(&rows),
                    "invalid terminal size"
                );
                control.send(Control::Resize(PtySize {
                    cols,
                    rows,
                    ..Default::default()
                }))?;
            }
            Request::Close {} => return Ok(()),
        }
    }
}

fn stream_output(mut reader: impl Read) -> Result<()> {
    let mut buf = [0; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => Event::Data {
                data: STANDARD.encode(&buf[..n]),
            }
            .emit()?,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.into()),
        }
    }
}

fn supervise(
    child: &mut Shell,
    master: &dyn MasterPty,
    input: &InputQueue,
    control: Receiver<Control>,
) -> Result<()> {
    while !platform::exited(child)? {
        match control.recv_timeout(Duration::from_millis(100)) {
            Ok(Control::Stop(result)) => return result,
            Ok(Control::Input(data)) => input.push(&data)?,
            Ok(Control::Resize(size)) => master.resize(size)?,
            Err(RecvTimeoutError::Timeout) => (),
            Err(RecvTimeoutError::Disconnected) => bail!("terminal control disconnected"),
        }
    }
    Ok(())
}

fn start() -> Result<u32> {
    ensure!(
        std::env::args_os().len() == 1,
        "terminal takes no arguments"
    );
    #[cfg(windows)]
    platform::initialize()?;
    let command = platform::shell()?;
    let pair = native_pty_system().openpty(PtySize::default())?;
    let clients = platform::Clients::new()?;
    // Keep the Windows kill-on-close Job until the final event has been flushed.
    finish(run(command, pair, &clients))
}

fn run(command: CommandBuilder, pair: PtyPair, clients: &platform::Clients) -> Result<u32> {
    let reader = pair.master.try_clone_reader()?;
    let writer = pair.master.take_writer()?;
    #[cfg(target_os = "linux")]
    let (mut command, _bash_init) = platform::with_bash_integration(command);
    #[cfg(target_os = "linux")]
    let _zsh_init = platform::init_zsh(&mut command);
    let mut child = pair.slave.spawn_command(command)?;
    drop(pair.slave);

    let (control, events) = mpsc::sync_channel(64);
    let input = Arc::new(InputQueue::default());
    let ready = Event::Ready.emit();
    let output_control = control.clone();
    let (drained, drain) = mpsc::channel();
    thread::spawn(move || {
        if let Err(error) = stream_output(reader) {
            let _ = output_control.send(Control::Stop(Err(error)));
        }
        let _ = drained.send(());
    });
    let write_control = control.clone();
    let keystrokes = Arc::clone(&input);
    thread::spawn(move || {
        if let Err(error) = keystrokes.write_to(writer) {
            let _ = write_control.send(Control::Stop(Err(error)));
        }
    });
    thread::spawn(move || {
        let result = read_requests(&control);
        let _ = control.send(Control::Stop(result));
    });

    let result =
        ready.and_then(|()| supervise(child.as_mut(), pair.master.as_ref(), &input, events));
    let status = clients
        .finish(child.as_mut())
        .unwrap_or_else(|error| finish(Err(error)));
    // UnixMasterWriter::drop injects a newline and EOF. Do not release it while the shell is live.
    input.close();
    drop(pair.master);
    drain
        .recv_timeout(Duration::from_secs(3))
        .context("terminal output did not drain")?;
    result?;
    Ok(status.exit_code())
}

fn finish(result: Result<u32>) -> ! {
    let (code, failed) = match result {
        Ok(code) => (code, false),
        Err(error) => {
            eprintln!("terminal: {error:#}");
            (1, true)
        }
    };
    let sent = Event::Exit { code }.emit();
    std::process::exit(i32::from(failed || sent.is_err()));
}

fn main() {
    if ssh_askpass::requested() {
        std::process::exit(i32::from(ssh_askpass::answer().is_err()));
    }
    finish(start())
}
