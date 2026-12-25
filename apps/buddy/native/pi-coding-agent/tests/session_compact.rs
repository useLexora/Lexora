//! End-to-end session checks for Pi compaction and Buddy's modelRetry and
//! cacheWarming flows. Only the remote model is replaced by a typed stream.
use futures::{StreamExt, stream};
use lexora_agent_core::{
    AgentEvent, Config, Invocation, ProviderEvent as Event, Request, StopReason, Tool, callback,
};
use lexora_pi_coding_agent::{
    AgentSession, CompactionReason, Phase, Queue, SessionError, SessionEvent, SessionManager,
    SessionOptions,
    compaction::CompactionSettings,
    retry::RetryPolicy,
    warming::{WarmingMode, WarmingStatus},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::Notify,
    time::{Instant, advance},
};

const CHECKPOINT: &str = "Preserved task context before switching models";
const OVERFLOW: &str = "input exceeds the context window";

fn model(id: &str) -> Value {
    let window = if id == "small" { 8192 } else { 200000 };
    json!({
        "api": "anthropic-messages",
        "provider": "fixture",
        "id": id,
        "contextWindow": window,
        "maxTokens": 1024,
        "reasoning": true,
        "promptCache": {"short": 20},
        "cost": {"input": 100, "output": 1, "cacheRead": 1, "cacheWrite": 100}
    })
}

#[derive(Clone, Copy)]
enum Reply {
    Text(&'static str, u64),
    Length(&'static str, u64, u64),
    Call(&'static str, u64),
    Error(&'static str),
    Warm,
}

impl Reply {
    fn events(self, model: &Value) -> Vec<Event> {
        let mut frames = vec![Event::start(model)];
        let (reason, tokens, error) = match self {
            Reply::Text(s, n) | Reply::Length(s, n, _) => {
                frames.extend([
                    Event::TextStart { content_index: 0 },
                    Event::TextDelta {
                        content_index: 0,
                        delta: s.into(),
                    },
                    Event::TextEnd {
                        content_index: 0,
                        content_signature: None,
                    },
                ]);
                let reason = if matches!(self, Reply::Length(..)) {
                    StopReason::Length
                } else {
                    StopReason::Stop
                };
                (reason, n, None)
            }
            Reply::Call(id, n) => {
                frames.extend([
                    Event::ToolCallStart {
                        content_index: 0,
                        id: id.into(),
                        tool_name: "inspect".into(),
                    },
                    Event::ToolCallDelta {
                        content_index: 0,
                        delta: "{}".into(),
                    },
                    Event::ToolCallEnd {
                        content_index: 0,
                        tool_call: json!({
                            "type": "toolCall",
                            "name": "inspect",
                            "id": id,
                            "arguments": {}
                        }),
                    },
                ]);
                (StopReason::ToolUse, n, None)
            }
            Reply::Error(message) => (StopReason::Error, 0, Some(message.into())),
            Reply::Warm => (StopReason::Length, 100001, None),
        };
        let usage = if let Reply::Length(_, input, output) = self {
            json!({
                "input": input,
                "output": output,
                "cacheRead": 0,
                "cacheWrite": 0,
                "totalTokens": input + output
            })
        } else if matches!(self, Reply::Warm) {
            json!({
                "input": 0,
                "output": 1,
                "cacheRead": 100000,
                "cacheWrite": 0,
                "totalTokens": 100001,
                "cost": {"total": 0.100001}
            })
        } else {
            json!({
                "input": tokens,
                "output": 0,
                "cacheRead": 0,
                "cacheWrite": 0,
                "totalTokens": tokens
            })
        };
        frames.push(Event::Finish {
            reason,
            usage: Some(usage),
            provider_thinking_level: None,
            error_message: error,
        });
        frames
    }
}

fn summary(req: &Request) -> bool {
    req.options["cacheRetention"] == "none"
}

fn transcript(req: &Request) -> String {
    serde_json::to_string(&req.messages.to_vec()).unwrap()
}

#[derive(Default, Clone)]
struct Fixture {
    requests: Arc<Mutex<Vec<Request>>>,
    events: Arc<Mutex<Vec<String>>>,
    completions: Arc<Mutex<Vec<(CompactionReason, bool)>>>,
    tool_gate: Option<Arc<Notify>>,
    summary_gate: Option<Arc<Notify>>,
    summary_error: Option<&'static str>,
}

impl Fixture {
    fn session(&self, replies: Vec<Reply>) -> AgentSession {
        AgentSession::new(
            SessionManager::in_memory("/workspace"),
            self.options(replies),
        )
        .unwrap()
    }

    fn options(&self, replies: Vec<Reply>) -> SessionOptions {
        let replies = Mutex::new(VecDeque::from(replies));
        let fixture = self.clone();
        let send = callback(move |request: Request| {
            let (reply, gate) = if summary(&request) {
                (
                    fixture
                        .summary_error
                        .map(Reply::Error)
                        .unwrap_or(Reply::Text(CHECKPOINT, 31)),
                    fixture.summary_gate.clone(),
                )
            } else if request.options["maxTokens"] == 1 {
                (Reply::Warm, None)
            } else {
                (
                    replies
                        .lock()
                        .unwrap()
                        .pop_front()
                        .expect("unexpected agent request"),
                    None,
                )
            };
            let frames = reply.events(&request.model);
            fixture.requests.lock().unwrap().push(request);
            async move {
                if let Some(gate) = gate {
                    gate.notified().await
                }
                Ok(stream::iter(frames).boxed())
            }
        });
        let gate = self.tool_gate.clone();
        let tool = Tool::new(
            "inspect",
            json!({"type": "object", "properties": {}}),
            callback(move |inv: Invocation| {
                let gate = gate.clone();
                async move {
                    if let Some(gate) = gate {
                        gate.notified().await;
                    }
                    Ok(json!({
                        "content": [{"type": "text", "text": format!("inspected {}", inv.id)}],
                        "details": {}
                    }))
                }
            }),
        );
        let events = self.events.clone();
        let completions = self.completions.clone();
        SessionOptions {
            config: Config {
                model: model("large"),
                delta_stream: Some(send),
                ..Default::default()
            },
            tools: vec![tool],
            retry: RetryPolicy {
                max_retries: Some(2),
                base_delay_ms: 60000,
                max_delay_ms: 60000,
            },
            compaction: CompactionSettings {
                enabled: true,
                keep_recent_tokens: 1,
                reserve_tokens: 1024,
            },
            observer: Some(Arc::new(move |e| {
                let label = match e {
                    SessionEvent::CompactionStart { automatic, reason } => {
                        assert_eq!(automatic, reason != CompactionReason::Manual);
                        if automatic {
                            "auto".to_owned()
                        } else {
                            "manual".to_owned()
                        }
                    }
                    SessionEvent::CompactionEnd {
                        reason,
                        success,
                        aborted,
                        result,
                        error,
                        will_retry,
                    } => {
                        assert_eq!(success, result.is_some());
                        if let Some(checkpoint) = result {
                            assert!(!aborted);
                            assert!(error.is_none());
                            assert!(checkpoint.estimated_tokens_after.is_some());
                            assert!(
                                checkpoint.usage["totalTokens"]
                                    .as_u64()
                                    .is_some_and(|v| v > 0)
                            );
                        } else if !aborted {
                            assert!(error.is_some_and(|s| !s.is_empty()));
                            assert!(!will_retry);
                        }
                        completions.lock().unwrap().push((reason, will_retry));
                        format!("end {success} {aborted}")
                    }
                    SessionEvent::RetryStart { attempt, .. } => format!("retry {attempt}"),
                    SessionEvent::RetryEnd { success, .. } => format!("retried {success}"),
                    SessionEvent::ModelSelected { model, .. } => {
                        model["id"].as_str().unwrap().to_owned()
                    }
                    SessionEvent::Agent(AgentEvent::ToolExecutionStart { call }) => {
                        format!("tool {}", call["id"].as_str().unwrap())
                    }
                    _ => return,
                };
                events.lock().unwrap().push(label);
            })),
            ..Default::default()
        }
    }

    fn log(&self) -> Vec<String> {
        self.events.lock().unwrap().clone()
    }

    fn completions(&self) -> Vec<(CompactionReason, bool)> {
        self.completions.lock().unwrap().clone()
    }

    fn routes(&self) -> Vec<String> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .map(|r| {
                let model = r.model["id"].as_str().unwrap();
                if summary(r) {
                    format!("{model} summary")
                } else {
                    model.to_owned()
                }
            })
            .collect()
    }

    fn last_request(&self) -> Request {
        self.requests.lock().unwrap().last().unwrap().clone()
    }
}

fn count(session: &AgentSession, kind: &str) -> usize {
    session.inspect(|s| s.entries().iter().filter(|e| e["type"] == kind).count())
}

fn user_count(session: &AgentSession) -> usize {
    session.inspect(|s| {
        s.entries()
            .iter()
            .filter(|e| e["type"] == "message" && e["message"]["role"] == "user")
            .count()
    })
}

#[tokio::test]
async fn manual_checkpoint_persists_usage_and_changes_only_the_active_projection() {
    let f = Fixture::default();
    let s = f.session(vec![
        Reply::Text("keep this answer", 20000),
        Reply::Text("next", 52),
    ]);
    assert!(matches!(s.compact(None).await, Err(SessionError::Empty)));
    s.prompt("original question").await.unwrap();
    assert!(s.can_compact());
    let before = s.history();
    let result = s.compact(Some("keep exact file paths")).await.unwrap();
    assert_eq!(f.log(), ["manual", "end true false"]);
    assert_eq!(f.completions(), [(CompactionReason::Manual, false)]);
    assert_eq!(result.tokens_before, 20000);
    let after = s
        .history()
        .iter()
        .map(lexora_pi_coding_agent::compaction::estimate_tokens)
        .sum::<u64>();
    assert_eq!(result.estimated_tokens_after, Some(after));
    assert_eq!(
        serde_json::to_value(&result).unwrap()["estimatedTokensAfter"],
        after
    );
    assert!(after < result.tokens_before);
    assert!(result.summary.contains(CHECKPOINT));
    assert!(transcript(&f.last_request()).contains("keep exact file paths"));
    assert_eq!(s.phase(), Phase::Idle);
    assert!(s.context_usage().is_none());
    assert!(!s.can_compact());
    assert_eq!(before.last(), s.history().last());
    s.inspect(|tree| {
        let checkpoint = tree.leaf_entry().unwrap();
        assert_eq!(checkpoint["type"], "compaction");
        assert_eq!(checkpoint["usage"]["totalTokens"], 31);
        assert_eq!(checkpoint["summary"], result.summary);
        assert_eq!(checkpoint["firstKeptEntryId"], result.first_kept_entry_id);
        assert_eq!(tree.build_context().unwrap().messages, s.history().to_vec());
    });
    s.prompt("continue").await.unwrap();
    assert!(transcript(&f.last_request()).contains(CHECKPOINT));
    assert_eq!(s.context_usage().unwrap().tokens, 52);
    assert_eq!(user_count(&s), 2);
}

#[tokio::test]
async fn cancelled_summary_does_not_change_journal_or_active_history() {
    let f = Fixture {
        summary_gate: Some(Arc::default()),
        ..Default::default()
    };
    let s = f.session(vec![Reply::Text("answer", 200)]);
    s.prompt("question").await.unwrap();
    let before = s.inspect(|tree| tree.entries().to_vec());
    let history = s.history();
    let compact = s.compact(None);
    tokio::pin!(compact);
    assert!(futures::poll!(&mut compact).is_pending());
    assert_eq!(s.phase(), Phase::Compacting);
    assert!(matches!(s.prompt("busy").await, Err(SessionError::Busy)));
    s.abort();
    assert!(matches!(compact.await, Err(SessionError::Aborted)));
    assert!(f.last_request().signal.is_cancelled());
    assert_eq!(f.log(), ["manual", "end false true"]);
    assert_eq!(s.phase(), Phase::Idle);
    assert_eq!(s.inspect(|tree| tree.entries().to_vec()), before);
    assert_eq!(s.history().to_vec(), history.to_vec());
}

#[tokio::test]
async fn failed_summary_keeps_the_previous_branch_intact() {
    let f = Fixture {
        summary_error: Some("401 invalid API key"),
        ..Default::default()
    };
    let s = f.session(vec![Reply::Text("answer", 200)]);
    s.prompt("question").await.unwrap();
    let history = s.history();
    let err = s.compact(None).await.unwrap_err().to_string();
    assert!(err.contains("401 invalid API key"));
    assert_eq!(f.log(), ["manual", "end false false"]);
    assert_eq!(count(&s, "compaction"), 0);
    assert_eq!(s.history().to_vec(), history.to_vec());
    assert_eq!(s.phase(), Phase::Idle);
}

#[tokio::test]
async fn threshold_crossing_compacts_at_completion_and_does_not_repeat_before_input() {
    let f = Fixture::default();
    let s = f.session(vec![Reply::Text("answer", 199000), Reply::Text("ok", 10)]);
    let reply = s.prompt("first").await.unwrap();
    assert_eq!(f.completions(), [(CompactionReason::Threshold, false)]);
    assert_eq!(reply.last().unwrap()["content"][0]["text"], "answer");
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(f.routes(), ["large", "large summary"]);
    assert!(s.context_usage().is_none());
    s.prompt("new question").await.unwrap();
    assert_eq!(f.routes(), ["large", "large summary", "large"]);
    assert_eq!(f.log(), ["auto", "end true false"]);
    assert!(!transcript(&f.requests.lock().unwrap()[1]).contains("new question"));
    let final_context = transcript(&f.last_request());
    assert!(final_context.contains(CHECKPOINT));
    assert!(final_context.contains("new question"));
    assert_eq!(user_count(&s), 2);
}

#[tokio::test]
async fn overflow_recovers_once_without_resubmitting_failed_assistant_content() {
    let f = Fixture::default();
    let s = f.session(vec![
        Reply::Text("old answer", 1200),
        Reply::Error(OVERFLOW),
        Reply::Text("ok", 40),
    ]);
    s.prompt("some history").await.unwrap();
    let result = s.prompt("latest").await.unwrap();
    assert_eq!(result.last().unwrap()["stopReason"], "stop");
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(count(&s, "context_edit"), 1);
    assert_eq!(user_count(&s), 2);
    assert_eq!(f.log(), ["auto", "end true false"]);
    let context = transcript(&f.last_request());
    assert!(context.contains(CHECKPOINT));
    assert!(!context.contains(OVERFLOW));
    s.inspect(|tree| {
        assert!(
            tree.entries()
                .iter()
                .any(|e| e["message"]["errorMessage"] == OVERFLOW)
        )
    });
}

#[tokio::test]
async fn repeated_overflow_returns_the_second_failure_without_looping() {
    let f = Fixture::default();
    let s = f.session(vec![
        Reply::Text("old", 10),
        Reply::Error(OVERFLOW),
        Reply::Error(OVERFLOW),
    ]);
    s.prompt("first").await.unwrap();
    let result = s.prompt("latest").await.unwrap();
    assert_eq!(
        f.completions(),
        [
            (CompactionReason::Overflow, true),
            (CompactionReason::Overflow, false)
        ]
    );
    assert_eq!(result.last().unwrap()["errorMessage"], OVERFLOW);
    assert_eq!(f.log(), ["auto", "end true false", "end false false"]);
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(count(&s, "context_edit"), 1);
}

#[tokio::test]
async fn idle_model_switch_compacts_with_the_new_model_before_the_next_request() {
    let f = Fixture::default();
    let mut s = f.session(vec![Reply::Text("answer", 20000), Reply::Text("ok", 10)]);
    s.prompt("remember this task").await.unwrap();
    s.set_model(model("small"), "off").unwrap();
    assert_eq!(s.model()["id"], "small");
    let result = s.prompt("continue").await.unwrap();
    assert_eq!(f.routes(), ["large", "small summary", "small"]);
    assert_eq!(result.last().unwrap()["model"], "small");
    assert!(transcript(&f.last_request()).contains(CHECKPOINT));
    assert_eq!(user_count(&s), 2);
}

#[tokio::test(start_paused = true)]
async fn switching_during_backoff_wakes_the_retry_and_compacts_on_the_smaller_model() {
    let f = Fixture::default();
    let s = f.session(vec![
        Reply::Text("answer", 20000),
        Reply::Error("503 service unavailable"),
        Reply::Text("recovered", 40),
    ]);
    s.prompt(&"Retain this task context for a smaller model later. ".repeat(2000))
        .await
        .unwrap();
    let now = Instant::now();
    let run = s.prompt("continue");
    tokio::pin!(run);
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(s.phase(), Phase::Retrying);
    s.schedule_model(model("small"), "off").unwrap();
    let result = run.await.unwrap();
    assert_eq!(Instant::now(), now);
    assert_eq!(result.last().unwrap()["model"], "small");
    assert_eq!(
        f.log(),
        ["retry 1", "small", "auto", "end true false", "retried true"]
    );
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(count(&s, "context_edit"), 1);
    assert_eq!(user_count(&s), 2);
    assert!(transcript(&f.last_request()).contains(CHECKPOINT));
    assert!(
        f.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| summary(r))
            .all(|r| r.model["id"] == "small")
    );
    s.inspect(|tree| {
        assert!(
            tree.entries()
                .iter()
                .any(|e| e["message"]["stopReason"] == "error" && e["message"]["model"] == "large")
        )
    });
}

#[tokio::test(start_paused = true)]
async fn model_switch_during_compaction_applies_after_the_current_tool_turn() {
    let tool = Arc::new(Notify::new());
    let summary = Arc::new(Notify::new());
    let f = Fixture {
        tool_gate: Some(tool.clone()),
        summary_gate: Some(summary.clone()),
        ..Default::default()
    };
    let s = f.session(vec![
        Reply::Call("one", 20000),
        Reply::Call("two", 30),
        Reply::Text("finished", 15),
    ]);
    let run = s.prompt("Inspect the directory");
    tokio::pin!(run);
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(f.log(), ["tool one"]);
    s.schedule_model(model("small"), "off").unwrap();
    assert_eq!(s.model()["id"], "large");
    tool.notify_one();
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(s.phase(), Phase::Compacting);
    assert_eq!(s.model()["id"], "small");
    s.schedule_model(model("large"), "off").unwrap();
    summary.notify_one();
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(
        f.log(),
        ["tool one", "small", "auto", "end true false", "tool two"]
    );
    assert_eq!(s.model()["id"], "small");
    let context = transcript(&f.last_request());
    assert!(context.contains(CHECKPOINT));
    assert!(context.contains("inspected one"));
    tool.notify_one();
    let result = run.await.unwrap();
    assert_eq!(result.last().unwrap()["model"], "large");
    assert_eq!(f.routes(), ["large", "small summary", "small", "large"]);
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(user_count(&s), 1);
}

#[tokio::test(start_paused = true)]
async fn one_cache_warm_is_durable_during_tool_wait_and_never_enters_history() {
    let tool = Arc::new(Notify::new());
    let f = Fixture {
        tool_gate: Some(tool.clone()),
        ..Default::default()
    };
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let tree = SessionManager::create("/workspace", &path).unwrap();
    let mut options = f.options(vec![Reply::Call("wait", 100000), Reply::Text("done", 10)]);
    options.warming = WarmingMode::Streaming;
    let s = AgentSession::new(tree, options).unwrap();
    let run = s.prompt("wait");
    tokio::pin!(run);
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(s.warming_status(), WarmingStatus::Scheduled);
    advance(Duration::from_secs(10)).await;
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(count(&s, "usage"), 1);
    tool.notify_one();
    let result = run.await.unwrap();
    assert_eq!(s.warming_status(), WarmingStatus::Idle);
    assert!(result.iter().all(|m| m["usage"]["output"] != 1));
    let tree = SessionManager::open(path).unwrap();
    let records = tree
        .entries()
        .iter()
        .filter(|e| e["type"] == "usage")
        .collect::<Vec<_>>();
    assert_eq!(records.len(), 1);
    let record = records[0];
    assert_eq!(record["kind"], "cache_warm");
    assert_eq!(record["provider"], "fixture");
    assert_eq!(record["model"], "large");
    assert_eq!(record["usage"]["cacheRead"], 100000);
    assert_eq!(record["usage"]["cost"]["total"], 0.100001);
}

#[tokio::test]
async fn successful_silent_overflow_compacts_once_without_retrying_the_answer() {
    let f = Fixture::default();
    let s = f.session(vec![Reply::Text("completed", 200001)]);
    let result = s.prompt("finish this task").await.unwrap();
    assert_eq!(result.last().unwrap()["stopReason"], "stop");
    assert_eq!(f.completions(), [(CompactionReason::Overflow, false)]);
    assert_eq!(result.last().unwrap()["content"][0]["text"], "completed");
    assert_eq!(f.routes(), ["large", "large summary"]);
    assert_eq!(f.log(), ["auto", "end true false"]);
    assert_eq!(count(&s, "context_edit"), 0);
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(user_count(&s), 1);
    assert_eq!(s.phase(), Phase::Idle);
}

#[tokio::test]
async fn manual_compaction_uses_the_current_reasoning_level_and_reopens_from_disk() {
    let f = Fixture::default();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let tree = SessionManager::create("/workspace", &path).unwrap();
    let mut s = AgentSession::new(tree, f.options(vec![Reply::Text("answer", 91)])).unwrap();
    s.prompt("first question").await.unwrap();
    s.set_model(model("small"), "high").unwrap();
    let result = s.compact(None).await.unwrap();
    let req = f.last_request();
    assert_eq!(req.model["id"], "small");
    assert_eq!(req.options["reasoning"], "high");
    let reopened = SessionManager::open(&path).unwrap();
    let checkpoint = reopened.leaf_entry().unwrap();
    assert_eq!(checkpoint["type"], "compaction");
    assert_eq!(checkpoint["summary"], result.summary);
    assert_eq!(checkpoint["tokensBefore"], 91);
    assert_eq!(
        reopened.build_context().unwrap().messages,
        s.history().to_vec()
    );
}

#[tokio::test(start_paused = true)]
async fn scheduling_a_different_model_stops_the_previous_cache_timer_before_the_tool_finishes() {
    let tool = Arc::new(Notify::new());
    let f = Fixture {
        tool_gate: Some(tool.clone()),
        ..Default::default()
    };
    let mut options = f.options(vec![Reply::Call("wait", 100000), Reply::Text("done", 10)]);
    options.warming = WarmingMode::Streaming;
    let s = AgentSession::new(SessionManager::in_memory("/workspace"), options).unwrap();
    let run = s.prompt("wait for inspection");
    tokio::pin!(run);
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(s.warming_status(), WarmingStatus::Scheduled);
    s.schedule_model(model("other"), "off").unwrap();
    advance(Duration::from_secs(10)).await;
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(f.routes(), ["large"]);
    assert_eq!(count(&s, "usage"), 0);
    tool.notify_one();
    let result = run.await.unwrap();
    assert_eq!(result.last().unwrap()["model"], "other");
    assert_eq!(f.routes(), ["large", "other"]);
}

#[tokio::test]
async fn an_empty_first_overflow_is_omitted_before_evaluating_the_recovery_suffix() {
    let f = Fixture::default();
    let s = f.session(vec![Reply::Error(OVERFLOW), Reply::Text("recovered", 72)]);
    let result = s.prompt(&"Long initial task. ".repeat(2400)).await.unwrap();
    assert_eq!(f.routes(), ["large", "large summary", "large"]);
    assert_eq!(result.last().unwrap()["content"][0]["text"], "recovered");
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(count(&s, "context_edit"), 1);
    assert_eq!(user_count(&s), 1);
    let requests = f.requests.lock().unwrap();
    assert!(transcript(&requests[1]).contains("Long initial task."));
    assert!(!transcript(&requests[1]).contains(OVERFLOW));
    assert!(transcript(&requests[2]).contains(CHECKPOINT));
}

#[tokio::test]
async fn automatic_summary_failure_leaves_a_successful_answer_available() {
    let f = Fixture {
        summary_error: Some("401 invalid API key"),
        ..Default::default()
    };
    let s = f.session(vec![Reply::Text("already delivered", 199000)]);
    let result = s.prompt("finish this").await.unwrap();
    assert_eq!(
        result.last().unwrap()["content"][0]["text"],
        "already delivered"
    );
    assert_eq!(result.to_vec(), s.history().to_vec());
    assert_eq!(f.log(), ["auto", "end false false"]);
    assert_eq!(count(&s, "context_edit"), 0);
    assert_eq!(count(&s, "compaction"), 0);
    assert_eq!(s.phase(), Phase::Idle);
}

#[tokio::test]
async fn truncated_response_below_the_model_cap_is_omitted_and_recovered_once() {
    let f = Fixture::default();
    let s = f.session(vec![
        Reply::Length("incomplete output", 900, 23),
        Reply::Text("final output", 20),
    ]);
    let result = s.prompt("summarize this task").await.unwrap();
    assert_eq!(result.last().unwrap()["content"][0]["text"], "final output");
    assert_eq!(count(&s, "context_edit"), 1);
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(f.routes(), ["large", "large summary", "large"]);
    assert!(!transcript(&f.last_request()).contains("incomplete output"));
    s.inspect(|tree| {
        assert!(
            tree.entries()
                .iter()
                .any(|e| e["message"]["stopReason"] == "length")
        )
    });
}

#[tokio::test]
async fn reaching_the_model_output_cap_under_the_threshold_does_not_retry_or_summarize() {
    let f = Fixture::default();
    let s = f.session(vec![Reply::Length("at cap", 900, 1024)]);
    let result = s.prompt("finish this").await.unwrap();
    assert_eq!(result.last().unwrap()["stopReason"], "length");
    assert_eq!(count(&s, "context_edit"), 0);
    assert_eq!(count(&s, "compaction"), 0);
    assert_eq!(f.routes(), ["large"]);
}

#[tokio::test]
async fn reaching_the_model_output_cap_above_the_threshold_compacts_without_retry() {
    let f = Fixture::default();
    let s = f.session(vec![Reply::Length("at cap", 198000, 1024)]);
    let result = s.prompt("finish this").await.unwrap();
    assert_eq!(result.last().unwrap()["stopReason"], "length");
    assert_eq!(count(&s, "context_edit"), 0);
    assert_eq!(count(&s, "compaction"), 1);
    assert_eq!(f.routes(), ["large", "large summary"]);
}

#[tokio::test]
async fn follow_up_arriving_during_automatic_compaction_is_delivered_once() {
    let gate = Arc::new(Notify::new());
    let f = Fixture {
        summary_gate: Some(gate.clone()),
        ..Default::default()
    };
    let s = f.session(vec![
        Reply::Text("first answer", 199000),
        Reply::Text("second answer", 33),
    ]);
    let run = s.prompt("first task");
    tokio::pin!(run);
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(s.phase(), Phase::Compacting);
    s.queue(
        Queue::FollowUp,
        json!({"role": "user", "content": "follow-up task", "timestamp": 0}),
    )
    .unwrap();
    assert!(s.has_pending_input());
    gate.notify_one();
    let result = run.await.unwrap();
    assert_eq!(
        result.last().unwrap()["content"][0]["text"],
        "second answer"
    );
    assert_eq!(f.routes(), ["large", "large summary", "large"]);
    let request = transcript(&f.last_request());
    assert!(request.contains(CHECKPOINT));
    assert_eq!(request.matches("follow-up task").count(), 1);
    assert_eq!(user_count(&s), 2);
    assert!(!s.has_pending_input());
}
