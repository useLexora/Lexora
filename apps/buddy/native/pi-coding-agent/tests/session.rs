//! Behavior from Pi's agent-session-{prompt,retry-events,runtime} and Buddy's
//! createBuddySession, ToolCallArguments and modelRetry suites.
use futures::{StreamExt, stream};
use lexora_agent_core::{
    AgentEvent, Config, Delta, Invocation, Messages, ProviderEvent, Request, StopReason, Tool,
    callback, current_tools,
};
use lexora_pi_coding_agent::{
    AgentSession, Phase, Queue, SessionError, SessionEvent, SessionManager, SessionOptions,
    retry::RetryPolicy,
    warming::{WarmingMode, WarmingStatus},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::{Instant, timeout};

fn model(id: &str) -> Value {
    json!({
        "provider": "fixture",
        "api": "openai-completions",
        "id": id,
        "contextWindow": 128000,
        "maxTokens": 4096,
        "reasoning": false
    })
}

fn answer(text: &str) -> Value {
    json!({
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "timestamp": 2,
        "usage": {"input": 5, "output": 2, "totalTokens": 7},
        "stopReason": "stop"
    })
}

fn failed(error: &str) -> Value {
    let mut value = answer("discard");
    value["stopReason"] = "error".into();
    value["errorMessage"] = error.into();
    value
}

fn call(id: &str, args: Value) -> Value {
    let mut v = answer("invoke");
    v["content"] = json!([{"type": "toolCall", "name": "echo", "id": id, "arguments": args}]);
    v["stopReason"] = "toolUse".into();
    v
}

fn user(s: &str) -> Value {
    json!({"role": "user", "content": s, "timestamp": 1})
}

fn echo(calls: Arc<Mutex<Vec<String>>>) -> Tool {
    Tool::new(
        "echo",
        json!({
            "type": "object",
            "properties": {"n": {"type": "integer"}},
            "required": ["n"],
            "additionalProperties": false
        }),
        callback(move |inv: Invocation| {
            calls.lock().unwrap().push(inv.id);
            async move {
                Ok(json!({
                    "content": [{"type": "text", "text": inv.args["n"].to_string()}],
                    "details": {}
                }))
            }
        }),
    )
}

#[derive(Default, Clone)]
struct Log {
    requests: Arc<Mutex<Vec<Request>>>,
    events: Arc<Mutex<Vec<String>>>,
    calls: Arc<Mutex<Vec<String>>>,
}

impl Log {
    fn options(&self, replies: Vec<Value>) -> SessionOptions {
        let queue = Mutex::new(VecDeque::from(replies));
        let requests = self.requests.clone();
        let events = self.events.clone();
        SessionOptions {
            config: Config {
                model: model("a"),
                delta_stream: Some(callback(move |req: Request| {
                    let mut reply = queue
                        .lock()
                        .unwrap()
                        .pop_front()
                        .expect("unexpected model call");
                    reply["model"] = req.model["id"].clone();
                    reply["provider"] = req.model["provider"].clone();
                    reply["api"] = req.model["api"].clone();
                    requests.lock().unwrap().push(req);
                    async move {
                        let event = if reply["stopReason"] == "error" {
                            ProviderEvent::Error { error: reply }
                        } else {
                            ProviderEvent::Done { message: reply }
                        };
                        Ok(stream::iter([event]).boxed())
                    }
                })),
                ..Default::default()
            },
            retry: RetryPolicy {
                max_retries: Some(2),
                base_delay_ms: 100,
                max_delay_ms: 150,
            },
            observer: Some(Arc::new(move |e| {
                let tag = match e {
                    SessionEvent::Settled => "settled".into(),
                    SessionEvent::EntryAppended(e) => {
                        format!("append {}", e["type"].as_str().unwrap())
                    }
                    SessionEvent::Start { resumed } => format!("start {resumed}"),
                    SessionEvent::Agent(AgentEvent::MessageDelta {
                        delta: Delta::TextDelta(t),
                        content_index,
                        ..
                    }) => format!("text {content_index} {t}"),
                    SessionEvent::Agent(e) => e.to_json()["type"].as_str().unwrap().to_owned(),
                    SessionEvent::RetryStart {
                        attempt, delay_ms, ..
                    } => format!("retry {attempt} {delay_ms}"),
                    SessionEvent::RetryEnd { attempts, success } => {
                        format!("end {attempts} {success}")
                    }
                    SessionEvent::Shutdown { reload } => format!("shutdown {reload}"),
                    SessionEvent::ModelSelected { model, .. } => {
                        format!("model {}", model["id"].as_str().unwrap())
                    }
                    _ => return,
                };
                events.lock().unwrap().push(tag);
            })),
            ..Default::default()
        }
    }

    fn recorded(&self) -> Vec<String> {
        self.events.lock().unwrap().clone()
    }

    fn attempts(&self) -> Vec<String> {
        self.recorded()
            .into_iter()
            .filter(|s| s.starts_with("retry ") || s.starts_with("end "))
            .collect()
    }

    fn models(&self) -> Vec<String> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.model["id"].as_str().unwrap().to_string())
            .collect()
    }

    fn request(&self, n: usize) -> Messages {
        self.requests.lock().unwrap()[n].messages.to_vec()
    }
}

fn start(opts: SessionOptions) -> AgentSession {
    AgentSession::new(SessionManager::in_memory("/test"), opts).unwrap()
}

fn count(s: &AgentSession, role: &str) -> usize {
    s.inspect(|j| {
        j.entries()
            .iter()
            .filter(|e| e["message"]["role"] == role)
            .count()
    })
}

#[test]
fn rejects_missing_model_provider_or_duplicate_tools() {
    let log = Log::default();
    let mut opts = log.options(vec![]);
    opts.config.model = Value::Null;
    assert!(AgentSession::new(SessionManager::in_memory("."), opts).is_err());
    let mut opts = log.options(vec![]);
    opts.config.delta_stream = None;
    assert!(AgentSession::new(SessionManager::in_memory("."), opts).is_err());
    let mut opts = log.options(vec![]);
    opts.tools = vec![echo(log.calls.clone()); 2];
    assert!(AgentSession::new(SessionManager::in_memory("."), opts).is_err());
}

#[tokio::test]
async fn single_prompt_order_and_lifecycle() {
    let log = Log::default();
    let mut s = start(log.options(vec![answer("hello")]));
    assert_eq!(s.phase(), Phase::Idle);
    assert_eq!(
        s.prompt("hi").await.unwrap().last().unwrap()["content"][0]["text"],
        "hello"
    );
    s.shutdown(true);
    s.shutdown(false);
    assert_eq!(
        log.recorded(),
        [
            "start false",
            "agent_start",
            "turn_start",
            "message_start",
            "message_end",
            "message_start",
            "message_end",
            "message_start",
            "message_end",
            "turn_end",
            "agent_end",
            "settled",
            "shutdown true"
        ]
    );
    assert!(matches!(s.prompt("late").await, Err(SessionError::Closed)));
    assert!(s.queue(Queue::Steering, user("no")).is_err());
    assert_eq!(s.phase(), Phase::Closed);
}

#[tokio::test]
async fn typed_deltas_and_unsubscribe() {
    let log = Log::default();
    let mut opts = log.options(vec![]);
    opts.config.delta_stream = Some(callback(|req: Request| async move {
        use ProviderEvent::*;
        Ok(stream::iter([
            ProviderEvent::start(&req.model),
            ThinkingStart { content_index: 0 },
            ThinkingDelta {
                content_index: 0,
                delta: "plan".into(),
            },
            ThinkingEnd {
                content_index: 0,
                content_signature: None,
            },
            TextStart { content_index: 1 },
            TextDelta {
                content_index: 1,
                delta: "你".into(),
            },
            TextDelta {
                content_index: 1,
                delta: "好".into(),
            },
            TextEnd {
                content_index: 1,
                content_signature: None,
            },
            Finish {
                reason: StopReason::Stop,
                usage: None,
                provider_thinking_level: None,
                error_message: None,
            },
        ])
        .boxed())
    }));
    let s = start(opts);
    let seen = Arc::new(Mutex::new(vec![]));
    let out = seen.clone();
    let sub = s.subscribe(move |e, _| {
        if let AgentEvent::MessageDelta {
            content_index,
            delta,
            ..
        } = e
        {
            out.lock()
                .unwrap()
                .push((content_index, delta.kind().as_str()));
        }
    });
    let h = s.prompt("hi").await.unwrap();
    sub.unsubscribe();
    s.prompt("again").await.unwrap();
    assert_eq!(h.last().unwrap()["content"][1]["text"], "你好");
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        &[
            (0, "thinking_start"),
            (0, "thinking_delta"),
            (0, "thinking_end"),
            (1, "text_start"),
            (1, "text_delta"),
            (1, "text_delta"),
            (1, "text_end")
        ]
    );
    assert!(log.recorded().contains(&"text 1 你".into()));
    assert_eq!(count(&s, "assistant"), 2);
}

#[tokio::test]
async fn reusing_session_emits_only_changed_sections() {
    let log = Log::default();
    let mut s = start(log.options(vec![answer("ok"); 3]));
    s.set_sections(vec![("buddy".into(), "enabled".into())]);
    s.prompt("hello").await.unwrap();
    s.prompt("more").await.unwrap();
    assert_eq!(count(&s, "system"), 1);
    s.set_sections(vec![]);
    s.prompt("end").await.unwrap();
    let msgs = log.request(2);
    let patch = msgs.iter().rev().find(|v| v["role"] == "system").unwrap();
    assert_eq!(patch["sections"], json!({"buddy": null}));
    assert_eq!(s.context_usage().unwrap().tokens, 7);
}

#[tokio::test]
async fn custom_entries_stay_custom_in_history_and_materialize_as_user() {
    let log = Log::default();
    let s = start(log.options(vec![answer("ok")]));
    s.send(json!({
        "role": "custom",
        "customType": "buddy",
        "content": "context",
        "display": false,
        "details": {"id": 42}
    }))
    .await
    .unwrap();
    let msg = log.request(0).pop().unwrap();
    assert_eq!(msg["role"], "user");
    assert_eq!(msg["content"][0]["text"], "context");
    assert!(s.inspect(|j| {
        j.entries()
            .iter()
            .any(|e| e["type"] == "custom_message" && e["details"]["id"] == 42)
    }));
    assert!(s.send(answer("no")).await.is_err());
}

#[tokio::test]
async fn images_preserve_text_and_order() {
    let log = Log::default();
    let s = start(log.options(vec![answer("ok")]));
    let image = json!({"type": "image", "mimeType": "image/png", "data": "AQID"});
    s.prompt_with_images("describe", vec![image.clone()])
        .await
        .unwrap();
    assert_eq!(
        log.request(0).last().unwrap()["content"],
        json!([{"type": "text", "text": "describe"}, image])
    );
}

#[tokio::test]
async fn active_tools_are_replaced_atomically() {
    let log = Log::default();
    let mut opts = log.options(vec![answer("ok"); 2]);
    opts.tools = vec![echo(log.calls.clone())];
    let mut s = start(opts);
    assert!(s.set_active_tools(&["absent"]).is_err());
    assert_eq!(s.active_tools().collect::<Vec<_>>(), ["echo"]);
    s.prompt("first").await.unwrap();
    s.set_active_tools(&[]).unwrap();
    s.prompt("second").await.unwrap();
    assert_eq!(current_tools(&log.request(0))[0]["name"], "echo");
    assert!(current_tools(&log.request(1)).is_empty());
}

#[tokio::test]
async fn hidden_declarations_do_not_reach_provider() {
    let log = Log::default();
    let mut opts = log.options(vec![answer("ok")]);
    opts.tools = vec![echo(log.calls.clone())];
    opts.resources.hidden_tools.insert("echo".into());
    let s = start(opts);
    s.prompt("hello").await.unwrap();
    assert!(current_tools(&log.request(0)).is_empty());
    assert_eq!(current_tools(&s.history().to_vec()).len(), 1);
}

#[tokio::test]
async fn schema_failure_never_dispatches_a_side_effect() {
    let log = Log::default();
    let mut opts = log.options(vec![
        call("bad", json!({"n": {"invalid": false}})),
        answer("repaired"),
    ]);
    opts.tools = vec![echo(log.calls.clone())];
    let s = start(opts);
    s.prompt("wrong type").await.unwrap();
    assert!(log.calls.lock().unwrap().is_empty());
    let result = log.request(1).pop().unwrap();
    assert_eq!(result["isError"], true);
    assert_eq!(result["toolCallId"], "bad");
}

#[tokio::test]
async fn approval_hook_denies_a_valid_call() {
    let log = Log::default();
    let mut opts = log.options(vec![call("x", json!({"n": 7})), answer("ok")]);
    opts.tools = vec![echo(log.calls.clone())];
    opts.config.before_tool_call = Some(callback(|_| async {
        Ok(json!({"block": true, "reason": "denied"}))
    }));
    start(opts).prompt("go").await.unwrap();
    assert!(log.calls.lock().unwrap().is_empty());
    assert!(
        log.request(1).last().unwrap()["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("denied")
    );
}

#[tokio::test(start_paused = true)]
async fn retry_budget_and_persistent_journal_have_distinct_views() {
    let log = Log::default();
    let s = start(log.options(vec![
        failed("503 unavailable"),
        failed("ECONNRESET"),
        answer("ok"),
    ]));
    let before = Instant::now();
    let h = s.prompt("once").await.unwrap();
    assert_eq!(Instant::now() - before, Duration::from_millis(250));
    assert_eq!(log.attempts(), ["retry 1 100", "retry 2 150", "end 2 true"]);
    assert_eq!(count(&s, "user"), 1);
    assert_eq!(count(&s, "assistant"), 3);
    assert_eq!(h.iter().filter(|m| m["role"] == "assistant").count(), 1);
    assert!(s.inspect(|j| {
        j.entries()
            .iter()
            .filter(|e| e["type"] == "context_edit")
            .count()
            == 2
    }));
    assert_eq!(s.phase(), Phase::Idle);
}

#[tokio::test(start_paused = true)]
async fn interrupted_call_is_omitted_and_completed_call_is_not_replayed() {
    let log = Log::default();
    let mut error = failed("terminated: other side closed (UND_ERR_SOCKET)");
    error["content"] = json!([
        {"type": "text", "text": "discarded draft"},
        call("unfinished", json!({"n": 2}))["content"][0]
    ]);
    let mut opts = log.options(vec![
        call("completed", json!({"n": 1})),
        error,
        answer("recovered"),
    ]);
    opts.tools = vec![echo(log.calls.clone())];
    let s = start(opts);
    s.prompt("once").await.unwrap();
    assert_eq!(*log.calls.lock().unwrap(), ["completed"]);
    let wire = serde_json::to_string(&log.request(2)).unwrap();
    assert!(wire.contains("completed") && wire.contains("toolResult"));
    assert!(!wire.contains("discarded draft") && !wire.contains("unfinished"));
    assert_eq!(count(&s, "toolResult"), 1);
    assert_eq!(count(&s, "user"), 1);
}

#[tokio::test(start_paused = true)]
async fn last_partial_response_survives_exhaustion() {
    for limit in [0, 2] {
        let log = Log::default();
        let mut opts = log.options(
            (0..=limit)
                .map(|n| {
                    let mut e = failed("other side closed");
                    e["content"][0]["text"] = n.to_string().into();
                    e
                })
                .collect(),
        );
        opts.retry.max_retries = Some(limit);
        let s = start(opts);
        let h = s.prompt("finish").await.unwrap();
        assert_eq!(h.last().unwrap()["stopReason"], "error");
        assert_eq!(h.last().unwrap()["content"][0]["text"], limit.to_string());
        assert_eq!(log.models().len(), limit as usize + 1);
        if limit == 0 {
            assert!(log.attempts().is_empty())
        } else {
            assert_eq!(log.attempts().last().unwrap(), "end 2 false")
        }
    }
}

#[tokio::test(start_paused = true)]
async fn unlimited_stops_on_success_and_permanent_errors() {
    for terminal in [
        answer("ok"),
        failed("401 invalid api key"),
        failed("429 insufficient_quota"),
        failed("400 server_error"),
    ] {
        let log = Log::default();
        let mut replies = vec![failed("Unable to forward upstream stream"); 5];
        replies.push(terminal.clone());
        let mut opts = log.options(replies);
        opts.retry.max_retries = None;
        let s = start(opts);
        let h = s.prompt("retry").await.unwrap();
        assert_eq!(h.last().unwrap()["stopReason"], terminal["stopReason"]);
        assert_eq!(count(&s, "user"), 1);
        assert_eq!(log.models().len(), 6);
    }
}

async fn wait_retry(s: &AgentSession) {
    while s.phase() != Phase::Retrying {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn switch_wakes_retry_without_resetting_budget() {
    let log = Log::default();
    let s = start(log.options(vec![failed("503 service unavailable"); 3]));
    let now = Instant::now();
    let (h, ()) = tokio::join!(s.prompt("switch"), async {
        wait_retry(&s).await;
        s.schedule_model(model("b"), "high").unwrap();
    });
    assert_eq!(h.unwrap().last().unwrap()["stopReason"], "error");
    assert_eq!(log.models(), ["a", "b", "b"]);
    assert_eq!(
        log.attempts(),
        ["retry 1 100", "retry 2 150", "end 2 false"]
    );
    assert_eq!(Instant::now() - now, Duration::from_millis(150));
    assert_eq!(s.thinking_level(), "off");
}

#[tokio::test(start_paused = true)]
async fn new_tool_step_gets_its_own_budget_after_switch() {
    let log = Log::default();
    let err = failed("503 service unavailable");
    let mut opts = log.options(vec![
        err.clone(),
        call("after", json!({"n": 2})),
        err.clone(),
        err,
        answer("ok"),
    ]);
    opts.tools = vec![echo(log.calls.clone())];
    let s = start(opts);
    let (h, ()) = tokio::join!(s.prompt("switch"), async {
        wait_retry(&s).await;
        s.schedule_model(model("b"), "off").unwrap();
    });
    assert_eq!(h.unwrap().last().unwrap()["stopReason"], "stop");
    assert_eq!(log.models(), ["a", "b", "b", "b", "b"]);
    assert_eq!(
        log.attempts(),
        [
            "retry 1 100",
            "end 1 true",
            "retry 1 100",
            "retry 2 150",
            "end 2 true"
        ]
    );
    assert_eq!(*log.calls.lock().unwrap(), ["after"]);
}

#[tokio::test(start_paused = true)]
async fn cancel_backoff_stops_unlimited_and_settles_waiters() {
    let log = Log::default();
    let mut opts = log.options(vec![failed("429 rate limit")]);
    opts.retry.max_retries = None;
    let s = start(opts);
    let (reply, ()) = tokio::join!(s.prompt("stop"), async {
        wait_retry(&s).await;
        s.abort();
        s.wait_for_idle().await;
    });
    assert!(matches!(reply, Err(SessionError::Aborted)));
    assert_eq!(s.phase(), Phase::Idle);
    assert_eq!(log.models(), ["a"]);
    assert_eq!(log.attempts(), ["retry 1 100", "end 1 false"]);
}

#[tokio::test(start_paused = true)]
async fn settings_apply_on_reuse() {
    let log = Log::default();
    let err = failed("503 service unavailable");
    let mut s = start(log.options(vec![err; 4]));
    assert_eq!(s.warming_status(), WarmingStatus::Off);
    s.set_warming(WarmingMode::Streaming);
    s.prompt("original").await.unwrap();
    assert_eq!(log.models().len(), 3);
    s.set_retry(RetryPolicy {
        max_retries: Some(0),
        ..Default::default()
    });
    s.prompt("next").await.unwrap();
    assert_eq!(log.models().len(), 4);
}

#[tokio::test]
async fn active_request_refuses_second_prompt_and_can_be_aborted() {
    let log = Log::default();
    let mut opts = log.options(vec![]);
    opts.config.delta_stream = Some(callback(|_| std::future::pending()));
    let s = start(opts);
    let (hist, ()) = tokio::join!(
        biased;
        s.prompt("one"),
        async {
            assert!(matches!(s.prompt("two").await, Err(SessionError::Busy)));
            assert!(matches!(s.compact(None).await, Err(SessionError::Busy)));
            s.abort();
        }
    );
    assert_eq!(hist.unwrap().last().unwrap()["stopReason"], "aborted");
    assert_eq!(count(&s, "user"), 1);
    assert_eq!(count(&s, "assistant"), 1);
    assert!(
        log.recorded()
            .ends_with(&["agent_end".into(), "settled".into()])
    );
}

#[tokio::test(start_paused = true)]
async fn drop_pending_future_releases_active_run() {
    let log = Log::default();
    let mut opts = log.options(vec![]);
    opts.config.delta_stream = Some(callback(|_| std::future::pending()));
    let s = start(opts);
    assert!(
        timeout(Duration::from_millis(10), s.prompt("stalled"))
            .await
            .is_err()
    );
    assert_eq!(s.phase(), Phase::Idle);
    s.wait_for_idle().await;
    assert!(!s.has_pending_input());
}

#[tokio::test]
async fn steering_precedes_followup_and_continuation_consumes_exactly_once() {
    let log = Log::default();
    let s = start(log.options(vec![answer("ok"); 3]));
    s.prompt("start").await.unwrap();
    s.queue(Queue::FollowUp, user("last")).unwrap();
    s.queue(Queue::Steering, user("first")).unwrap();
    assert!(s.has_pending_input());
    s.continue_run().await.unwrap();
    assert_eq!(log.request(1).last().unwrap()["content"], "first");
    assert_eq!(log.request(2).last().unwrap()["content"], "last");
    assert!(!s.has_pending_input());
    assert!(s.continue_run().await.is_err());
}

#[tokio::test]
async fn branch_rebuilds_context_and_clears_queues() {
    let log = Log::default();
    let mut s = start(log.options(vec![answer("initial"), answer("abandoned"), answer("new")]));
    s.prompt("first").await.unwrap();
    let id = s.inspect(|j| j.leaf_id().unwrap().to_owned());
    s.prompt("second").await.unwrap();
    s.queue(Queue::FollowUp, user("skip")).unwrap();
    s.branch(&id).unwrap();
    s.prompt("third").await.unwrap();
    assert_eq!(count(&s, "assistant"), 3);
    assert!(!s.has_pending_input());
    assert!(
        !serde_json::to_string(&log.request(2))
            .unwrap()
            .contains("abandoned")
    );
}

#[tokio::test]
async fn resume_reuses_id_and_history_without_redeclaring_sections() {
    let log = Log::default();
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("session.jsonl");
    let opts = log.options(vec![answer("first"), answer("second")]);
    let s = AgentSession::new(
        SessionManager::create("/root", &path).unwrap(),
        opts.clone(),
    )
    .unwrap();
    s.prompt("save").await.unwrap();
    drop(s);
    let t = AgentSession::new(SessionManager::open(path).unwrap(), opts).unwrap();
    t.prompt("resume").await.unwrap();
    let requests = log.requests.lock().unwrap();
    assert_eq!(
        requests[0].options["sessionId"],
        requests[1].options["sessionId"]
    );
    assert_eq!(requests[1].options["maxRetries"], 0);
    assert_eq!(requests[1].messages.len(), 4);
    assert!(log.recorded().contains(&"start true".into()));
    assert_eq!(count(&t, "system"), 1);
}

#[tokio::test]
async fn journal_failure_rolls_back_live_history() {
    let log = Log::default();
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("session.jsonl");
    let session = AgentSession::new(
        SessionManager::create(".", &path).unwrap(),
        log.options(vec![answer("unused")]),
    )
    .unwrap();
    std::fs::write(&path, "new owner").unwrap();
    assert!(matches!(
        session.prompt("do not overwrite").await,
        Err(SessionError::Journal(_))
    ));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new owner");
    assert_eq!(count(&session, "user"), 0);
    assert_eq!(
        session.history().to_vec(),
        session.inspect(|j| j.build_context().unwrap().messages)
    );
}

#[test]
fn static_secrets_cannot_follow_a_provider_or_endpoint_change() {
    let log = Log::default();
    let mut opts = log.options(vec![]);
    opts.config.options = json!({"apiKey": "fixture-only"});
    let mut s = start(opts);
    s.set_model(model("b"), "off").unwrap();
    let mut foreign = model("c");
    foreign["baseUrl"] = "https://invalid.test".into();
    assert!(s.set_model(foreign, "off").is_err());
    assert_eq!(s.model()["id"], "b");
}

#[tokio::test]
async fn duplicate_ids_from_fragmented_sse_block_every_call_before_side_effects() {
    let log = Log::default();
    let mut opts = log.options(vec![]);
    opts.tools = vec![echo(log.calls.clone())];
    opts.retry.max_retries = Some(0);
    opts.config.delta_stream = Some(callback(|req: Request| async move {
        let calls = (0..2)
            .map(|index| {
                json!({
                    "index": index,
                    "id": "same",
                    "type": "function",
                    "function": {"name": "echo", "arguments": json!({"n": index}).to_string()}
                })
            })
            .collect::<Vec<_>>();
        let first = json!({
            "id": "response",
            "choices": [{"index": 0, "delta": {"tool_calls": calls}, "finish_reason": null}]
        });
        let last = json!({
            "id": "response",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]
        });
        let wire = format!("data: {first}\n\ndata: {last}\n\ndata: [DONE]\n\n");
        Ok(stream::iter(lexora_pi_ai::decode_bytes(&req, wire.as_bytes().chunks(3))).boxed())
    }));
    let s = start(opts);
    let h = s.prompt("execute once").await.unwrap();
    let reply = h.last().unwrap();
    assert_eq!(reply["stopReason"], "error");
    assert!(
        reply["errorMessage"]
            .as_str()
            .unwrap()
            .contains("duplicate or empty tool call IDs")
    );
    assert_eq!(reply["content"].as_array().unwrap().len(), 2);
    assert_eq!(reply["content"][0]["arguments"]["n"], 0);
    assert_eq!(reply["content"][1]["arguments"]["n"], 1);
    assert!(s.inspect(|j| j.entries().iter().any(|e| e["message"] == *reply)));
    assert!(log.calls.lock().unwrap().is_empty());
    assert_eq!(count(&s, "toolResult"), 0);
}

#[tokio::test]
async fn malformed_arguments_are_preserved_in_history_without_dispatch() {
    let log = Log::default();
    let mut bad = call("invalid", json!({"n": 42}));
    bad["content"][0]["argumentsError"] = "Unexpected end of input".into();
    let mut opts = log.options(vec![bad, answer("ok")]);
    opts.tools = vec![echo(log.calls.clone())];
    let s = start(opts);
    s.prompt("test").await.unwrap();
    assert!(log.calls.lock().unwrap().is_empty());
    assert_eq!(log.request(1).last().unwrap()["isError"], true);
    assert!(s.inspect(|j| {
        j.entries()
            .iter()
            .any(|e| e["message"]["content"][0]["argumentsError"] == "Unexpected end of input")
    }));
}

#[tokio::test]
async fn pi_scalar_coercion_does_not_mutate_the_journal() {
    let log = Log::default();
    let mut opts = log.options(vec![call("coerce", json!({"n": false})), answer("ok")]);
    opts.tools = vec![echo(log.calls.clone())];
    let s = start(opts);
    s.prompt("test").await.unwrap();
    assert_eq!(*log.calls.lock().unwrap(), ["coerce"]);
    assert_eq!(log.request(1).last().unwrap()["content"][0]["text"], "0");
    assert!(s.inspect(|j| {
        j.entries()
            .iter()
            .any(|e| e["message"]["content"][0]["arguments"]["n"] == false)
    }));
}
