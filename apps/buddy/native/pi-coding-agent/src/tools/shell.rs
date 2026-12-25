use super::{
    Bound, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, check, definition, text_result, truncate_tail,
};
use async_trait::async_trait;
use lexora_agent_core::{Invocation, Tool};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

const HALF: usize = 512 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shell {
    Bash,
    PowerShell,
}

impl Shell {
    pub fn name(self) -> &'static str {
        match self {
            Self::Bash => "bash",
            Self::PowerShell => "powershell",
        }
    }
}

pub struct ShellRequest<'a> {
    pub dialect: Shell,
    pub command: &'a str,
    pub call_id: &'a str,
    pub timeout: Option<Duration>,
    pub signal: &'a CancellationToken,
    pub read_only: Option<bool>,
}

#[derive(Debug, Default)]
pub struct ShellExit {
    pub code: Option<i32>,
    /// Only a host-approved, successfully persisted output may be advertised.
    pub full_output_path: Option<String>,
}

/// The host controls working directory, approval, network access, timeout,
/// cancellation, and any full-output storage. It must settle the process before
/// returning. The borrowed callback cannot outlive the invocation.
#[async_trait]
pub trait ShellOperations: Send + Sync {
    async fn exec(
        &self,
        request: ShellRequest<'_>,
        on_data: &mut (dyn for<'chunk> FnMut(&'chunk [u8]) + Send),
    ) -> Result<ShellExit, String>;
}

#[derive(Default)]
struct Output {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    total: usize,
    newlines: usize,
    open: bool,
}

fn complete_utf8(bytes: &[u8]) -> &[u8] {
    match std::str::from_utf8(bytes) {
        Err(e) if e.error_len().is_none() => &bytes[..e.valid_up_to()],
        _ => bytes,
    }
}

fn aligned(bytes: &[u8]) -> &[u8] {
    let skip = bytes.iter().take_while(|b| **b & 0xc0 == 0x80).count();
    &bytes[skip..]
}

impl Output {
    fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.total += bytes.len();
        self.newlines += bytes.iter().filter(|b| **b == b'\n').count();
        self.open = bytes.last() != Some(&b'\n');
        let count = (HALF - self.head.len()).min(bytes.len());
        self.head.extend_from_slice(&bytes[..count]);
        let data = &bytes[count..];
        let extra = (self.tail.len() + data.len()).saturating_sub(HALF);
        self.tail.drain(..extra.min(self.tail.len()));
        self.tail.extend(&data[data.len().saturating_sub(HALF)..]);
    }

    fn display(&mut self, done: bool, path: Option<&str>) -> Value {
        let joined;
        let bytes = if self.total > 2 * HALF {
            aligned(self.tail.make_contiguous())
        } else if self.tail.is_empty() {
            self.head.as_slice()
        } else {
            joined = [self.head.as_slice(), self.tail.make_contiguous()].concat();
            &joined
        };
        Self::visible(
            bytes,
            done,
            path,
            self.total,
            self.newlines + usize::from(self.open),
        )
    }

    fn visible(bytes: &[u8], done: bool, path: Option<&str>, total: usize, lines: usize) -> Value {
        let data = String::from_utf8_lossy(if done { bytes } else { complete_utf8(bytes) });
        let mut cut = truncate_tail(&data, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES);
        cut.total_bytes = total;
        cut.total_lines = lines;
        let mut details = json!({});
        let mut text = cut.content.to_owned();
        if cut.truncated {
            details["truncation"] = json!(cut);
            if let Some(path) = path {
                details["fullOutputPath"] = path.into();
            }
            if done {
                let end = lines;
                let start = end.saturating_sub(cut.output_lines) + 1;
                let shown = if cut.last_line_partial {
                    format!("last {} bytes of line {start}", cut.output_bytes)
                } else {
                    let size = if cut.truncated_by == Some(Bound::Bytes) {
                        " (50.0KB limit)"
                    } else {
                        ""
                    };
                    format!("lines {start}-{end} of {end}{size}")
                };
                let notice = path.map_or_else(
                    || "No complete result saved.".into(),
                    |p| format!("Full output: {p}"),
                );
                text.push_str(&format!("\n\n[Showing {shown}. {notice}]"));
            }
        } else if done && text.is_empty() {
            text.push_str("(no output)");
        }
        text_result(text, details)
    }

    fn structured(mut self, exit: ShellExit, elapsed: Duration) -> Value {
        let cut = self.total > 2 * HALF;
        if cut {
            self.head.truncate(complete_utf8(&self.head).len());
            let tail = aligned(self.tail.make_contiguous());
            let omitted = self.total - self.head.len() - tail.len();
            self.head
                .extend_from_slice(format!("\n\n[... {omitted} bytes omitted ...]\n\n").as_bytes());
            self.head.extend_from_slice(tail);
        } else {
            self.head.extend(self.tail);
        }
        let mut result = json!({
            "output": String::from_utf8_lossy(&self.head),
            "truncated": cut,
            "exit_code": exit.code,
            "wall_time_seconds": (elapsed.as_secs_f64()*10.).round()/10.
        });
        if cut && let Some(path) = exit.full_output_path {
            result["full_output_path"] = path.into();
        }
        result
    }
}

async fn execute(
    inv: Invocation,
    ops: Arc<dyn ShellOperations>,
    dialect: Shell,
) -> Result<Value, String> {
    check(&inv)?;
    let timeout = inv
        .args
        .get("timeout")
        .map(|s| {
            s.as_f64()
                .filter(|v| *v > 0.0 && *v * 1000. <= i32::MAX as f64)
                .map(Duration::from_secs_f64)
                .ok_or("Invalid timeout")
        })
        .transpose()?;
    let request = ShellRequest {
        dialect,
        command: inv.args["command"].as_str().ok_or("Expected command")?,
        timeout,
        signal: &inv.signal,
        call_id: &inv.id,
        read_only: inv.args["readOnly"].as_bool(),
    };
    let started = Instant::now();
    let mut output = Output::default();
    let mut last = None::<Instant>;
    let mut dirty = false;
    (inv.update)(json!({"content": []}));
    let exit = ops
        .exec(request, &mut |bytes| {
            if bytes.is_empty() {
                return;
            }
            output.push(bytes);
            dirty = true;
            if !inv.signal.is_cancelled()
                && last.is_none_or(|t| t.elapsed() >= Duration::from_millis(100))
            {
                (inv.update)(output.display(false, None));
                dirty = false;
                last = Some(Instant::now());
            }
        })
        .await;
    if dirty && !inv.signal.is_cancelled() {
        (inv.update)(output.display(false, None));
    }
    let path = exit
        .as_ref()
        .ok()
        .and_then(|e| e.full_output_path.as_deref());
    let mut result = output.display(true, path);
    let old = result["content"][0]["text"].as_str().unwrap_or_default();
    let status = |s: &str| {
        if output.total == 0 {
            s.to_owned()
        } else {
            format!("{old}\n\n{s}")
        }
    };
    if inv.signal.is_cancelled() {
        return Err(status("Command aborted"));
    }
    let exit = exit.map_err(|e| match e.as_str() {
        "aborted" => status("Command aborted"),
        _ if e.starts_with("timeout:") => {
            status(&format!("Command timed out after {} seconds", &e[8..]))
        }
        _ => e,
    })?;
    let code = exit
        .code
        .ok_or_else(|| status("Command terminated without an exit code"))?;
    if code != 0 {
        let message = format!("{old}\n\nCommand exited with code {code}");
        result["content"][0]["text"] = message.into();
        result["isError"] = true.into();
    }
    result["structuredContent"] = output.structured(exit, started.elapsed());
    Ok(result)
}

/// Register only the shell approved for this execution profile.
pub fn shell_tool(dialect: Shell, ops: Arc<dyn ShellOperations>) -> Tool {
    definition(
        dialect.name(),
        "Run a command through the configured shell and report its exit status and output. Timeout is in seconds.",
        json!({
            "command": {"type": "string"},
            "timeout": {"type": "number", "exclusiveMinimum": 0.0, "maximum": 2147483.647},
            "readOnly": {"type": "boolean"}
        }),
        &["command"],
        move |inv| execute(inv, ops.clone(), dialect),
    )
}
