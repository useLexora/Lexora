//! Listener failures must not leave a prefix of a parallel batch in history.
use lexora_agent_core::{
    AgentEvent, Config, Context, Hook, Invocation, Response, Role, Tool, callback, discard,
    run_agent_loop, run_tool_call, sync_sink,
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio_util::sync::CancellationToken;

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
    let config = Config {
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
    };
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
