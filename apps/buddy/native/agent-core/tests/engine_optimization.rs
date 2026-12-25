//! Exercise ownership and async backpressure independently of JSON listeners.
use lexora_agent_core::*;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

#[test]
fn shared_history_preserves_extensions_and_invalidates_only_its_own_slice() {
    let custom = json!({ "role": "extension", "opaque": [true, null, { "value": 2 }] });
    let mut history = History::from(vec![custom.clone()]);
    let first = history.clone();
    let slice: &[Value] = &first;
    assert_eq!(slice, std::slice::from_ref(&custom));
    history.push(json!({ "role": "user", "content": "hello" }).into());
    assert_eq!(history.typed()[0].role(), Role::Custom);
    assert!(std::ptr::eq(&first[0], &history[0]));
    assert_eq!(slice.len(), 1);
    let slice: &[Value] = &history;
    assert_eq!(slice.len(), 2);
    history.push(json!({ "role": "assistant", "stopReason": "newReason" }).into());
    // An unshared history also invalidates a previously materialized slice.
    let refreshed: &[Value] = &history;
    assert_eq!(refreshed.len(), 3);
    assert_eq!(history.typed()[2].stop_reason(), Some(StopReason::Other));
    assert_eq!(serde_json::to_value(&history).unwrap(), json!(refreshed));
    assert_eq!(serde_json::to_value(first).unwrap(), json!([custom]));
}

struct Observer {
    signal: CancellationToken,
    events: Arc<Mutex<Vec<Value>>>,
}

impl EventSink for Observer {
    async fn emit(&self, event: AgentEvent<'_>) -> Result<(), String> {
        tokio::task::yield_now().await;
        if let AgentEvent::MessageUpdate {
            kind,
            message,
            event,
        } = event
        {
            assert_eq!(kind, UpdateKind::ThinkingDelta);
            assert!(std::ptr::eq(message.as_value(), &event["partial"]));
            self.signal.cancel();
        }
        self.events.lock().unwrap().push(event.to_json());
        Ok(())
    }
}

#[tokio::test]
async fn borrowed_delta_survives_await_and_cancellation_preserves_terminal_events() {
    use futures::{StreamExt, stream};
    let signal = CancellationToken::new();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Observer {
        signal: signal.clone(),
        events: events.clone(),
    };
    let stream = callback(|req: Request| async move {
        let partial = json!({
            "role": "assistant",
            "content": [{ "type": "thinking", "thinking": "a" }]
        });
        let start = stream::iter([
            json!({ "type": "start", "partial": partial }),
            json!({
                "type": "thinking_delta",
                "partial": partial,
                "delta": "a",
                "contentIndex": 0
            }),
        ]);
        let end = stream::once(async move {
            assert!(
                req.signal.is_cancelled(),
                "provider polled before sink completed"
            );
            json!({
                "type": "error",
                "error": { "role": "assistant", "content": [], "stopReason": "aborted" }
            })
        });
        Ok(Response {
            events: start.chain(end).boxed(),
            result: None,
        })
    });
    let result = run_agent_loop(
        vec![json!({ "role": "user", "content": "test" })],
        SharedContext::default(),
        Config {
            stream: Some(stream),
            ..Config::default()
        },
        sink,
        signal,
    )
    .await
    .unwrap();
    let events = events.lock().unwrap();
    assert_eq!(result.last().unwrap()["stopReason"], "aborted");
    assert_eq!(
        events
            .iter()
            .map(|e| e["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "agent_start",
            "turn_start",
            "message_start",
            "message_end",
            "message_start",
            "message_update",
            "message_end",
            "turn_end",
            "agent_end"
        ]
    );
    assert_eq!(events.last().unwrap()["messages"], json!(result));
}
