//! Behavior ports of pi-agent-core 1.10.0 test/agent.test.ts, in source order.
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::{StreamExt, stream};
use lexora_agent_core::*;
use serde_json::{Value, json};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

fn user(text: &str) -> Value {
    json!({ "role": "user", "content": text, "timestamp": 1 })
}

fn assistant(text: &str) -> Value {
    json!({
        "role": "assistant",
        "content": [{ "type": "text", "text": text }],
        "api": "openai-responses",
        "provider": "openai",
        "model": "mock",
        "stopReason": "stop",
        "timestamp": 2,
        "usage": {
            "input": 0,
            "output": 0,
            "cacheRead": 0,
            "cacheWrite": 0,
            "totalTokens": 0,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
        }
    })
}

fn calls(names: &[&str]) -> Value {
    let mut message = assistant("");
    message["stopReason"] = json!("toolUse");
    message["content"] = Value::Array(names.iter().enumerate().map(|(i,name)| {
        json!({ "type": "toolCall", "name": name, "id": format!("call-{}", i+1), "arguments": {} })
    }).collect());
    message
}

fn outcome(text: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "details": { "status": text } })
}

fn tool(name: &'static str) -> Tool {
    let mut tool = Tool::new(
        name,
        json!({ "type": "object", "properties": {} }),
        callback(move |_| async move { Ok(outcome(name)) }),
    );
    tool.declaration["description"] = json!(format!("{name} tool"));
    tool
}

fn options(stream: StreamFn) -> AgentOptions {
    AgentOptions {
        config: Config {
            stream: Some(stream),
            ..Config::default()
        },
        ..AgentOptions::default()
    }
}

fn unused() -> AgentOptions {
    options(callback(|_| async {
        panic!("unexpected provider request")
    }))
}

fn scripted(responses: Messages) -> AgentOptions {
    let script = Mutex::new(responses.into_iter());
    options(callback(move |_| {
        let message = script
            .lock()
            .unwrap()
            .next()
            .expect("unexpected provider request");
        async move { Ok(Response::complete(message)) }
    }))
}

type Requests = Arc<Mutex<Vec<Request>>>;

fn recording() -> (AgentOptions, Requests) {
    let requests = Requests::default();
    let log = requests.clone();
    (
        options(callback(move |req| {
            log.lock().unwrap().push(req);
            async { Ok(Response::complete(assistant("Processed"))) }
        })),
        requests,
    )
}

fn events(agent: &Agent) -> Arc<Mutex<Messages>> {
    let log = Arc::new(Mutex::new(Vec::new()));
    let output = log.clone();
    agent.subscribe_sync(move |event, _| output.lock().unwrap().push(event));
    log
}

fn roles(messages: &[Value]) -> Vec<&str> {
    messages
        .iter()
        .map(|m| m["role"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn agent_01_default_stream_for_legacy_caller() {
    let count = Arc::new(AtomicUsize::new(0));
    let called = count.clone();
    set_default_stream_fn(Some(callback(move |_| {
        called.fetch_add(1, Ordering::SeqCst);
        async { Ok(Response::complete(assistant("fallback"))) }
    })));
    let agent = Agent::new(AgentOptions::default()).unwrap();
    set_default_stream_fn(None);
    agent.prompt("Hello").await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert_eq!(
        agent.state().messages[1]["content"],
        assistant("fallback")["content"]
    );
}

#[test]
fn agent_02_default_state() {
    let agent = Agent::new(unused()).unwrap();
    let state = agent.state();
    assert_eq!(state.model["id"], "unknown");
    assert_eq!(state.thinking_level, "off");
    assert!(state.tools.is_empty());
    assert!(state.messages.is_empty());
    assert!(!state.is_streaming);
    assert!(state.streaming_message.is_none());
    assert!(state.pending_tool_calls.is_empty());
    assert!(state.error_message.is_none());
}

#[test]
fn agent_03_custom_initial_state() {
    let mut opts = unused();
    let model = json!({ "provider": "openai", "id": "gpt-4o-mini" });
    opts.initial_state.system_prompt = "You are a helpful assistant.".into();
    opts.initial_state.model = model.clone();
    opts.initial_state.thinking_level = "low".into();
    let state = Agent::new(opts).unwrap().state();
    assert_eq!(
        state.messages,
        [json!({ "role": "system", "content": "You are a helpful assistant.", "timestamp": 0 })]
    );
    assert_eq!(state.model, model);
    assert_eq!(state.thinking_level, "low");
}

#[test]
fn agent_04_initial_prompt_and_tool_declarations() {
    let mut opts = unused();
    opts.initial_state.system_prompt = "You are helpful.".into();
    opts.initial_state.tools = vec![tool("echo")];
    let state = Agent::new(opts).unwrap().state();
    let system = &state.messages[0];
    assert_eq!(system["role"], "system");
    assert_eq!(system["content"], "You are helpful.");
    assert_eq!(system["toolsAdded"], json!([tool("echo").declaration]));
}

#[tokio::test]
async fn agent_05_declare_tool_loadout_changes_once() {
    let (mut opts, requests) = recording();
    opts.initial_state.system_prompt = "You are helpful.".into();
    opts.initial_state.tools = vec![tool("first")];
    let agent = Agent::new(opts).unwrap();
    agent.prompt("one").await.unwrap();
    agent.set_tools(vec![tool("second")]);
    agent.prompt("two").await.unwrap();
    agent.prompt("three").await.unwrap();
    let state = agent.state();
    let systems: Vec<_> = state
        .messages
        .iter()
        .filter(|m| m["role"] == "system")
        .collect();
    assert_eq!(systems.len(), 2);
    assert!(systems[0]["toolsAdded"][0].get("execute").is_none());
    assert_eq!(systems[0]["toolsAdded"][0]["name"], "first");
    assert!(systems[1]["timestamp"].is_number());
    assert_eq!(
        *systems[1],
        json!({
            "role": "system",
            "content": "",
            "toolsAdded": [tool("second").declaration],
            "toolsRemoved": [{ "name": "first" }],
            "timestamp": systems[1]["timestamp"]
        })
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    for (i, r) in requests.iter().enumerate() {
        let actual: Vec<_> = r
            .messages
            .iter()
            .filter(|m| m["role"] == "system")
            .collect();
        assert_eq!(actual, systems[..if i == 0 { 1 } else { 2 }]);
    }
}

#[tokio::test]
async fn agent_06_merge_tools_into_pending_system_message() {
    let (mut opts, requests) = recording();
    opts.initial_state.system_prompt = "You are helpful.".into();
    let agent = Agent::new(opts).unwrap();
    agent.set_tools(vec![tool("echo")]);
    let mut system = json!({
        "role": "system",
        "content": "",
        "sections": { "skills": "<skills>x</skills>" },
        "timestamp": 1
    });
    agent
        .prompt(vec![system.clone(), user("hi")])
        .await
        .unwrap();
    assert_eq!(
        requests.lock().unwrap()[0]
            .messages
            .iter()
            .filter(|m| m["role"] == "system")
            .count(),
        2
    );
    system["toolsAdded"] = json!([tool("echo").declaration]);
    assert_eq!(agent.state().messages[1], system);
}

#[tokio::test]
async fn agent_07_executable_tools_override_pending_declarations() {
    let mut opts = scripted(vec![assistant("done")]);
    opts.initial_state.system_prompt = "You are helpful.".into();
    opts.initial_state.tools = vec![tool("first")];
    let agent = Agent::new(opts).unwrap();
    let baseline = json!({
        "role": "system",
        "content": "",
        "sections": { "note": "<note>x</note>" },
        "timestamp": 1
    });
    let mut system = baseline.clone();
    system["toolsAdded"] = json!([tool("second").declaration]);
    system["toolsRemoved"] = json!([{ "name": "first" }]);
    agent.prompt(vec![system, user("hi")]).await.unwrap();
    let state = agent.state();
    assert_eq!(state.messages[1], baseline);
    assert_eq!(
        current_system_message(&state.messages).unwrap()["toolsAdded"],
        json!([tool("first").declaration])
    );
}

#[test]
fn agent_08_reset_retains_replayed_baseline() {
    let mut opts = unused();
    opts.initial_state.system_prompt = "You are helpful.".into();
    opts.initial_state.messages = vec![user("old")];
    opts.initial_state.tools = vec![tool("echo")];
    let agent = Agent::new(opts).unwrap();
    agent.follow_up(user("later"));
    agent.steer(user("new"));
    agent.reset().unwrap();
    let state = agent.state();
    assert_eq!(roles(&state.messages), ["system"]);
    assert_eq!(state.messages[0]["content"], "You are helpful.");
    assert_eq!(
        state.messages[0]["toolsAdded"],
        json!([tool("echo").declaration])
    );
    assert!(!agent.has_queued_messages());
}

#[tokio::test]
async fn agent_09_subscribe_and_unsubscribe() {
    let agent = Agent::new(scripted(vec![assistant("ok")])).unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    let subscription = agent.subscribe_sync(move |_, _| {
        calls.fetch_add(1, Ordering::SeqCst);
    });
    assert_eq!(count.load(Ordering::SeqCst), 0);
    agent.set_thinking_level("low");
    assert_eq!(agent.state().thinking_level, "low");
    assert_eq!(count.load(Ordering::SeqCst), 0);
    subscription.unsubscribe();
    agent.set_thinking_level("high");
    agent.prompt("input").await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn agent_10_failure_emits_full_lifecycle() {
    let agent = Agent::new(options(callback(|_| async {
        Err("provider exploded".into())
    })))
    .unwrap();
    let output = events(&agent);
    agent.prompt("hello").await.unwrap();
    let log = output.lock().unwrap();
    let kinds: Vec<_> = log.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        [
            "agent_start",
            "turn_start",
            "message_start",
            "message_end",
            "message_start",
            "message_end",
            "turn_end",
            "agent_end"
        ]
    );
    let state = agent.state();
    let last = state.messages.last().unwrap();
    assert_eq!(last["role"], "assistant");
    assert_eq!(last["stopReason"], "error");
    assert_eq!(last["errorMessage"], "provider exploded");
    assert_eq!(state.error_message.as_deref(), Some("provider exploded"));
    assert_eq!(log[7]["messages"], json!([last]));
}

async fn delayed_subscriber(event_type: &'static str, check_idle: bool) {
    let agent = Agent::new(scripted(vec![assistant("ok")])).unwrap();
    let gate = CancellationToken::new();
    let release = gate.clone();
    let finished = Arc::new(AtomicBool::new(false));
    let listener_finished = finished.clone();
    agent.subscribe(move |event, _| {
        let gate = gate.clone();
        let finished = listener_finished.clone();
        async move {
            if event["type"] == event_type
                && (event_type == "agent_end" || event["message"]["role"] == "assistant")
            {
                gate.cancelled().await;
                finished.store(true, Ordering::SeqCst);
            }
            Ok(())
        }
    });
    let mut prompt = std::pin::pin!(agent.prompt("hello"));
    assert!(futures::poll!(&mut prompt).is_pending());
    let mut idle = std::pin::pin!(agent.wait_for_idle());
    if check_idle {
        assert!(futures::poll!(&mut idle).is_pending());
    }
    assert!(!finished.load(Ordering::SeqCst));
    assert!(agent.is_streaming());
    release.cancel();
    prompt.await.unwrap();
    idle.await;
    assert!(finished.load(Ordering::SeqCst));
    assert!(!agent.is_streaming());
    assert!(agent.signal().is_none());
}

#[tokio::test]
async fn agent_11_prompt_waits_for_agent_end_listener() {
    delayed_subscriber("agent_end", false).await;
}

#[tokio::test]
async fn agent_12_idle_waits_for_message_listener() {
    delayed_subscriber("message_end", true).await;
}

// A pending provider stream, resumed deterministically by either a response or an abort.
fn paused_agent(release: CancellationToken) -> Agent {
    Agent::new(options(callback(move |req: Request| {
        let release = release.clone();
        async move {
            let start = json!({ "type": "start", "partial": assistant("") });
            let terminal = stream::once(async move {
                tokio::select! {
                    _ = release.cancelled() => json!({
                        "type": "done",
                        "reason": "stop",
                        "message": assistant("Done")
                    }),
                    _ = req.signal.cancelled() => {
                        let mut error = assistant("Aborted");
                        error["stopReason"] = json!("aborted");
                        error["errorMessage"] = json!("Aborted");
                        json!({ "type": "error", "reason": "aborted", "error": error })
                    },
                }
            });
            Ok(Response {
                events: stream::iter([start]).chain(terminal).boxed(),
                result: None,
            })
        }
    })))
    .unwrap()
}

#[tokio::test]
async fn agent_13_subscribers_receive_abort_signal() {
    let agent = paused_agent(CancellationToken::new());
    let received = Arc::new(Mutex::new(None));
    let signal = received.clone();
    agent.subscribe_sync(move |event, token| {
        if event["type"] == "agent_start" {
            *signal.lock().unwrap() = Some(token);
        }
    });
    let mut prompt = std::pin::pin!(agent.prompt("hello"));
    assert!(futures::poll!(&mut prompt).is_pending());
    let signal = received.lock().unwrap().clone().unwrap();
    assert!(!signal.is_cancelled());
    agent.abort();
    prompt.await.unwrap();
    assert!(signal.is_cancelled());
}

type Update = Arc<dyn Fn(Value) + Send + Sync>;

fn capture_tool(name: &'static str, progress: bool, slot: Arc<Mutex<Option<Update>>>) -> Tool {
    Tool::new(
        name,
        json!({ "type": "object" }),
        callback(move |inv: Invocation| {
            *slot.lock().unwrap() = Some(inv.update.clone());
            async move {
                if progress {
                    (inv.update)(outcome("running"));
                }
                let mut result = outcome("done");
                result["terminate"] = json!(true);
                Ok(result)
            }
        }),
    )
}

#[tokio::test]
async fn agent_14_no_late_updates_after_completion() {
    let slot = Arc::new(Mutex::new(None));
    let mut opts = scripted(vec![calls(&["delayed_tool"])]);
    opts.initial_state.tools = vec![capture_tool("delayed_tool", true, slot.clone())];
    let agent = Agent::new(opts).unwrap();
    let output = events(&agent);
    agent.prompt("run tool").await.unwrap();
    let count = output.lock().unwrap().len();
    let update = slot.lock().unwrap().take().unwrap();
    update(outcome("late"));
    tokio::task::yield_now().await;
    let log = output.lock().unwrap();
    assert_eq!(
        log.iter()
            .filter(|e| e["type"] == "tool_execution_update")
            .count(),
        1
    );
    assert_eq!(log.len(), count);
}

#[tokio::test]
async fn agent_15_ignore_settled_update_during_other_parallel_tool() {
    let slot = Arc::new(Mutex::new(None));
    let slow_started = CancellationToken::new();
    let release_slow = CancellationToken::new();
    let settled_ended = CancellationToken::new();
    let started = slow_started.clone();
    let release = release_slow.clone();
    let slow = Tool::new(
        "slow_tool",
        json!({ "type": "object" }),
        callback(move |_| {
            let release = release.clone();
            started.cancel();
            async move {
                release.cancelled().await;
                let mut result = outcome("done");
                result["terminate"] = json!(true);
                Ok(result)
            }
        }),
    );
    let mut opts = scripted(vec![calls(&["settled_tool", "slow_tool"])]);
    opts.initial_state.tools = vec![capture_tool("settled_tool", false, slot.clone()), slow];
    let agent = Agent::new(opts).unwrap();
    let output = events(&agent);
    let ended = settled_ended.clone();
    agent.subscribe_sync(move |event, _| {
        if event["type"] == "tool_execution_end" && event["toolCallId"] == "call-1" {
            ended.cancel();
        }
    });
    let inject = async {
        slow_started.cancelled().await;
        settled_ended.cancelled().await;
        let count = output.lock().unwrap().len();
        let update = slot.lock().unwrap().take().unwrap();
        update(outcome("late"));
        tokio::task::yield_now().await;
        assert_eq!(output.lock().unwrap().len(), count);
        release_slow.cancel();
    };
    timeout(Duration::from_secs(5), async {
        let (result, ()) = tokio::join!(agent.prompt("run tools"), inject);
        result.unwrap();
    })
    .await
    .expect("parallel tool sequencing stalled");
    assert!(
        !output
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "tool_execution_update")
    );
}

#[test]
fn agent_16_mutators_and_snapshot_ownership() {
    let agent = Agent::new(unused()).unwrap();
    let model = json!({ "provider": "google", "id": "gemini-2.5-flash" });
    agent.set_model(model.clone());
    assert_eq!(agent.state().model, model);
    agent.set_thinking_level("high");
    assert_eq!(agent.state().thinking_level, "high");
    agent.set_tools(vec![tool("test")]);
    agent.set_messages(vec![user("Hello")]);
    let mut snapshot = agent.state();
    snapshot.tools.clear();
    snapshot.messages.clear();
    assert_eq!(agent.state().tools[0].declaration, tool("test").declaration);
    assert_eq!(agent.state().messages, [user("Hello")]);
    agent.append_message(assistant("Hi"));
    assert_eq!(agent.state().messages, [user("Hello"), assistant("Hi")]);
    agent.set_messages(vec![]);
    assert!(agent.state().messages.is_empty());
}

#[test]
fn agent_17_steering_does_not_commit_immediately() {
    let agent = Agent::new(unused()).unwrap();
    agent.steer(user("Steering message"));
    assert!(agent.state().messages.is_empty());
    assert!(agent.has_queued_messages());
}

#[test]
fn agent_18_follow_up_does_not_commit_immediately() {
    let agent = Agent::new(unused()).unwrap();
    agent.follow_up(user("Follow-up message"));
    assert!(agent.state().messages.is_empty());
    assert!(agent.has_queued_messages());
}

#[test]
fn agent_19_abort_while_idle() {
    let agent = Agent::new(unused()).unwrap();
    agent.abort();
    assert!(agent.signal().is_none());
}

#[tokio::test]
async fn agent_20_reset_rejected_while_streaming() {
    let release = CancellationToken::new();
    let agent = paused_agent(release.clone());
    let mut prompt = std::pin::pin!(agent.prompt("Hello"));
    assert!(futures::poll!(&mut prompt).is_pending());
    assert!(agent.state().is_streaming);
    assert_eq!(roles(&agent.state().messages), ["user"]);
    assert_eq!(
        agent.reset().unwrap_err(),
        "Agent is already processing. Wait for completion before resetting."
    );
    assert!(agent.state().is_streaming);
    assert_eq!(roles(&agent.state().messages), ["user"]);
    release.cancel();
    prompt.await.unwrap();
    assert!(!agent.state().is_streaming);
    assert_eq!(roles(&agent.state().messages), ["user", "assistant"]);
}

#[tokio::test]
async fn agent_21_reject_concurrent_prompt() {
    let agent = paused_agent(CancellationToken::new());
    let mut first = std::pin::pin!(agent.prompt("First message"));
    assert!(futures::poll!(&mut first).is_pending());
    assert!(agent.is_streaming());
    assert_eq!(
        agent.prompt("Second message").await.unwrap_err(),
        "Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion."
    );
    agent.abort();
    first.await.unwrap();
}

#[tokio::test]
async fn agent_22_reject_concurrent_continuation() {
    let agent = paused_agent(CancellationToken::new());
    let mut first = std::pin::pin!(agent.prompt("First message"));
    assert!(futures::poll!(&mut first).is_pending());
    assert!(agent.is_streaming());
    assert_eq!(
        agent.continue_run().await.unwrap_err(),
        "Agent is already processing. Wait for completion before continuing."
    );
    agent.abort();
    first.await.unwrap();
}

#[tokio::test]
async fn agent_23_follow_up_from_assistant_tail() {
    let agent = Agent::new(scripted(vec![assistant("Processed")])).unwrap();
    agent.set_messages(vec![user("Initial"), assistant("Initial response")]);
    let queued = json!({
        "role": "user",
        "content": [{ "type": "text", "text": "Queued follow-up" }],
        "timestamp": 1
    });
    agent.follow_up(queued.clone());
    agent.continue_run().await.unwrap();
    let state = agent.state();
    assert_eq!(state.messages[2], queued);
    assert_eq!(state.messages.last().unwrap()["role"], "assistant");
    assert!(!agent.has_queued_messages());
}

fn user_inputs(requests: &Requests) -> Vec<Vec<String>> {
    requests
        .lock()
        .unwrap()
        .iter()
        .map(|request| {
            request
                .messages
                .iter()
                .filter(|m| m["role"] == "user")
                .map(|m| m["content"].as_str().unwrap().to_owned())
                .collect()
        })
        .collect()
}

async fn steering_from_tail(mode: QueueMode, assistant_tail: bool) {
    let (mut opts, requests) = recording();
    opts.steering_mode = mode;
    opts.initial_state.messages = vec![user("existing")];
    if assistant_tail {
        opts.initial_state
            .messages
            .push(assistant("Initial response"));
    }
    let agent = Agent::new(opts).unwrap();
    agent.steer(user("first"));
    agent.steer(user("second"));
    agent.continue_run().await.unwrap();
    let inputs = user_inputs(&requests);
    match mode {
        QueueMode::OneAtATime => assert_eq!(
            inputs,
            vec![
                vec!["existing", "first"],
                vec!["existing", "first", "second"]
            ]
        ),
        QueueMode::All => assert_eq!(inputs, vec![vec!["existing", "first", "second"]]),
    }
}

#[tokio::test]
async fn agent_24_assistant_tail_steering_one_at_a_time() {
    steering_from_tail(QueueMode::OneAtATime, true).await;
}

#[tokio::test]
async fn agent_25_assistant_tail_steering_all() {
    steering_from_tail(QueueMode::All, true).await;
}

#[tokio::test]
async fn agent_26_legacy_prepare_next_turn_receives_signal() {
    let mut opts = scripted(vec![calls(&["noop"]), assistant("done")]);
    opts.initial_state.tools = vec![tool("noop")];
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    opts.prepare_next_turn = Some(callback(move |signal: CancellationToken| {
        assert!(!signal.is_cancelled());
        observed.fetch_add(1, Ordering::SeqCst);
        async { Ok(TurnUpdate::default()) }
    }));
    let agent = Agent::new(opts).unwrap();
    agent.prompt("start").await.unwrap();
    assert_eq!(
        roles(&agent.state().messages),
        ["system", "user", "assistant", "toolResult", "assistant"]
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn agent_27_finish_turn_receives_context_and_signal() {
    let mut opts = scripted(vec![calls(&["noop"])]);
    opts.initial_state.tools = vec![tool("noop")];
    let invoked = Arc::new(AtomicBool::new(false));
    let observed = invoked.clone();
    opts.config.finish_turn = Some(callback(move |turn: Turn| {
        assert!(!turn.signal.is_cancelled());
        assert_eq!(
            roles(&turn.context.messages),
            ["system", "user", "assistant", "toolResult"]
        );
        observed.store(true, Ordering::SeqCst);
        async { Ok(Decision::End) }
    }));
    let agent = Agent::new(opts).unwrap();
    agent.prompt("start").await.unwrap();
    assert!(invoked.load(Ordering::SeqCst));
    assert_eq!(
        roles(&agent.state().messages),
        ["system", "user", "assistant", "toolResult"]
    );
}

fn assert_queues_unchanged(agent: &Agent) {
    assert_eq!(agent.peek_queued_messages(), [user("steering")]);
    agent.clear_steering_queue();
    assert_eq!(agent.peek_queued_messages(), [user("follow-up")]);
}

async fn reject_without_draining(messages: Messages) {
    let mut opts = unused();
    opts.initial_state.messages = messages;
    let agent = Agent::new(opts).unwrap();
    agent.steer(user("steering"));
    agent.follow_up(user("follow-up"));
    assert_eq!(
        agent.continue_run().await.unwrap_err(),
        "No messages to continue from"
    );
    assert_queues_unchanged(&agent);
}

#[tokio::test]
async fn agent_28_empty_continuation_preserves_queues() {
    reject_without_draining(vec![]).await;
}

#[tokio::test]
async fn agent_29_system_only_continuation_preserves_queues() {
    reject_without_draining(vec![
        json!({ "role": "system", "content": "system only", "timestamp": 1 }),
    ])
    .await;
}

async fn deferred_follow_up(messages: Messages) {
    let (mut opts, requests) = recording();
    opts.initial_state.messages = messages;
    let agent = Agent::new(opts).unwrap();
    agent.follow_up(user("follow-up"));
    agent.continue_run().await.unwrap();
    assert_eq!(
        user_inputs(&requests),
        vec![vec!["existing user"], vec!["existing user", "follow-up"]]
    );
}

#[tokio::test]
async fn agent_30_defer_follow_up_from_user_tail() {
    deferred_follow_up(vec![user("existing user")]).await;
}

#[tokio::test]
async fn agent_31_defer_follow_up_from_tool_tail() {
    deferred_follow_up(vec![
        user("existing user"),
        calls(&["noop"]),
        json!({
            "role": "toolResult",
            "toolCallId": "call-1",
            "toolName": "noop",
            "content": [{ "type": "text", "text": "done" }],
            "isError": false,
            "timestamp": 1
        }),
    ])
    .await;
}

#[tokio::test]
async fn agent_32_poll_steering_at_start_one_at_a_time() {
    steering_from_tail(QueueMode::OneAtATime, false).await;
}

#[tokio::test]
async fn agent_33_poll_steering_at_start_all() {
    steering_from_tail(QueueMode::All, false).await;
}

#[tokio::test]
async fn agent_34_steering_precedes_follow_up_from_user_tail() {
    let (mut opts, requests) = recording();
    opts.initial_state.messages = vec![user("existing")];
    let agent = Agent::new(opts).unwrap();
    agent.steer(user("steering"));
    agent.follow_up(user("follow-up"));
    agent.continue_run().await.unwrap();
    assert_eq!(
        user_inputs(&requests),
        vec![
            vec!["existing", "steering"],
            vec!["existing", "steering", "follow-up"]
        ]
    );
}

async fn check_stop_queues(reason: &str, decision: Decision) {
    let mut response = assistant(reason);
    if reason != "stop" {
        response["stopReason"] = json!(reason);
        response["errorMessage"] = json!(reason);
    }
    let mut opts = scripted(vec![response]);
    opts.config.finish_turn = Some(callback(move |_| async move { Ok(decision) }));
    let agent = Agent::new(opts).unwrap();
    agent.follow_up(user("follow-up"));
    let weak = agent.downgrade();
    agent.subscribe_sync(move |event, _| {
        if event["type"] == "message_end" && event["message"]["role"] == "assistant" {
            weak.upgrade().unwrap().steer(user("steering"));
        }
    });
    agent.prompt("start").await.unwrap();
    assert_queues_unchanged(&agent);
}

#[tokio::test]
async fn agent_35_error_preserves_queues_despite_continue() {
    check_stop_queues("error", Decision::Continue).await;
}

#[tokio::test]
async fn agent_36_abort_preserves_queues_despite_continue() {
    check_stop_queues("aborted", Decision::Continue).await;
}

#[tokio::test]
async fn agent_37_end_decision_preserves_queues() {
    check_stop_queues("stop", Decision::End).await;
}

#[test]
fn agent_38_preview_does_not_consume_messages() {
    let mut opts = unused();
    opts.follow_up_mode = QueueMode::All;
    let agent = Agent::new(opts).unwrap();
    agent.steer(user("first steering"));
    agent.steer(user("second steering"));
    agent.follow_up(user("follow-up"));
    assert_eq!(agent.peek_queued_messages(), [user("first steering")]);
    assert_eq!(agent.peek_queued_messages(), [user("first steering")]);
    agent.clear_steering_queue();
    assert_eq!(agent.peek_queued_messages(), [user("follow-up")]);
    agent.follow_up(user("more"));
    assert_eq!(
        agent.peek_queued_messages(),
        [user("follow-up"), user("more")]
    );
    agent.set_follow_up_mode(QueueMode::OneAtATime);
    assert_eq!(agent.peek_queued_messages(), [user("follow-up")]);
}

#[tokio::test]
async fn agent_39_forward_provider_stream_event_observer() {
    let mut opts = options(callback(|req: Request| async move {
        let observe = req.on_provider_stream_event.unwrap();
        observe((json!({ "request_cost": 0.01 }), req.model)).await?;
        Ok(Response::complete(assistant("ok")))
    }));
    let seen = Arc::new(Mutex::new(Messages::new()));
    let events = seen.clone();
    opts.config.on_provider_stream_event = Some(callback(move |(data, _)| {
        events.lock().unwrap().push(data);
        async { Ok(()) }
    }));
    let agent = Agent::new(opts).unwrap();
    agent.prompt("hello").await.unwrap();
    assert_eq!(*seen.lock().unwrap(), [json!({ "request_cost": 0.01 })]);
}

#[tokio::test]
async fn agent_40_forward_and_update_session_id() {
    let (mut opts, requests) = recording();
    opts.config.options = json!({ "sessionId": "session-abc" });
    let agent = Agent::new(opts).unwrap();
    agent.prompt("hello").await.unwrap();
    assert_eq!(
        requests.lock().unwrap()[0].options["sessionId"],
        "session-abc"
    );
    agent.set_session_id(Some("session-def".into()));
    assert_eq!(agent.session_id().as_deref(), Some("session-def"));
    agent.prompt("hello again").await.unwrap();
    assert_eq!(
        requests.lock().unwrap()[1].options["sessionId"],
        "session-def"
    );
}

#[tokio::test]
async fn agent_41_default_and_custom_identity() {
    let (opts, requests) = recording();
    let agent = Agent::new(opts).unwrap();
    agent.prompt("hello").await.unwrap();
    let acme = json!({ "name": "acme", "url": "https://acme.example" });
    agent.set_identity(json!({ "userAgent": "short", "attribution": acme }));
    agent.prompt("hello again").await.unwrap();
    agent.set_identity(json!({ "userAgent": "short" }));
    agent.prompt("and again").await.unwrap();
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].options["identity"],
        json!({ "attribution": pi_attribution() })
    );
    assert_eq!(
        requests[1].options["identity"],
        json!({ "attribution": acme, "userAgent": "short" })
    );
    assert_eq!(
        requests[2].options["identity"],
        json!({ "attribution": pi_attribution(), "userAgent": "short" })
    );
}
