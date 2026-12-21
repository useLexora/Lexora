use std::{
    env,
    io::{self, Read, Write},
};

use anyhow::{Result, ensure};

pub fn requested() -> bool {
    env::args_os().len() == 2
        && env::var_os("LEXORA_SSH_ASKPASS_PIPE").is_some()
        && env::var_os("LEXORA_SSH_ASKPASS_TOKEN").is_some()
}

pub fn answer() -> Result<()> {
    ensure!(env::var("SSH_ASKPASS_REQUIRE")? == "force");
    ensure!(env::var_os("SSH_ASKPASS_PROMPT").is_none());
    let prompt = env::args_os().nth(1).unwrap_or_default();
    ensure!(prompt.to_string_lossy().trim_end().ends_with("password:"));
    let endpoint = env::var("LEXORA_SSH_ASKPASS_PIPE")?;
    let token = env::var("LEXORA_SSH_ASKPASS_TOKEN")?;
    ensure!(token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()));
    #[cfg(unix)]
    let mut stream = {
        use std::{os::unix::net::UnixStream, time::Duration};
        ensure!(endpoint.starts_with("/tmp/lexora-ssh-") && endpoint.ends_with("/askpass"));
        let socket = UnixStream::connect(endpoint)?;
        socket.set_read_timeout(Some(Duration::from_secs(15)))?;
        socket
    };
    #[cfg(windows)]
    let mut stream = {
        ensure!(endpoint.starts_with(r"\\.\pipe\lexora-ssh-"));
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(endpoint)?
    };
    #[cfg(unix)]
    let parent = rustix::process::getppid().map_or(0, |p| p.as_raw_nonzero().get());
    #[cfg(windows)]
    let parent = 0;
    writeln!(stream, "{token}:{parent}")?;
    let mut secret = Vec::new();
    stream.take(1025).read_to_end(&mut secret)?;
    ensure!((1..=1023).contains(&secret.len()));
    ensure!(!secret.iter().any(|b| matches!(b, b'\n' | b'\r' | 0)));
    let mut output = io::stdout().lock();
    output.write_all(&secret)?;
    secret.fill(0);
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}
