//! Native providers send changes only. Exercise both typed and JSON observers.
use futures::{StreamExt, stream};
use lexora_agent_core::{ProviderEvent as Frame, *};
use serde_json::json;
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{sync::Notify, time::timeout};

fn start() -> Frame {
    Frame::Start {
        partial: json!({
            "role": "assistant",
            "content": [],
            "stopReason": "pending",
            "timestamp": 7
        }),
    }
}

fn finish(reason: &str) -> Frame {
    Frame::Finish {
        reason: reason.into(),
        usage: Some(json!({ "input": 13, "output": 8 })),
        provider_thinking_level: Some(json!("low")),
        error_message: None,
    }
}

fn configured(provider: DeltaStreamFn, tools: Vec<Tool>) -> Agent {
    Agent::new(AgentOptions {
        initial_state: AgentInitialState {
            tools,
            ..Default::default()
        },
        config: Config {
            delta_stream: Some(provider),
            ..Default::default()
        },
        ..Default::default()
    })
    .unwrap()
}

fn once(frames: Vec<Frame>) -> DeltaStreamFn {
    let frames = Mutex::new(Some(frames));
    callback(move |_: Request| {
        let frames = frames
            .lock()
            .unwrap()
            .take()
            .expect("unexpected second request");
        async move { Ok(stream::iter(frames).boxed()) }
    })
}

#[tokio::test]
async fn unicode_deltas_preserve_retained_previews_and_json_projection() {
    let agent = configured(
        once(vec![
            start(),
            Frame::TextStart { content_index: 0 },
            Frame::TextDelta {
                content_index: 0,
                delta: "中".into(),
            },
            Frame::TextDelta {
                content_index: 0,
                delta: "文🚀".into(),
            },
            Frame::TextEnd {
                content_index: 0,
                content_signature: Some(json!("sig")),
            },
            finish("stop"),
        ]),
        vec![],
    );
    let snapshots = Arc::new(Mutex::new(Vec::new()));
    let keep = snapshots.clone();
    let weak = agent.downgrade();
    agent.subscribe_typed(move |event, _| {
        if let AgentEvent::MessageDelta {
            partial,
            content_index,
            delta: Delta::TextDelta(piece),
        } = event
        {
            assert_eq!(content_index, 0);
            let live = weak.upgrade().unwrap().streaming_message().unwrap();
            let snapshot = partial.snapshot();
            assert_eq!(live.as_value(), snapshot.as_value());
            keep.lock()
                .unwrap()
                .push((piece.to_owned(), snapshot, event.to_json()));
        }
    });
    let wire = Arc::new(Mutex::new(Vec::new()));
    let record = wire.clone();
    agent.subscribe_sync(move |event, _| {
        if event["type"] == "message_update" {
            record.lock().unwrap().push(event);
        }
    });
    agent.prompt("go").await.unwrap();
    let saved = snapshots.lock().unwrap();
    let wire = wire.lock().unwrap();
    assert_eq!(wire.len(), 4);
    assert_eq!(saved.len(), 2);
    for (i, (piece, text)) in [("中", "中"), ("文🚀", "中文🚀")].into_iter().enumerate() {
        let (delta, snapshot, projected) = &saved[i];
        assert_eq!(delta, piece);
        let msg = snapshot.as_value();
        assert_eq!(msg["content"], json!([{ "type": "text", "text": text }]));
        assert_eq!(msg["timestamp"], 7);
        assert_eq!(*projected, wire[i + 1]);
        assert_eq!(projected["message"], *msg);
        assert_eq!(
            projected["assistantMessageEvent"],
            json!({ "type": "text_delta", "contentIndex": 0, "partial": msg, "delta": piece })
        );
    }
    assert_eq!(wire[3]["assistantMessageEvent"]["content"], "中文🚀");
    let history = agent.history();
    let reply = history.last().unwrap();
    assert_eq!(reply["content"][0]["textSignature"], "sig");
    assert_eq!(reply["usage"]["output"], 8);
    assert!(!agent.is_streaming());
    assert!(agent.streaming_message().is_none());
}

fn call_start(index: usize) -> Frame {
    Frame::ToolCallStart {
        content_index: index,
        id: "draft".into(),
        tool_name: "echo".into(),
    }
}

fn call_end(index: usize) -> Frame {
    Frame::ToolCallEnd {
        content_index: index,
        tool_call: json!({
            "type": "toolCall",
            "name": "echo",
            "id": "final",
            "arguments": { "n": 42 },
            "thoughtSignature": "opaque"
        }),
    }
}

#[tokio::test]
async fn completed_tool_metadata_controls_execution_and_the_following_turn() {
    let rounds = AtomicUsize::new(0);
    let provider = callback(move |req: Request| {
        let frames = match rounds.fetch_add(1, Ordering::Relaxed) {
            0 => vec![
                start(),
                Frame::ThinkingStart { content_index: 0 },
                Frame::ThinkingDelta {
                    content_index: 0,
                    delta: "plan".into(),
                },
                Frame::ThinkingEnd {
                    content_index: 0,
                    content_signature: Some(json!("keep")),
                },
                call_start(1),
                Frame::ToolCallDelta {
                    content_index: 1,
                    delta: r#"{"n":"#.into(),
                },
                Frame::ToolCallDelta {
                    content_index: 1,
                    delta: "4}".into(),
                },
                call_end(1),
                finish("toolUse"),
            ],
            1 => {
                let result = req.messages.last().unwrap();
                assert_eq!(result["toolCallId"], "final");
                assert_eq!(result["isError"], false);
                assert_eq!(result["details"], json!({ "n": 42 }));
                let reply = &req.messages[req.messages.len() - 2];
                assert_eq!(
                    reply["content"][0],
                    json!({ "type": "thinking", "thinking": "plan", "thinkingSignature": "keep" })
                );
                assert_eq!(reply["content"][1]["thoughtSignature"], "opaque");
                assert_eq!(reply["usage"], json!({ "input": 13, "output": 8 }));
                assert_eq!(reply["providerThinkingLevel"], "low");
                vec![Frame::Done {
                    message: json!({
                        "role": "assistant",
                        "content": [{ "type": "text", "text": "done" }],
                        "stopReason": "stop"
                    }),
                }]
            }
            _ => panic!("extra request"),
        };
        async move { Ok(stream::iter(frames).boxed()) }
    });
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let echo = Tool::new(
        "echo",
        json!({
            "type": "object",
            "required": ["n"],
            "properties": { "n": { "type": "integer" } }
        }),
        callback(move |inv: Invocation| {
            count.fetch_add(1, Ordering::Relaxed);
            assert_eq!(inv.id, "final");
            assert_eq!(inv.args, json!({ "n": 42 }));
            async move { Ok(json!({ "content": [], "details": inv.args })) }
        }),
    );
    let agent = configured(provider, vec![echo]);
    agent.prompt("go").await.unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        agent.history().last().unwrap()["content"][0]["text"],
        "done"
    );
}

#[tokio::test]
async fn pending_provider_obeys_listener_backpressure_and_can_be_cancelled() {
    let processed = Arc::new(AtomicBool::new(false));
    let waiting = Arc::new(Notify::new());
    let ready = processed.clone();
    let pending = waiting.clone();
    let provider = callback(move |_: Request| {
        let ready = ready.clone();
        let pending = pending.clone();
        async move {
            let first = stream::iter([
                start(),
                Frame::TextStart { content_index: 0 },
                Frame::TextDelta {
                    content_index: 0,
                    delta: "wait".into(),
                },
            ]);
            let last = stream::once(async move {
                assert!(
                    ready.load(Ordering::Acquire),
                    "polled while callback was pending"
                );
                pending.notify_one();
                std::future::pending::<Frame>().await
            });
            Ok(first.chain(last).boxed())
        }
    });
    let agent = configured(provider, vec![]);
    agent.subscribe(move |event, _| {
        let processed = processed.clone();
        async move {
            if event["assistantMessageEvent"]["type"] == "text_delta" {
                tokio::task::yield_now().await;
                processed.store(true, Ordering::Release);
            }
            Ok(())
        }
    });
    timeout(Duration::from_secs(5), async {
        let cancel = async {
            waiting.notified().await;
            assert_eq!(
                agent.streaming_message().unwrap().as_value()["content"][0]["text"],
                "wait"
            );
            agent.abort();
        };
        let (result, ()) = tokio::join!(agent.prompt("go"), cancel);
        result.unwrap();
    })
    .await
    .expect("cancelled stream failed to unblock");
    assert_eq!(agent.history().last().unwrap()["stopReason"], "aborted");
    assert!(!agent.is_streaming());
    assert!(agent.streaming_message().is_none());
}

async fn assert_no_tool_dispatch(frames: Vec<Frame>) -> History {
    let tool = Tool::new(
        "echo",
        json!({ "type": "object" }),
        callback(|_| async { panic!("incomplete or failed provider response executed a tool") }),
    );
    let agent = configured(once(frames), vec![tool]);
    agent.subscribe_typed(|event, _| {
        assert!(!matches!(event, AgentEvent::ToolExecutionStart { .. }));
    });
    agent.prompt("go").await.unwrap();
    let history = agent.history();
    assert_eq!(history.last().unwrap()["stopReason"], "error");
    assert!(!history.iter().any(|m| m["role"] == "toolResult"));
    history
}

#[tokio::test]
async fn closed_tool_block_without_terminal_frame_cannot_execute() {
    assert_no_tool_dispatch(vec![start(), call_start(0), call_end(0)]).await;
}

#[tokio::test]
async fn finish_does_not_authorize_an_unclosed_tool_even_with_valid_arguments() {
    assert_no_tool_dispatch(vec![
        start(),
        call_start(0),
        Frame::ToolCallDelta {
            content_index: 0,
            delta: r#"{"n":4}"#.into(),
        },
        finish("toolUse"),
    ])
    .await;
}

#[tokio::test]
async fn mismatched_delta_cannot_be_repaired_by_a_later_tool_finish() {
    assert_no_tool_dispatch(vec![
        start(),
        call_start(0),
        Frame::TextDelta {
            content_index: 0,
            delta: "wrong block".into(),
        },
        call_end(0),
        finish("toolUse"),
    ])
    .await;
}

#[tokio::test]
async fn provider_error_after_tool_preview_cannot_execute() {
    let error = json!({
        "role": "assistant",
        "content": [
            { "type": "toolCall", "id": "final", "name": "echo", "arguments": { "n": 42 } }
        ],
        "stopReason": "toolUse",
        "errorMessage": "request interrupted"
    });
    let history = assert_no_tool_dispatch(vec![
        start(),
        call_start(0),
        call_end(0),
        Frame::Error { error },
    ])
    .await;
    assert_eq!(
        history.last().unwrap()["errorMessage"],
        "request interrupted"
    );
}

#[tokio::test]
async fn pending_or_unknown_stop_reason_cannot_dispatch_a_completed_tool() {
    for reason in ["pending", "unknown"] {
        assert_no_tool_dispatch(vec![start(), call_start(0), call_end(0), finish(reason)]).await;
        assert_no_tool_dispatch(vec![Frame::Done {
            message: json!({
                "role": "assistant",
                "stopReason": reason,
                "content": [
                    { "type": "toolCall", "name": "echo", "id": "final", "arguments": { "n": 42 } }
                ]
            }),
        }])
        .await;
    }
}

#[tokio::test]
async fn truncated_tool_preview_gets_one_failure_without_dispatch() {
    let count = AtomicUsize::new(0);
    let provider = callback(move |req: Request| {
        let events = match count.fetch_add(1, Ordering::Relaxed) {
            0 => vec![
                Frame::start(&req.model),
                call_start(0),
                Frame::ToolCallDelta {
                    content_index: 0,
                    delta: r#"{"n":42}"#.into(),
                },
                Frame::finish(StopReason::Length),
            ],
            1 => {
                let result = req.messages.last().unwrap();
                assert_eq!(result["toolCallId"], "draft");
                assert_eq!(result["isError"], true);
                assert!(
                    result["content"][0]["text"]
                        .as_str()
                        .unwrap()
                        .contains("token limit")
                );
                vec![Frame::start(&req.model), Frame::finish(StopReason::Stop)]
            }
            _ => panic!("unexpected extra request"),
        };
        async move { Ok(stream::iter(events).boxed()) }
    });
    let tool = Tool::new(
        "echo",
        json!({ "type": "object" }),
        callback(|_| async { panic!("truncated tool ran") }),
    );
    let agent = configured(provider, vec![tool]);
    agent.prompt("go").await.unwrap();
    assert_eq!(
        agent
            .history()
            .iter()
            .filter(|m| m["role"] == "toolResult")
            .count(),
        1
    );
    assert_eq!(agent.history().last().unwrap()["stopReason"], "stop");
}
