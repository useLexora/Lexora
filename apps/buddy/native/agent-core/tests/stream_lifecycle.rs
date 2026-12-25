//! Cancellation, ownership and transcript consistency at provider boundaries.
use futures::{StreamExt, stream};
use lexora_agent_core::{
    Agent, AgentEvent, AgentOptions, Callback, Config, Context, Decision, ProviderEvent as Frame,
    Request, Response, Role, StopReason, Turn, agent_loop, callback,
};
use serde_json::{Value, json};
use std::{
    future::{pending, ready},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::Notify, time::timeout};
use tokio_util::sync::CancellationToken;

const LIMIT: Duration = Duration::from_secs(5);

fn agent(config: Config) -> Agent {
    Agent::new(AgentOptions {
        config,
        ..Default::default()
    })
    .unwrap()
}

struct NotifyOnDrop(Arc<Notify>);

impl Drop for NotifyOnDrop {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

fn pending_open<T: Send + 'static>(
    entered: Arc<Notify>,
    dropped: Arc<Notify>,
) -> Callback<Request, T> {
    callback(move |_| {
        let entered = entered.clone();
        let dropped = dropped.clone();
        async move {
            let _guard = NotifyOnDrop(dropped);
            entered.notify_one();
            pending().await
        }
    })
}

async fn abort_when_pending(config: Config, entered: &Notify) -> Value {
    let agent = agent(config);
    timeout(LIMIT, async {
        let cancel = async {
            entered.notified().await;
            let idle = agent.wait_for_idle();
            agent.abort();
            idle.await;
        };
        let (result, ()) = tokio::join!(agent.prompt("go"), cancel);
        result.unwrap();
    })
    .await
    .expect("abort did not return the agent to idle");
    assert!(!agent.is_streaming());
    assert!(agent.streaming_message().is_none());
    let message = agent.history().last().unwrap().clone();
    assert_eq!(message["role"], "assistant");
    assert_eq!(message["stopReason"], "aborted");
    message
}

#[tokio::test]
async fn abort_drops_a_pending_native_provider_open() {
    let entered = Arc::new(Notify::new());
    let dropped = Arc::new(Notify::new());
    let config = Config {
        delta_stream: Some(pending_open(entered.clone(), dropped.clone())),
        ..Default::default()
    };
    abort_when_pending(config, &entered).await;
    timeout(LIMIT, dropped.notified()).await.unwrap();
}

#[tokio::test]
async fn abort_drops_a_pending_json_provider_open() {
    let entered = Arc::new(Notify::new());
    let dropped = Arc::new(Notify::new());
    let config = Config {
        stream: Some(pending_open(entered.clone(), dropped.clone())),
        ..Default::default()
    };
    abort_when_pending(config, &entered).await;
    timeout(LIMIT, dropped.notified()).await.unwrap();
}

#[tokio::test]
async fn abort_while_awaiting_json_events_preserves_the_latest_preview() {
    let entered = Arc::new(Notify::new());
    let waiting = entered.clone();
    let config = Config {
        stream: Some(callback(move |_| {
            let waiting = waiting.clone();
            let events = stream::iter([
                json!({
                    "type": "start",
                    "partial": { "role": "assistant", "content": [], "stopReason": "pending" }
                }),
                json!({
                    "type": "text_start",
                    "contentIndex": 0,
                    "partial": {
                        "role": "assistant",
                        "content": [{ "type": "text", "text": "" }],
                        "stopReason": "pending"
                    }
                }),
                json!({
                    "type": "text_delta",
                    "contentIndex": 0,
                    "delta": "保留",
                    "partial": {
                        "role": "assistant",
                        "content": [{ "type": "text", "text": "保留" }],
                        "stopReason": "pending"
                    }
                }),
            ])
            .chain(stream::once(async move {
                waiting.notify_one();
                pending::<Value>().await
            }))
            .boxed();
            ready(Ok(Response {
                events,
                result: None,
            }))
        })),
        ..Default::default()
    };
    let message = abort_when_pending(config, &entered).await;
    assert_eq!(
        message["content"],
        json!([{ "type": "text", "text": "保留" }])
    );
}

fn native(frames: Vec<Frame>) -> Config {
    let start = Frame::Start {
        partial: json!({ "role": "assistant", "content": [], "stopReason": "pending" }),
    };
    let events = stream::iter(std::iter::once(start).chain(frames)).boxed();
    let provider = Mutex::new(Some(events));
    Config {
        delta_stream: Some(callback(move |_| {
            ready(Ok(provider
                .lock()
                .unwrap()
                .take()
                .expect("unexpected second request")))
        })),
        ..Default::default()
    }
}

fn finish() -> Frame {
    Frame::Finish {
        reason: StopReason::Stop,
        usage: None,
        provider_thinking_level: None,
        error_message: None,
    }
}

async fn one_turn(frames: Vec<Frame>) -> Value {
    let mut config = native(frames);
    let lifecycle = Arc::new(Mutex::new(Vec::new()));
    let hook = lifecycle.clone();
    config.finish_turn = Some(callback(move |turn: Turn| {
        assert!(turn.tool_results.is_empty());
        assert_eq!(turn.new_messages.last(), Some(&turn.message));
        hook.lock().unwrap().push(("finish_turn", turn.message));
        ready(Ok(Decision::Default))
    }));
    let agent = agent(config);
    let events = lifecycle.clone();
    agent.subscribe_typed(move |event, _| {
        let (name, message) = match event {
            AgentEvent::MessageStart(m) if m.role() == Role::Assistant => ("message_start", m),
            AgentEvent::MessageEnd(m) if m.role() == Role::Assistant => ("message_end", m),
            AgentEvent::TurnEnd { message, .. } => ("turn_end", message),
            AgentEvent::AgentEnd(messages) => {
                assert_eq!(messages.len(), 2);
                assert_eq!(messages[0].role(), Role::User);
                ("agent_end", &messages[1])
            }
            _ => return,
        };
        events
            .lock()
            .unwrap()
            .push((name, message.as_value().clone()));
    });
    timeout(LIMIT, agent.prompt("go")).await.unwrap().unwrap();
    let reply = agent.history().last().unwrap().clone();
    let log = lifecycle.lock().unwrap();
    assert_eq!(
        log.iter().map(|(name, _)| *name).collect::<Vec<_>>(),
        [
            "message_start",
            "message_end",
            "finish_turn",
            "turn_end",
            "agent_end"
        ]
    );
    for (name, observed) in &log[1..] {
        assert_eq!(observed, &reply, "inconsistent message in {name}");
    }
    reply
}

fn prefix() -> Vec<Frame> {
    vec![
        Frame::TextStart { content_index: 0 },
        Frame::TextDelta {
            content_index: 0,
            delta: "draft".into(),
        },
    ]
}

fn assert_interrupted(reply: &Value) {
    assert_eq!(reply["stopReason"], "error");
    assert!(
        reply["errorMessage"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert_eq!(reply["content"][0]["text"], "draft");
}

#[tokio::test]
async fn native_eof_closes_the_existing_message_and_finishes_the_turn() {
    assert_interrupted(&one_turn(prefix()).await);
}

#[tokio::test]
async fn mismatched_native_delta_preserves_the_existing_message() {
    let mut frames = prefix();
    frames.push(Frame::ThinkingDelta {
        content_index: 0,
        delta: "wrong block".into(),
    });
    frames.push(finish());
    assert_interrupted(&one_turn(frames).await);
}

#[tokio::test]
async fn a_gap_between_completed_blocks_cannot_finish_successfully() {
    let mut frames = prefix();
    frames.extend([
        Frame::TextEnd {
            content_index: 0,
            content_signature: None,
        },
        Frame::TextStart { content_index: 2 },
        Frame::TextEnd {
            content_index: 2,
            content_signature: None,
        },
        finish(),
    ]);
    assert_interrupted(&one_turn(frames).await);
}

#[tokio::test]
async fn interleaved_blocks_keep_their_signatures_and_index_order() {
    let reply = one_turn(vec![
        Frame::ThinkingStart { content_index: 0 },
        Frame::TextStart { content_index: 1 },
        Frame::ThinkingDelta {
            content_index: 0,
            delta: "pl".into(),
        },
        Frame::TextDelta {
            content_index: 1,
            delta: "answer".into(),
        },
        Frame::ThinkingDelta {
            content_index: 0,
            delta: "an".into(),
        },
        Frame::TextEnd {
            content_index: 1,
            content_signature: Some(json!("text-sig")),
        },
        Frame::ThinkingEnd {
            content_index: 0,
            content_signature: Some(json!("thinking-sig")),
        },
        finish(),
    ])
    .await;
    assert_eq!(reply["stopReason"], "stop");
    assert_eq!(
        reply["content"],
        json!([
            { "type": "thinking", "thinking": "plan", "thinkingSignature": "thinking-sig" },
            { "type": "text", "text": "answer", "textSignature": "text-sig" }
        ])
    );
}

fn start_loop(config: Config) -> lexora_agent_core::AgentStream {
    agent_loop(
        vec![json!({ "role": "user", "content": "go" })],
        Context::default(),
        config,
        CancellationToken::new(),
    )
}

#[tokio::test]
async fn dropping_the_stream_drops_the_pending_provider_future() {
    let entered = Arc::new(Notify::new());
    let dropped = Arc::new(Notify::new());
    let stream = start_loop(Config {
        delta_stream: Some(pending_open(entered.clone(), dropped.clone())),
        ..Default::default()
    });
    timeout(LIMIT, entered.notified()).await.unwrap();
    drop(stream);
    timeout(LIMIT, dropped.notified())
        .await
        .expect("provider task was detached");
}

#[tokio::test]
async fn result_only_consumers_can_finish_long_native_streams() {
    let mut frames = vec![Frame::TextStart { content_index: 0 }];
    frames.extend((0..128).map(|_| Frame::TextDelta {
        content_index: 0,
        delta: "x".into(),
    }));
    frames.extend([
        Frame::TextEnd {
            content_index: 0,
            content_signature: None,
        },
        finish(),
    ]);
    let messages = timeout(LIMIT, start_loop(native(frames)).result())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(messages[1]["stopReason"], "stop");
    assert_eq!(messages[1]["content"][0]["text"], "x".repeat(128));
}

#[tokio::test]
async fn json_updates_refresh_cached_metadata_and_preserve_retained_frames() {
    use lexora_agent_core::{Message, StopReason, run_agent_loop, sync_sink};
    let config = Config {
        stream: Some(callback(|_| async {
            let result = json!({ "role": "assistant", "content": [], "stopReason": "stop" });
            Ok(Response::from_events(
                vec![
                    json!({
                        "type": "start",
                        "partial": { "role": "assistant", "content": [], "stopReason": "pending" }
                    }),
                    json!({
                        "type": "text_start",
                        "contentIndex": 0,
                        "partial": { "role": "assistant", "content": [], "stopReason": "stop" }
                    }),
                    json!({
                        "type": "text_delta",
                        "contentIndex": 0,
                        "delta": "a",
                        "partial": {
                            "role": "assistant",
                            "content": [{ "type": "text", "text": "a" }],
                            "stopReason": "pending"
                        }
                    }),
                    json!({
                        "type": "text_end",
                        "contentIndex": 0,
                        "content": "a",
                        "partial": {
                            "role": "assistant",
                            "content": [{ "type": "text", "text": "a" }],
                            "stopReason": "length"
                        }
                    }),
                ],
                result,
            ))
        })),
        ..Default::default()
    };
    let saved = Mutex::new(Vec::<Message>::new());
    let sink = sync_sink(|event| {
        if let AgentEvent::MessageUpdate { message, event, .. } = event {
            assert_eq!(
                message.stop_reason(),
                Some(StopReason::from(
                    event["partial"]["stopReason"].as_str().unwrap()
                ))
            );
            assert_eq!(message.provider_event(), Some(event));
            if event["type"] == "text_delta" {
                saved.lock().unwrap().push(message.clone());
            }
        }
        Ok(())
    });
    run_agent_loop(
        vec![json!({ "role": "user", "content": "go" })],
        Context::default(),
        config,
        sink,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    let frames = saved.lock().unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].stop_reason(), Some(StopReason::Pending));
    assert_eq!(frames[0].provider_event().unwrap()["delta"], "a");
}
