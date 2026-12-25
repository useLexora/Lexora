//! Single-use QuickJS process for Buddy. Only the parent can execute tools.
//! A script gets no filesystem, network, module loader, timers or native handles.
#![forbid(unsafe_code)]

mod budget;

use std::collections::BTreeMap;
use std::error::Error;
use std::io::{self, BufRead, Read, Write};
use std::process;
use std::rc::Rc;
use std::time::Duration;

use budget::Budget;
use rquickjs::{Context, Ctx, Function, Object, Runtime, Value, context::EvalOptions};
use serde::Deserialize;
use serde_json::{Value as Json, json};

const MAX_HEAP: usize = 256 * 1024 * 1024;
const MAX_FRAME: u64 = 128 * 1024 * 1024;
const PRELUDE: &str = include_str!("prelude.js");
type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Request {
    Start(Start),
    Result {
        id: u32,
        ok: bool,
        payload: Option<String>,
        properties: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    code: String,
    #[serde(default)]
    tools: Vec<Json>,
    #[serde(default)]
    globals: Vec<Json>,
    #[serde(default)]
    pending_namespaces: Vec<String>,
    #[serde(default)]
    store: BTreeMap<String, String>,
    memory_limit_bytes: Option<usize>,
    compute_timeout_ms: Option<u64>,
}

fn receive(input: &mut impl BufRead) -> Result<Request> {
    let mut line = Vec::new();
    input.take(MAX_FRAME + 1).read_until(b'\n', &mut line)?;
    if line.len() as u64 > MAX_FRAME {
        return Err("CodeMode input exceeds the frame limit".into());
    }
    if line.is_empty() {
        return Err("CodeMode host disconnected".into());
    }
    Ok(serde_json::from_slice(&line)?)
}

fn send(out: &mut impl Write, message: &Json) -> io::Result<()> {
    serde_json::to_writer(&mut *out, message)?;
    out.write_all(b"\n")?;
    out.flush()
}

// Stop even when the script catches exit() or schedules more promise jobs.
// Keep the lock through exit so the watchdog and VM cannot both send a terminal frame.
fn finish(message: Json) -> ! {
    let mut out = io::stdout().lock();
    let status = send(&mut out, &message);
    process::exit(if status.is_ok() { 0 } else { 1 })
}

// Only the prelude closes over this callback. Arguments and return values cross
// as JSON text so Rust never traverses guest objects or invokes getters.
fn bridge(
    kind: String,
    a: Value<'_>,
    b: Option<String>,
    c: Option<String>,
) -> rquickjs::Result<()> {
    let message = match kind.as_str() {
        "call" | "global" => {
            let target = if kind == "call" { "tool" } else { "global" };
            let mut call = json!({"type":"call", "target":target, "id":a.get::<u32>()?, "name":b});
            if let Some(args) = c {
                call["args"] = Json::String(args);
            }
            call
        }
        "output" => {
            let item = match a.get::<String>()?.as_str() {
                "image" => json!({"type":"image", "data":b, "mimeType":c}),
                "console" => json!({"type":"text", "text":b, "console":true}),
                _ => json!({"type":"text", "text":b}),
            };
            let mut output = json!({"type":"output"});
            output["item"] = item;
            output
        }
        "done" if a.get::<bool>()? => {
            let mut done = json!({"type":"done", "ok":true, "writes":c});
            if let Some(value) = b {
                done["value"] = Json::String(value);
            }
            finish(done)
        }
        "done" => finish(json!({"type":"done", "ok":false, "error":b})),
        _ => finish(json!({"type":"crash", "message":"Invalid CodeMode bridge event"})),
    };
    send(&mut io::stdout().lock(), &message)?;
    Ok(())
}

fn compile<'js>(ctx: &Ctx<'js>, source: &str, file: &str) -> rquickjs::Result<Function<'js>> {
    let mut options = EvalOptions::default();
    options.filename = Some(file.to_string());
    options.strict = false;
    ctx.eval_with_options(source, options)
}

fn script_error<'js>(api: &Object<'js>, exception: Value<'js>) -> Result<()> {
    let describe: Function = api.get("describeError")?;
    let error: String = describe.call((exception,))?;
    finish(json!({"type":"done", "ok":false, "error":error}))
}

fn execute(ctx: Ctx<'_>, start: Start, input: &mut impl BufRead) -> Result<()> {
    let budget = Rc::new(Budget::new(Duration::from_millis(
        start.compute_timeout_ms.unwrap_or(30_000),
    )));
    let guest_budget = Rc::clone(&budget);
    let callback = Function::new(ctx.clone(), move |kind, a, b, c| {
        guest_budget.check();
        bridge(kind, a, b, c)
    })?;
    let install = compile(&ctx, PRELUDE, "codemode-prelude.js")?;
    let api: Object = install.call((
        callback,
        serde_json::to_string(&start.tools)?,
        serde_json::to_string(&start.globals)?,
        serde_json::to_string(&start.store)?,
        serde_json::to_string(&start.pending_namespaces)?,
    ))?;
    let run: Function = api.get("run")?;
    let settle: Function = api.get("settle")?;
    let stalled: Function = api.get("stalled")?;

    budget.resume()?;
    // Keep the first line of the script on line one in stack traces.
    let source = format!("(async () => {{{}\n}})", start.code);
    let first =
        compile(&ctx, &source, "codemode.js").and_then(|script| run.call::<_, ()>((script,)));
    if let Err(error) = first {
        if error.is_exception() {
            return script_error(&api, ctx.catch());
        }
        return Err(error.into());
    }

    loop {
        if let Err(error) = ctx.drain_jobs() {
            return script_error(&api, error.into_value(&ctx)?);
        }
        stalled.call::<_, ()>(())?;
        budget.pause()?;
        let Request::Result {
            id,
            ok,
            payload,
            properties,
        } = receive(input)?
        else {
            return Err("CodeMode worker only accepts one script".into());
        };
        budget.resume()?;
        settle.call::<_, ()>((id, ok, payload, properties))?;
    }
}

fn worker() -> Result<()> {
    let mut input = io::stdin().lock();
    let Request::Start(start) = receive(&mut input)? else {
        return Err("Expected CodeMode start message".into());
    };
    if start.compute_timeout_ms == Some(0) {
        return Err("CodeMode compute timeout must be positive".into());
    }
    let runtime = Runtime::new()?;
    let heap = start.memory_limit_bytes.unwrap_or(MAX_HEAP);
    // A zero QuickJS memory limit disables the limit entirely.
    if !(1024 * 1024..=MAX_HEAP).contains(&heap) {
        return Err("CodeMode memory limit must be between 1 and 256 MiB".into());
    }
    runtime.set_memory_limit(heap);
    runtime.set_max_stack_size(512 * 1024);
    Context::full(&runtime)?.with(|ctx| execute(ctx, start, &mut input))
}

fn main() {
    if let Err(error) = worker() {
        finish(json!({"type":"crash", "message":error.to_string()}))
    }
}
