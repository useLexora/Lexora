//! Additional Rust-specific cases beyond the upstream 96.
use lexora_agent_core::*;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn result_only_consumer_cannot_block_on_a_full_event_queue() {
    let message = json!({ "role": "assistant", "content": [], "stopReason": "stop" });
    let config = Config {
        stream: Some(callback(move |_| {
            let message = message.clone();
            async move {
                let mut events = vec![json!({ "type": "start", "partial": message })];
                events.extend((0..128).map(|_| {
                    json!({
                        "type": "text_delta",
                        "partial": message,
                        "delta": "x"
                    })
                }));
                Ok(Response::from_events(events, message))
            }
        })),
        ..Config::default()
    };
    let stream = agent_loop(
        vec![json!({ "role": "user", "content": "hello" })],
        Context::default(),
        config,
        CancellationToken::new(),
    );
    let messages = tokio::time::timeout(Duration::from_secs(5), stream.result())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(messages[1]["stopReason"], "stop");
}

#[tokio::test]
async fn failure_in_progress_listener_never_detaches_a_running_operation() {
    let finished = Arc::new(AtomicBool::new(false));
    let completed = finished.clone();
    let tool = Tool::new(
        "write",
        json!({ "type": "object" }),
        callback(move |inv: Invocation| {
            let completed = completed.clone();
            async move {
                (inv.update)(json!({ "content": [] }));
                tokio::time::sleep(Duration::from_millis(5)).await;
                completed.store(true, Ordering::Release);
                Ok(json!({ "content": [] }))
            }
        }),
    );
    let outcome = run_tool_call(
        json!({ "id": "x", "name": "write", "arguments": {} }),
        &[tool],
        &Value::Null,
        &Context::default(),
        &Config::default(),
        CancellationToken::new(),
        callback(|_| async { Err("listener failed".into()) }),
    )
    .await;
    assert!(finished.load(Ordering::Acquire));
    assert_eq!(outcome["isError"], true);
    assert_eq!(outcome["result"]["content"][0]["text"], "listener failed");
}
