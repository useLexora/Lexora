use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

// Exercise the actual process boundary. A regression in the watchdog must not
// leave the test runner waiting forever on an infinite guest loop.
struct Worker {
    child: Child,
    messages: Receiver<String>,
}

impl Worker {
    fn start(mut request: Value) -> Self {
        request["type"] = json!("start");
        let mut child = Command::new(env!("CARGO_BIN_EXE_lexora-buddy-codemode"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = child.stdout.take().unwrap();
        let (sender, messages) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(output).lines() {
                if sender.send(line.unwrap()).is_err() {
                    break;
                }
            }
        });
        let mut worker = Self { child, messages };
        worker.send(request);
        worker
    }

    fn send(&mut self, frame: Value) {
        writeln!(self.child.stdin.as_mut().unwrap(), "{frame}").unwrap();
    }

    fn read(&self) -> Value {
        let line = self.messages.recv_timeout(Duration::from_secs(5)).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn script_error(&self) -> Value {
        let frame = self.read();
        assert_eq!(frame["type"], "done", "{frame}");
        assert_eq!(frame["ok"], false, "{frame}");
        assert!(frame.get("writes").is_none());
        serde_json::from_str(frame["error"].as_str().unwrap()).unwrap()
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn aliases_and_discovery_route_parallel_replies_by_id() {
    let mut worker = Worker::start(json!({
        "tools":[{"name":"find-file","jsName":"mcp__docs__find_file","description":"Search"}],
        "globals":[{"name":"api","spread":true}],
        "code":r#"
            const docs = await tools.MCP.Docs;
            const values = await Promise.all([docs.findFile({id: 1}), api("docs", 2)]);
            return [values, ALL_TOOLS, docs.findFile === tools['find-file']];
        "#,
    }));
    assert_eq!(
        worker.read(),
        json!({
            "type":"call", "target":"tool", "id":1, "name":"find-file", "args":r#"{"id":1}"#
        })
    );
    assert_eq!(
        worker.read(),
        json!({
            "type":"call", "target":"global", "id":2, "name":"api", "args":r#"["docs",2]"#
        })
    );
    worker.send(json!({"type":"result", "id":2, "ok":true, "payload":r#""catalog""#}));
    worker.send(json!({"type":"result", "id":1, "ok":true, "payload":"42"}));
    let expected =
        json!([[42,"catalog"],[{"name":"mcp__docs__find_file","description":"Search"}],true]);
    let done = worker.read();
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(
        serde_json::from_str::<Value>(done["value"].as_str().unwrap()).unwrap(),
        expected
    );
}

#[test]
fn outputs_and_store_are_framed_and_exit_is_final() {
    let worker = Worker::start(json!({
        "store":{"old":"7"},
        "code":r#"
            store("count", load("old") + 1);
            store("old", undefined);
            text("line 1\n第二行");
            console.warn("count", load("count"));
            image("data:image/png;base64,iVBORw0KGgo=");
            try { exit(); } catch { text("ignored"); }
        "#,
    }));
    assert_eq!(
        worker.read(),
        json!({"type":"output","item":{"type":"text","text":"line 1\n第二行"}})
    );
    assert_eq!(
        worker.read(),
        json!({"type":"output","item":{"type":"text","text":"count 8","console":true}})
    );
    assert_eq!(
        worker.read(),
        json!({"type":"output","item":{"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"}})
    );
    assert_eq!(
        worker.read(),
        json!({"type":"done","ok":true,"writes":r#"[["count","8"],["old"]]"#})
    );
}

#[test]
fn failed_host_calls_reject_without_committing_writes() {
    let mut worker = Worker::start(json!({
        "tools":[{"name":"read","jsName":"read","description":"read"}],
        "code":"store('secret', true); await tools.read()",
    }));
    assert_eq!(
        worker.read(),
        json!({"type":"call","target":"tool","name":"read","id":1})
    );
    worker.send(json!({"type":"result", "id":1, "ok":false, "payload":"Access denied"}));
    assert_eq!(worker.script_error()["message"], "Access denied");
}

#[test]
fn guest_cannot_reach_host_capabilities_or_the_private_bridge() {
    let worker = Worker::start(json!({
        "code":r#"
            const names = ['bridge', 'process', 'require', 'fetch', 'Bun', 'Deno', 'setTimeout'];
            if (names.some(name => name in globalThis)) throw new Error("host API exposed");
            if (!Object.isFrozen(Object.prototype)) throw new Error("mutable builtins");
            try { await import("node:fs"); } catch { return "isolated"; }
        "#,
    }));
    assert_eq!(worker.read()["value"], r#""isolated""#);
}

#[test]
fn syntax_errors_and_stalled_promises_are_reported() {
    let syntax = Worker::start(json!({"code":"const;"})).script_error();
    assert_eq!(syntax["name"], "SyntaxError");
    assert!(syntax["stack"].as_str().unwrap().contains("codemode.js:1"));
    let stalled = Worker::start(json!({"code":"await new Promise(() => {})"})).script_error();
    assert!(
        stalled["message"]
            .as_str()
            .unwrap()
            .contains("no tool call is pending")
    );
}

#[test]
fn bounds_compute_including_infinite_promise_jobs() {
    for code in ["for (;;) {}", "for (;;) await Promise.resolve()"] {
        let worker = Worker::start(json!({"code":code,"computeTimeoutMs":50}));
        assert_eq!(
            worker.read(),
            json!({"type":"timeout","message":"Script exceeded its 50 ms compute budget"})
        );
    }
}

#[test]
fn host_wait_does_not_spend_the_compute_budget() {
    let mut worker = Worker::start(json!({
        "globals":[{"name":"api","spread":true}],
        "code":"return await api('docs')",
        "computeTimeoutMs":150,
    }));
    assert_eq!(worker.read()["type"], "call");
    thread::sleep(Duration::from_millis(250));
    worker.send(json!({"type":"result","ok":true,"id":1,"payload":"7"}));
    assert_eq!(worker.read()["value"], "7");
}

#[test]
fn disconnect_discards_pending_continuations() {
    let mut worker = Worker::start(json!({
        "globals":[{"name":"api","spread":true}],
        "code":"await api('docs'); text('unreachable')",
    }));
    assert_eq!(worker.read()["type"], "call");
    drop(worker.child.stdin.take());
    assert_eq!(worker.read()["type"], "crash");
}

#[test]
fn bounds_heap_and_store_entry_size() {
    let heap = Worker::start(
        json!({"memoryLimitBytes":4194304,"code":"return new ArrayBuffer(33554432)"}),
    );
    assert_eq!(heap.script_error()["message"], "out of memory");
    let store = Worker::start(json!({"code":"store('huge', 'x'.repeat(262145))"}));
    assert_eq!(store.script_error()["name"], "RangeError");
}

#[test]
fn raw_text_survives_split_unicode_and_output_stops_at_the_limit() {
    let worker = Worker::start(json!({
        "code":r#"console.log('🙂'.slice(0, 1)); text("x".repeat(16777216));"#,
    }));
    assert_eq!(worker.read()["item"]["text"], "�");
    assert_eq!(worker.script_error()["name"], "RangeError");
}

#[test]
fn malformed_limits_and_second_start_cannot_run_guest_code() {
    for request in [
        json!({"computeTimeoutMs":0, "code":"text('unreachable')"}),
        json!({"memoryLimitBytes":0, "code":"text('unreachable')"}),
    ] {
        assert_eq!(Worker::start(request).read()["type"], "crash");
    }
    let mut worker = Worker::start(json!({
        "globals":[{"name":"api","spread":true}],
        "code":"await api('docs')",
    }));
    assert_eq!(worker.read()["type"], "call");
    worker.send(json!({"type":"start","code":"text('unreachable')"}));
    assert_eq!(worker.read()["type"], "crash");
}
