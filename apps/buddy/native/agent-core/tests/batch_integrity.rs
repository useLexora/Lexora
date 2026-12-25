//! Listener failures must not leave a prefix of a parallel batch in history.
use lexora_agent_core::{
    AgentEvent, Config, Context, Hook, HostToolHooks, Invocation, Response, Role, Tool, callback,
    discard, run_agent_loop, run_tool_call, sync_sink,
};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio_util::sync::CancellationToken;

fn three_calls() -> Config {
    Config {
        stream: Some(callback(|_| async {
            Ok(Response::complete(json!({
                "role": "assistant",
                "stopReason": "toolUse",
                "content": [
                    { "type": "toolCall", "id": "first", "name": "echo", "arguments": {} },
                    { "type": "toolCall", "id": "second", "name": "echo", "arguments": {} },
                    { "type": "toolCall", "id": "last", "name": "echo", "arguments": {} }
                ]
            })))
        })),
        ..Config::default()
    }
}

async fn assert_batch_failure(fail_on_progress: bool) {
    let tool = Tool::new(
        "echo",
        json!({ "type": "object" }),
        callback(|inv: Invocation| async move {
            match inv.id.as_str() {
                "second" => (inv.update)(json!({ "content": [] })),
                "last" => tokio::task::yield_now().await,
                _ => {}
            }
            Ok(json!({ "content": [], "terminate": true }))
        }),
    );
    let config = three_calls();
    let last_completed = AtomicBool::new(false);
    let emit = sync_sink(|event| {
        match event {
            AgentEvent::ToolExecutionUpdate { call, .. }
                if call["id"] == "second" && fail_on_progress =>
            {
                return Err("progress failed".into());
            }
            AgentEvent::ToolExecutionEnd { call, .. } if call["id"] == "second" => {
                return Err("completion failed".into());
            }
            AgentEvent::ToolExecutionEnd { call, .. } if call["id"] == "last" => {
                last_completed.store(true, Ordering::Relaxed);
            }
            AgentEvent::MessageStart(message) | AgentEvent::MessageEnd(message) => {
                assert_ne!(message.role(), Role::ToolResult);
            }
            _ => {}
        }
        Ok(())
    });
    let error = run_agent_loop(
        vec![json!({ "role": "user", "content": "go" })],
        Context {
            tools: vec![tool],
            ..Context::default()
        },
        config,
        emit,
        CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert!(last_completed.load(Ordering::Relaxed));
    assert_eq!(
        error,
        if fail_on_progress {
            "progress failed"
        } else {
            "completion failed"
        }
    );
}

#[tokio::test]
async fn progress_failure_waits_for_the_batch_and_publishes_no_results() {
    assert_batch_failure(true).await;
}

#[tokio::test]
async fn completion_failure_waits_for_the_batch_and_publishes_no_results() {
    assert_batch_failure(false).await;
}

#[tokio::test]
async fn after_hook_can_patch_a_failure_from_a_malformed_tool_result() {
    let config = Config {
        after_tool_call: Some(callback(|hook: Hook| async move {
            assert!(hook.is_error);
            assert_eq!(
                hook.result["content"][0]["text"],
                "Tool result must be a JSON object"
            );
            Ok(json!({ "content": [{ "type": "text", "text": "handled" }] }))
        })),
        ..Config::default()
    };
    for invalid in [json!("unexpected"), json!([]), Value::Null] {
        let tool = Tool::new(
            "bad",
            json!({ "type": "object" }),
            callback(move |_| std::future::ready(Ok(invalid.clone()))),
        );
        let outcome = run_tool_call(
            json!({ "id": "x", "name": "bad", "arguments": {} }),
            &[tool],
            &Value::Null,
            &Context::default(),
            &config,
            CancellationToken::new(),
            discard(),
        )
        .await;
        assert_eq!(outcome["isError"], true);
        assert_eq!(outcome["result"]["content"][0]["text"], "handled");
    }
}

#[tokio::test]
async fn host_hooks_authorize_before_execution_and_borrow_the_original_result() {
    struct Host {
        signal: CancellationToken,
        text_address: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl HostToolHooks for Host {
        async fn before(&self, call: &Value, args: &Value) -> Result<Value, String> {
            tokio::task::yield_now().await;
            assert_eq!(args, &call["arguments"]);
            match call["id"].as_str().unwrap() {
                "deny" => return Ok(json!({ "block": true, "reason": "denied" })),
                "cancel" => self.signal.cancel(),
                _ => {}
            }
            Ok(json!({ "args": { "value": "edited" } }))
        }

        async fn after(
            &self,
            call: &Value,
            args: &Value,
            result: &Value,
            is_error: bool,
        ) -> Result<Value, String> {
            tokio::task::yield_now().await;
            assert_eq!(call["arguments"]["value"], "original");
            assert_eq!(args["value"], "edited");
            assert!(is_error);
            self.text_address.store(
                result["content"][0]["text"].as_str().unwrap().as_ptr() as usize,
                Ordering::Relaxed,
            );
            Ok(json!({ "isError": false, "details": { "patched": true } }))
        }
    }

    for (id, expected) in [
        ("deny", "denied"),
        ("cancel", "Operation aborted"),
        ("allow", "ok"),
    ] {
        let signal = CancellationToken::new();
        let host = Arc::new(Host {
            signal: signal.clone(),
            text_address: AtomicUsize::new(0),
        });
        let tool = Tool::new(
            "echo",
            json!({ "type": "object" }),
            callback(|inv: Invocation| async move {
                assert_eq!(inv.id, "allow");
                assert_eq!(inv.args["value"], "edited");
                Ok(json!({ "isError": true, "content": [{ "type": "text", "text": "ok" }] }))
            }),
        );
        let outcome = run_tool_call(
            json!({ "id": id, "name": "echo", "arguments": { "value": "original" } }),
            &[tool],
            &Value::Null,
            &Context::default(),
            &Config {
                host_tool_hooks: Some(host.clone()),
                ..Config::default()
            },
            signal,
            discard(),
        )
        .await;
        assert_eq!(outcome["result"]["content"][0]["text"], expected);
        assert_eq!(outcome["isError"], id != "allow");
        if id == "allow" {
            assert_eq!(outcome["result"]["details"]["patched"], true);
            let text = outcome["result"]["content"][0]["text"].as_str().unwrap();
            assert_eq!(
                text.as_ptr() as usize,
                host.text_address.load(Ordering::Relaxed)
            );
        }
    }
}

async fn assert_stopped_batch(config: Config, tool: Tool, expected: &str, errors: [bool; 3]) {
    let ends = Mutex::new(Vec::new());
    let results = Mutex::new(Vec::new());
    let emit = sync_sink(|event| {
        match event {
            AgentEvent::ToolExecutionEnd { call, .. } => {
                ends.lock()
                    .unwrap()
                    .push(call["id"].as_str().unwrap().to_string());
            }
            AgentEvent::MessageEnd(m) if m.role() == Role::ToolResult => {
                let message = m.as_value();
                results.lock().unwrap().push((
                    message["toolCallId"].as_str().unwrap().to_string(),
                    message["isError"].as_bool().unwrap(),
                ));
            }
            _ => {}
        }
        Ok(())
    });
    let error = run_agent_loop(
        vec![json!({ "role": "user", "content": "go" })],
        Context {
            tools: vec![tool],
            ..Context::default()
        },
        config,
        emit,
        CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert_eq!(error, expected);
    let mut ids = ends.into_inner().unwrap();
    ids.sort();
    assert_eq!(ids, ["first", "last", "second"]);
    assert_eq!(
        results.into_inner().unwrap(),
        ["first", "second", "last"]
            .map(String::from)
            .into_iter()
            .zip(errors)
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn failed_authorization_record_discards_all_prepared_calls() {
    const REASON: &str = "TOOL_AUTHORIZATION_RECORD_FAILED";
    for (fail_at, reject) in [(0, false), (1, false), (1, true)] {
        let mut config = three_calls();
        let checks = Arc::new(AtomicUsize::new(0));
        let counter = checks.clone();
        config.before_tool_call = Some(callback(move |hook: Hook| {
            let index = counter.fetch_add(1, Ordering::Relaxed);
            assert_eq!(hook.tool_call["id"], ["first", "second"][index]);
            async move {
                if index != fail_at {
                    return Ok(Value::Null);
                }
                if reject {
                    return Err(REASON.to_string());
                }
                Ok(json!({ "block": true, "reason": REASON, "batchFailure": REASON }))
            }
        }));
        let tool = Tool::new(
            "echo",
            json!({ "type": "object" }),
            callback(|_| async { panic!("dispatched after preflight failed") }),
        );
        assert_stopped_batch(config, tool, REASON, [true; 3]).await;
        assert_eq!(checks.load(Ordering::Relaxed), fail_at + 1);
    }
}

#[tokio::test]
async fn serial_batch_continues_past_an_ordinary_error_but_stops_at_unknown_cleanup() {
    const REASON: &str = "OWNED_PROCESS_CLEANUP_UNCONFIRMED";
    let mut config = three_calls();
    config.sequential = true;
    config.before_tool_call = Some(callback(|hook: Hook| async move {
        assert_ne!(hook.tool_call["id"], "last");
        Ok(Value::Null)
    }));
    config.after_tool_call = Some(callback(|hook: Hook| async move {
        assert!(hook.is_error);
        Ok(json!({ "isError": false }))
    }));
    let tool = Tool::new(
        "echo",
        json!({ "type": "object" }),
        callback(|inv: Invocation| async move {
            match inv.id.as_str() {
                "first" => Err("ordinary error".to_string()),
                "second" => Ok(json!({ "isError": true, "content": [], "batchFailure": REASON })),
                _ => panic!("executed a serial successor with unsettled side effects"),
            }
        }),
    );
    assert_stopped_batch(config, tool, REASON, [false, true, true]).await;
}
