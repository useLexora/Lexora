//! Behavioral ports of packages/agent/test/agent-loop.test.ts, pi v1.10.0.
//! Numbers follow the source order, with each parameterized case expanded.

#[path = "common/loop_fixtures.rs"]
mod fixtures;

use fixtures::*;
use lexora_agent_core::*;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{sync::Notify, time::sleep};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn loop_01_default_stream_for_legacy_caller() {
    let (mut config, requests) = scripted(vec![reply("fallback")]);
    set_default_stream_fn(config.stream.take());
    let stream = agent_loop(
        vec![user("Hello")],
        Context::default(),
        config,
        CancellationToken::new(),
    );
    let output = stream.result().await;
    set_default_stream_fn(None);
    assert_eq!(output.unwrap()[1]["content"][0]["text"], "fallback");
    assert_eq!(requests.len(), 1);
}

#[tokio::test]
async fn loop_02_emits_prompt_and_assistant_lifecycle() {
    let (config, _) = scripted(vec![reply("Hi there!")]);
    let turn = run(config, vec![]).await;
    assert_eq!(roles(&turn.messages), ["user", "assistant"]);
    assert_eq!(
        fields(&turn.events, "type"),
        [
            "agent_start",
            "turn_start",
            "message_start",
            "message_end",
            "message_start",
            "message_end",
            "turn_end",
            "agent_end",
        ]
    );
    assert_eq!(
        turn.events.last().unwrap()["messages"],
        json!(turn.messages)
    );
}

#[tokio::test]
async fn loop_03_provider_receives_only_the_transcript_as_context() {
    let system = json!({
        "role": "system",
        "content": "Transcript prompt",
        "toolsAdded": [],
        "timestamp": 1
    });
    let prompts = vec![system, user("Hello")];
    let (config, requests) = scripted(vec![reply("done")]);
    run_with(
        prompts.clone(),
        Context::default(),
        config,
        CancellationToken::new(),
    )
    .await;
    let request = &requests.entries()[0];
    assert_eq!(*request.messages, prompts);
    assert!(request.options.get("systemPrompt").is_none());
    assert!(request.options.get("tools").is_none());
}

#[tokio::test]
async fn loop_04_converter_filters_custom_messages() {
    let context = Context {
        messages: vec![
            json!({ "role": "notification", "text": "This is a notification", "timestamp": 1 }),
        ],
        ..Context::default()
    };
    let (mut config, requests) = scripted(vec![reply("Response")]);
    config.convert_to_llm = Some(immediate(|messages: Messages| {
        assert_eq!(roles(&messages), ["notification", "user"]);
        messages
            .into_iter()
            .filter(|m| m["role"] != "notification")
            .collect()
    }));
    run_with(
        vec![user("Hello")],
        context,
        config,
        CancellationToken::new(),
    )
    .await;
    assert_eq!(*requests.entries()[0].messages, [user("Hello")]);
}

#[tokio::test]
async fn loop_05_transforms_context_before_conversion() {
    let context = Context {
        messages: vec![
            user("old message 1"),
            reply("old response 1"),
            user("old message 2"),
            reply("old response 2"),
        ],
        ..Context::default()
    };
    let (mut config, requests) = scripted(vec![reply("Response")]);
    let converted = Log::new();
    let captured = converted.clone();
    config.transform_context = Some(immediate(
        |(mut messages, _): (Messages, CancellationToken)| {
            assert_eq!(messages.len(), 5);
            messages.split_off(messages.len() - 2)
        },
    ));
    config.convert_to_llm = Some(immediate(move |messages: Messages| {
        captured.push(messages.clone());
        messages
    }));
    run_with(
        vec![user("new message")],
        context,
        config,
        CancellationToken::new(),
    )
    .await;
    let expected = vec![reply("old response 2"), user("new message")];
    assert_eq!(
        converted.entries().as_slice(),
        std::slice::from_ref(&expected)
    );
    assert_eq!(*requests.entries()[0].messages, expected);
}

#[tokio::test]
async fn loop_06_tool_executes_and_hook_patches_usage() {
    let usage = json!({
        "input": 1,
        "output": 2,
        "cacheRead": 3,
        "cacheWrite": 4,
        "totalTokens": 10,
        "cost": { "input": 0.1, "output": 0.2, "cacheRead": 0.3, "cacheWrite": 0.4, "total": 1 }
    });
    let patched = json!({
        "input": 5,
        "output": 6,
        "cacheRead": 7,
        "cacheWrite": 8,
        "totalTokens": 26,
        "cost": { "input": 0.5, "output": 0.6, "cacheRead": 0.7, "cacheWrite": 0.8, "total": 2.6 }
    });
    let executed = Log::new();
    let args = executed.clone();
    let original = usage.clone();
    let tool = Tool::new(
        "echo",
        value_schema(),
        immediate(move |inv: Invocation| {
            args.push(inv.args["value"].clone());
            json!({
                "content": [text_block("echoed: hello")],
                "details": inv.args,
                "usage": original
            })
        }),
    );
    let (mut config, _) = scripted(vec![echo_call(), reply("done")]);
    let replacement = patched.clone();
    config.after_tool_call = Some(immediate(move |hook: Hook| {
        assert_eq!(hook.result["usage"], usage);
        json!({ "usage": replacement })
    }));
    let turn = run(config, vec![tool]).await;
    assert_eq!(executed.entries(), ["hello"]);
    assert_eq!(tool_ids(&turn.events, "tool_execution_start"), ["tool-1"]);
    assert_eq!(turn.matching("tool_execution_end")[0]["isError"], false);
    assert_eq!(results(&turn.messages)[0]["usage"], patched);
}

#[tokio::test]
async fn loop_07_duration_excludes_hooks_and_omits_blocked_calls() {
    let tool = Tool::new(
        "echo",
        value_schema(),
        callback(|inv: Invocation| async move {
            sleep(Duration::from_millis(30)).await;
            Ok(tool_output(inv.args["value"].as_str().unwrap()))
        }),
    );
    let (mut config, _) = scripted(vec![
        response(
            "toolUse",
            vec![
                call("ran", "echo", json!({ "value": "a" })),
                call("blocked", "echo", json!({ "value": "b" })),
            ],
        ),
        reply("done"),
    ]);
    config.before_tool_call = Some(callback(|hook: Hook| async move {
        sleep(Duration::from_millis(100)).await;
        Ok(if hook.tool_call["id"] == "blocked" {
            json!({ "block": true, "reason": "no" })
        } else {
            Value::Null
        })
    }));
    let turn = run(config, vec![tool]).await;
    let outcomes = results(&turn.messages);
    let duration_ms = outcomes[0]["durationMs"].as_u64().unwrap();
    assert!(
        (25..100).contains(&duration_ms),
        "execute duration was {duration_ms} ms"
    );
    assert_eq!(outcomes[1]["isError"], true);
    assert!(outcomes[1].get("durationMs").is_none());
}

#[tokio::test]
async fn loop_08_truncated_tool_calls_fail_without_execution_and_can_be_retried() {
    // The partially recovered arguments would pass schema validation.
    let truncated = response(
        "length",
        vec![call("tool-1", "echo", json!({ "value": "hel" }))],
    );
    let (config, requests) = scripted(vec![truncated, reply("done")]);
    let executed = Log::new();
    let turn = run(config, vec![echo(&executed)]).await;
    assert!(executed.is_empty());
    let event = turn.matching("tool_execution_end")[0];
    assert_eq!(event["isError"], true);
    assert!(
        event["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("output token limit")
    );
    assert_eq!(requests.len(), 2);
    assert_eq!(turn.messages.last().unwrap()["role"], "assistant");
}

#[tokio::test]
async fn loop_09_before_hook_can_override_validated_arguments() {
    let (mut config, _) = scripted(vec![echo_call(), reply("done")]);
    config.before_tool_call = Some(immediate(|hook: Hook| {
        assert_eq!(hook.args["value"], "hello");
        // The Rust hook returns the replacement instead of mutating the caller's object.
        json!({ "args": { "value": 123 } })
    }));
    let executed = Log::new();
    run(config, vec![echo(&executed)]).await;
    assert_eq!(executed.entries(), [json!(123)]);
}

#[tokio::test]
async fn loop_10_prepare_arguments_runs_before_validation() {
    let schema = json!({
        "type": "object",
        "required": ["edits"],
        "properties": {
            "edits": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["oldText", "newText"],
                    "properties": {
                        "oldText": { "type": "string" },
                        "newText": { "type": "string" }
                    }
                }
            }
        }
    });
    let executed = Log::new();
    let captured = executed.clone();
    let mut edit = Tool::new(
        "edit",
        schema,
        immediate(move |inv: Invocation| {
            captured.push(inv.args["edits"].clone());
            tool_output("edited")
        }),
    );
    edit.prepare = Some(Arc::new(|args| {
        if args["oldText"].is_string() && args["newText"].is_string() {
            let mut edits = args["edits"].as_array().cloned().unwrap_or_default();
            edits.push(json!({ "oldText": args["oldText"], "newText": args["newText"] }));
            Ok(json!({ "edits": edits }))
        } else {
            Ok(args)
        }
    }));
    let change = json!({ "oldText": "before", "newText": "after" });
    let (config, _) = scripted(vec![
        response("toolUse", vec![call("tool-1", "edit", change.clone())]),
        reply("done"),
    ]);
    run(config, vec![edit]).await;
    assert_eq!(executed.entries(), [json!([change])]);
}

// Hold the first invocation until the second runs. The timeout in run_with catches
// a scheduler that unexpectedly serializes these calls, without racing a timer.
fn gated_echo() -> Tool {
    let release_first = Arc::new(Notify::new());
    Tool::new(
        "echo",
        value_schema(),
        callback(move |inv: Invocation| {
            let gate = release_first.clone();
            async move {
                match inv.args["value"].as_str().unwrap() {
                    "first" => gate.notified().await,
                    "second" => gate.notify_one(),
                    unexpected => panic!("unexpected argument {unexpected}"),
                }
                Ok(tool_output(inv.args["value"].as_str().unwrap()))
            }
        }),
    )
}

#[tokio::test]
async fn loop_11_parallel_completion_order_differs_from_persisted_order() {
    let (config, _) = scripted(vec![pair(), reply("done")]);
    let turn = run(config, vec![gated_echo()]).await;
    assert_eq!(
        tool_ids(&turn.events, "tool_execution_end"),
        ["tool-2", "tool-1"]
    );
    assert_eq!(recorded_ids(&turn.events), ["tool-1", "tool-2"]);
    let turn_ids = turn
        .matching("turn_end")
        .into_iter()
        .flat_map(|event| fields(event["toolResults"].as_array().unwrap(), "toolCallId"))
        .collect::<Vec<_>>();
    assert_eq!(turn_ids, ["tool-1", "tool-2"]);
}

#[tokio::test]
async fn loop_12_steering_is_injected_after_the_entire_tool_batch() {
    let executed = Log::new();
    let calls = executed.clone();
    let queued = Log::new();
    queued.push(user("interrupt"));
    let (mut config, requests) = scripted(vec![pair(), reply("done")]);
    config.sequential = true;
    config.get_steering_messages = Some(immediate(move |_| {
        if !calls.is_empty() {
            queued.take()
        } else {
            vec![]
        }
    }));
    let turn = run_with(
        vec![user("start")],
        with_tools(vec![echo(&executed)]),
        config,
        CancellationToken::new(),
    )
    .await;
    assert_eq!(executed.entries(), ["first", "second"]);
    let ends = turn.matching("tool_execution_end");
    assert_eq!(ends.len(), 2);
    assert!(ends.iter().all(|event| event["isError"] == false));
    let sequence: Vec<_> = turn
        .matching("message_start")
        .into_iter()
        .filter_map(|event| {
            let message = &event["message"];
            match message["role"].as_str()? {
                "toolResult" => message["toolCallId"].as_str(),
                "user" => message["content"].as_str(),
                _ => None,
            }
        })
        .collect();
    assert_eq!(sequence, ["start", "tool-1", "tool-2", "interrupt"]);
    assert!(requests.entries()[1].messages.contains(&user("interrupt")));
}

// Give a parallel scheduler a chance to start the second invocation while the
// first is pending. A sequential scheduler must log both phases of the first.
fn traced_tool(name: &'static str, sequential: bool, trace: &Log<String>) -> Tool {
    let started = trace.clone();
    let mut tool = Tool::new(
        name,
        value_schema(),
        callback(move |inv: Invocation| {
            let trace = started.clone();
            async move {
                let value = inv.args["value"].as_str().unwrap();
                trace.push(format!("{name}:{value}"));
                if inv.id == "tool-1" {
                    sleep(Duration::from_millis(10)).await;
                }
                trace.push(format!("finished:{value}"));
                Ok(tool_output(value))
            }
        }),
    );
    tool.sequential = sequential;
    tool
}

#[tokio::test]
async fn loop_13_sequential_tool_overrides_default_parallel_mode() {
    let trace = Log::new();
    let (config, _) = scripted(vec![batch("slow", &["first", "second"]), reply("done")]);
    let turn = run(config, vec![traced_tool("slow", true, &trace)]).await;
    assert_eq!(
        trace.entries(),
        [
            "slow:first",
            "finished:first",
            "slow:second",
            "finished:second"
        ]
    );
    assert_eq!(recorded_ids(&turn.events), ["tool-1", "tool-2"]);
}

fn cancelled_batch() -> Config {
    scripted(vec![
        batch("slow", &["first", "second", "third"]),
        response("aborted", vec![]),
    ])
    .0
}

fn assert_cancelled_results(turn: &Transcript, first_text: &str) {
    let ids = ["tool-1", "tool-2", "tool-3"];
    let outcomes = results(&turn.messages);
    assert_eq!(outcomes.len(), 3);
    for (index, outcome) in outcomes.iter().enumerate() {
        assert_eq!(outcome["toolCallId"], ids[index]);
        assert_eq!(outcome["isError"], true);
        let text = if index == 0 {
            first_text
        } else {
            "Operation aborted"
        };
        assert_eq!(outcome["content"], json!([text_block(text)]));
    }
    assert_eq!(tool_ids(&turn.events, "tool_execution_start"), ids);
    let mut ends = tool_ids(&turn.events, "tool_execution_end");
    ends.sort_unstable();
    assert_eq!(ends, ids);
}

#[tokio::test]
async fn loop_14_sequential_abort_mid_batch_still_answers_every_call() {
    let executed = Log::new();
    let captured = executed.clone();
    let mut slow = Tool::new(
        "slow",
        value_schema(),
        callback(move |inv: Invocation| {
            captured.push(inv.args["value"].clone());
            inv.signal.cancel();
            async { Err("interrupted".to_owned()) }
        }),
    );
    slow.sequential = true;
    let turn = run(cancelled_batch(), vec![slow]).await;
    assert_eq!(executed.entries(), ["first"]);
    assert_cancelled_results(&turn, "interrupted");
    assert_eq!(
        tool_ids(&turn.events, "tool_execution_end"),
        ["tool-1", "tool-2", "tool-3"]
    );
}

#[tokio::test]
async fn loop_15_parallel_abort_during_preflight_cancels_all_prepared_calls() {
    let executed = Log::new();
    let captured = executed.clone();
    let slow = Tool::new(
        "slow",
        value_schema(),
        immediate(move |inv: Invocation| {
            captured.push(inv.id);
            tool_output("unexpected")
        }),
    );
    let mut config = cancelled_batch();
    let hooks = Log::new();
    let observed = hooks.clone();
    config.before_tool_call = Some(immediate(move |hook: Hook| {
        observed.push(hook.tool_call["id"].clone());
        if hook.tool_call["id"] == "tool-2" {
            hook.signal.cancel();
        }
        Value::Null
    }));
    let turn = run(config, vec![slow]).await;
    assert!(executed.is_empty());
    assert_eq!(hooks.entries(), ["tool-1", "tool-2"]);
    assert_cancelled_results(&turn, "Operation aborted");
}

#[tokio::test]
async fn loop_16_one_sequential_tool_serializes_the_entire_batch() {
    let trace = Log::new();
    let tools = vec![
        traced_tool("slow", true, &trace),
        traced_tool("fast", false, &trace),
    ];
    let (config, _) = scripted(vec![
        response(
            "toolUse",
            vec![
                call("tool-1", "slow", json!({ "value": "a" })),
                call("tool-2", "fast", json!({ "value": "b" })),
            ],
        ),
        reply("done"),
    ]);
    run(config, tools).await;
    assert_eq!(
        trace.entries(),
        ["slow:a", "finished:a", "fast:b", "finished:b"]
    );
}

#[tokio::test]
async fn loop_17_parallel_tools_can_overlap() {
    let mut tool = gated_echo();
    tool.sequential = false;
    let (config, _) = scripted(vec![pair(), reply("done")]);
    let turn = run(config, vec![tool]).await;
    assert_eq!(
        tool_ids(&turn.events, "tool_execution_end"),
        ["tool-2", "tool-1"]
    );
}

fn terminating_echo() -> Tool {
    Tool::new(
        "echo",
        value_schema(),
        immediate(|inv: Invocation| {
            let mut output = tool_output(inv.args["value"].as_str().unwrap());
            output["terminate"] = json!(true);
            output
        }),
    )
}

#[tokio::test]
async fn loop_18_finish_turn_runs_after_tool_record_and_before_turn_end() {
    let (mut config, _) = scripted(vec![echo_call()]);
    let order = Log::new();
    let recorded = order.clone();
    config.finish_turn = Some(immediate(move |turn: Turn| {
        assert_eq!(turn.tool_results.len(), 1);
        assert_eq!(turn.context.messages.last().unwrap()["role"], "toolResult");
        recorded.push("finish_turn");
        Decision::Default
    }));
    run_agent_loop(
        vec![user("echo")],
        with_tools(vec![terminating_echo()]),
        config,
        ordered_events(&order),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        order.entries(),
        ["message_end:toolResult", "finish_turn", "turn_end"]
    );
}

// A pending follow-up makes an accidental poll after an explicit stop visible.
fn log_polls(config: &mut Config) -> Log<&'static str> {
    let polls = Log::new();
    let steering = polls.clone();
    let follow_up = polls.clone();
    config.get_steering_messages = Some(immediate(move |_| {
        steering.push("steering");
        vec![]
    }));
    config.get_follow_up_messages = Some(immediate(move |_| {
        follow_up.push("follow-up");
        vec![user("queued")]
    }));
    polls
}

async fn assert_hard_exit(reason: &'static str) {
    let mut message = response(reason, vec![]);
    message["errorMessage"] = json!(reason);
    let (mut config, requests) = scripted(vec![message]);
    let polls = log_polls(&mut config);
    let order = Log::new();
    let finished = order.clone();
    config.finish_turn = Some(immediate(move |turn: Turn| {
        assert_eq!(turn.message["stopReason"], reason);
        finished.push("finish_turn");
        Decision::Continue
    }));
    run_agent_loop(
        vec![user("run")],
        Context::default(),
        config,
        ordered_events(&order),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(order.entries(), ["finish_turn", "turn_end"]);
    assert_eq!(requests.len(), 1);
    assert_eq!(polls.entries(), ["steering"]);
}

#[tokio::test]
async fn loop_19_error_finishes_turn_and_overrides_continuation() {
    assert_hard_exit("error").await;
}

#[tokio::test]
async fn loop_20_abort_finishes_turn_and_overrides_continuation() {
    assert_hard_exit("aborted").await;
}

#[tokio::test]
async fn loop_21_end_skips_queues_and_next_turn_preparation() {
    let (mut config, requests) = scripted(vec![noop_call()]);
    let polls = log_polls(&mut config);
    config.finish_turn = Some(immediate(|_| Decision::End));
    config.prepare_next_turn = Some(immediate(|_| panic!("unexpected next turn preparation")));
    run(config, vec![noop()]).await;
    assert_eq!(requests.len(), 1);
    assert_eq!(polls.entries(), ["steering"]);
}

fn continue_once(config: &mut Config) -> Log<Value> {
    let finished = Log::new();
    let calls = finished.clone();
    config.finish_turn = Some(immediate(move |turn: Turn| {
        calls.push(turn.message);
        if calls.len() == 1 {
            Decision::Continue
        } else {
            Decision::Default
        }
    }));
    finished
}

#[tokio::test]
async fn loop_22_continue_requests_exactly_one_context_only_turn() {
    let (mut config, requests) = scripted(vec![reply("response 1"), reply("response 2")]);
    let finished = continue_once(&mut config);
    run(config, vec![]).await;
    assert_eq!(requests.len(), 2);
    assert_eq!(finished.len(), 2);
    assert_eq!(
        roles(&requests.entries()[1].messages),
        ["user", "assistant"]
    );
}

#[tokio::test]
async fn loop_23_tool_result_satisfies_explicit_continuation() {
    let (mut config, requests) = scripted(vec![noop_call(), reply("done")]);
    let finished = continue_once(&mut config);
    run(config, vec![noop()]).await;
    assert_eq!(requests.len(), 2);
    assert_eq!(finished.len(), 2);
    assert_eq!(
        requests.entries()[1].messages.last().unwrap()["role"],
        "toolResult"
    );
}

async fn assert_queued_continuation(kind: &'static str) {
    let (mut config, requests) = scripted(vec![reply("first"), reply("done")]);
    let finished = continue_once(&mut config);
    let steering_polls = Log::new();
    let follow_ups = Log::new();
    if kind == "follow-up" {
        follow_ups.push(user(kind));
    }
    config.get_steering_messages = Some(immediate(move |_| {
        steering_polls.push(());
        if kind == "steering" && steering_polls.len() == 2 {
            vec![user(kind)]
        } else {
            vec![]
        }
    }));
    config.get_follow_up_messages = Some(immediate(move |_| follow_ups.take()));
    run(config, vec![]).await;
    assert_eq!(requests.len(), 2);
    assert_eq!(finished.len(), 2);
    assert!(requests.entries()[1].messages.contains(&user(kind)));
}

#[tokio::test]
async fn loop_24_steering_satisfies_explicit_continuation() {
    assert_queued_continuation("steering").await;
}

#[tokio::test]
async fn loop_25_follow_up_satisfies_explicit_continuation() {
    assert_queued_continuation("follow-up").await;
}

#[tokio::test]
async fn loop_26_prepare_request_sees_pending_messages_and_can_replace_state() {
    let (mut config, requests) = scripted(vec![reply("done")]);
    let queued = Log::new();
    queued.push(user("steering"));
    config.get_steering_messages = Some(immediate(move |_| queued.take()));
    let completed = Log::new();
    let observed = completed.clone();
    let prepared = Log::new();
    let preparations = prepared.clone();
    let mut replacement = config.model.clone();
    replacement["name"] = json!("replacement");
    replacement["id"] = json!("replacement");
    let replacement_model = replacement.clone();
    config.prepare_request = Some(immediate(move |mut input: Prepare| {
        preparations.push(());
        assert!(completed.entries().contains(&user("steering")));
        assert!(input.context.messages.contains(&user("steering")));
        input.context.messages = vec![user("canonical projection")];
        TurnUpdate {
            context: Some(input.context),
            model: Some(replacement_model.clone()),
            thinking_level: Some("high".into()),
            ..TurnUpdate::default()
        }
    }));
    let emit = immediate(move |event: Value| {
        if event["type"] == "message_end" {
            observed.push(event["message"].clone());
        }
    });
    run_agent_loop(
        vec![user("prompt")],
        Context::default(),
        config,
        emit,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(prepared.len(), 1);
    assert_eq!(requests.len(), 1);
    let request = &requests.entries()[0];
    assert_eq!(request.model, replacement);
    assert_eq!(*request.messages, [user("canonical projection")]);
    assert_eq!(request.options["reasoning"], "high");
}

#[tokio::test]
async fn loop_27_steering_added_in_prepare_request_waits_for_the_next_turn() {
    let (mut config, requests) = scripted(vec![reply("first"), reply("done")]);
    let queued = Log::new();
    let pending = queued.clone();
    let steering_polls = Log::new();
    let polls = steering_polls.clone();
    config.get_steering_messages = Some(immediate(move |_| {
        polls.push(());
        pending.take()
    }));
    let prepared = Log::new();
    let preparations = prepared.clone();
    config.prepare_request = Some(immediate(move |_| {
        preparations.push(());
        if preparations.len() == 1 {
            queued.push(user("late steering"));
        }
        TurnUpdate::default()
    }));
    run(config, vec![]).await;
    let seen: Vec<bool> = requests
        .entries()
        .iter()
        .map(|request| request.messages.contains(&user("late steering")))
        .collect();
    assert_eq!(seen, [false, true]);
    assert_eq!(prepared.len(), 2);
    assert_eq!(steering_polls.len(), 3);
}

#[tokio::test]
async fn loop_28_prepare_next_turn_snapshot_applies_before_continuation() {
    let (mut config, requests) = scripted(vec![echo_call(), reply("done")]);
    let prepared = Log::new();
    let preparations = prepared.clone();
    let guidance = json!({ "role": "system", "content": "updated guidance", "timestamp": 1 });
    let pending = guidance.clone();
    config.prepare_next_turn = Some(immediate(move |turn: Turn| {
        preparations.push(());
        TurnUpdate {
            context: Some(turn.context),
            messages: vec![pending.clone()],
            ..TurnUpdate::default()
        }
    }));
    run(config, vec![echo(&Log::new())]).await;
    assert_eq!(requests.len(), 2);
    assert_eq!(prepared.len(), 1);
    assert!(requests.entries()[1].messages.contains(&guidance));
}

#[tokio::test]
async fn loop_29_steering_added_in_prepare_next_turn_reaches_next_request() {
    let (mut config, requests) = scripted(vec![noop_call(), reply("done")]);
    let queued = Log::new();
    let incoming = queued.clone();
    config.prepare_next_turn = Some(immediate(move |_| {
        incoming.push(user("late steering"));
        TurnUpdate::default()
    }));
    config.get_steering_messages = Some(immediate(move |_| queued.take()));
    run(config, vec![noop()]).await;
    assert_eq!(requests.len(), 2);
    assert!(
        requests.entries()[1]
            .messages
            .contains(&user("late steering"))
    );
}

#[tokio::test]
async fn loop_30_end_receives_finalized_context_then_skips_queue_polling() {
    let (mut config, requests) = scripted(vec![echo_call()]);
    let polls = log_polls(&mut config);
    let executed = Log::new();
    let completed = Log::new();
    let observed = completed.clone();
    config.finish_turn = Some(immediate(move |turn: Turn| {
        observed.push(turn);
        Decision::End
    }));
    let transcript = run(config, vec![echo(&executed)]).await;
    assert_eq!(requests.len(), 1);
    assert_eq!(executed.entries(), ["hello"]);
    assert_eq!(polls.entries(), ["steering"]);
    assert_eq!(completed.len(), 1);
    let turn = &completed.entries()[0];
    assert_eq!(turn.message["role"], "assistant");
    assert_eq!(fields(&turn.tool_results, "toolCallId"), ["tool-1"]);
    let expected = ["system", "user", "assistant", "toolResult"];
    assert_eq!(roles(&turn.context.messages), expected);
    assert_eq!(roles(&transcript.messages), expected);
    assert_eq!(
        fields(&transcript.events, "type"),
        [
            "agent_start",
            "turn_start",
            "message_start",
            "message_end",
            "message_start",
            "message_end",
            "message_start",
            "message_end",
            "tool_execution_start",
            "tool_execution_end",
            "message_start",
            "message_end",
            "turn_end",
            "agent_end",
        ]
    );
}

#[tokio::test]
async fn loop_31_all_terminating_results_end_the_batch() {
    let (config, requests) = scripted(vec![echo_call()]);
    let turn = run(config, vec![terminating_echo()]).await;
    assert_eq!(requests.len(), 1);
    assert_eq!(
        roles(&turn.messages),
        ["system", "user", "assistant", "toolResult"]
    );
    assert_eq!(turn.matching("turn_end").len(), 1);
}

#[tokio::test]
async fn loop_32_terminating_block_reports_policy_error_without_execution() {
    let (mut config, requests) = scripted(vec![echo_call()]);
    let executed = Log::new();
    config.before_tool_call = Some(immediate(
        |_| json!({ "block": true, "reason": "Blocked by policy", "terminate": true }),
    ));
    let turn = run(config, vec![echo(&executed)]).await;
    assert!(executed.is_empty());
    assert_eq!(requests.len(), 1);
    let outcome = results(&turn.messages)[0];
    assert_eq!(outcome["isError"], true);
    assert_eq!(outcome["content"], json!([text_block("Blocked by policy")]));
}

#[tokio::test]
async fn loop_33_one_terminating_block_does_not_end_a_mixed_batch() {
    let (mut config, requests) = scripted(vec![pair(), reply("done")]);
    let executed = Log::new();
    config.before_tool_call = Some(immediate(|hook: Hook| {
        if hook.args["value"] == "first" {
            json!({ "block": true, "reason": "Blocked first", "terminate": true })
        } else {
            Value::Null
        }
    }));
    let turn = run(config, vec![echo(&executed)]).await;
    assert_eq!(executed.entries(), ["second"]);
    assert_eq!(requests.len(), 2);
    let outcomes = results(&turn.messages);
    assert_eq!(outcomes[0]["isError"], true);
    assert_eq!(outcomes[1]["isError"], false);
}

#[tokio::test]
async fn loop_34_one_terminating_result_does_not_end_parallel_calls() {
    let (config, requests) = scripted(vec![pair(), reply("done")]);
    let tool = Tool::new(
        "echo",
        value_schema(),
        immediate(|inv: Invocation| {
            let mut result = tool_output(inv.args["value"].as_str().unwrap());
            result["terminate"] = json!(inv.args["value"] == "first");
            result
        }),
    );
    let turn = run(config, vec![tool]).await;
    assert_eq!(requests.len(), 2);
    assert_eq!(
        roles(&turn.messages),
        [
            "system",
            "user",
            "assistant",
            "toolResult",
            "toolResult",
            "assistant"
        ]
    );
}

#[tokio::test]
async fn loop_35_after_hook_can_terminate_a_batch() {
    let (mut config, requests) = scripted(vec![echo_call()]);
    config.after_tool_call = Some(immediate(|_| json!({ "terminate": true })));
    let turn = run(config, vec![echo(&Log::new())]).await;
    assert_eq!(requests.len(), 1);
    assert_eq!(
        turn.matching("tool_execution_end")[0]["result"]["terminate"],
        true
    );
}

#[tokio::test]
async fn loop_36_continue_rejects_empty_context_before_streaming() {
    let (config, requests) = scripted(vec![]);
    let result = agent_loop_continue(Context::default(), config, CancellationToken::new());
    assert_eq!(
        result.err().as_deref(),
        Some("Cannot continue: no messages in context")
    );
    assert_eq!(requests.len(), 0);
}

#[tokio::test]
async fn loop_37_continue_does_not_replay_existing_user_messages() {
    let context = Context {
        messages: vec![user("Hello")],
        ..Context::default()
    };
    let (config, _) = scripted(vec![reply("Response")]);
    let mut stream = agent_loop_continue(context, config, CancellationToken::new()).unwrap();
    let mut ended = vec![];
    while let Some(event) = stream.next().await {
        if event["type"] == "message_end" {
            ended.push(event["message"].clone());
        }
    }
    let messages = stream.result().await.unwrap();
    assert_eq!(roles(&messages), ["assistant"]);
    assert_eq!(ended, messages);
}

#[tokio::test]
async fn loop_38_continue_accepts_custom_tail_converted_at_request_boundary() {
    let context = Context {
        messages: vec![json!({ "role": "custom", "text": "Hook content", "timestamp": 1 })],
        ..Context::default()
    };
    let (mut config, requests) = scripted(vec![reply("Response to custom message")]);
    config.convert_to_llm = Some(immediate(|messages: Messages| {
        messages
            .into_iter()
            .map(|message| {
                if message["role"] == "custom" {
                    user(message["text"].as_str().unwrap())
                } else {
                    message
                }
            })
            .collect()
    }));
    let stream = agent_loop_continue(context, config, CancellationToken::new()).unwrap();
    let messages = stream.result().await.unwrap();
    assert_eq!(roles(&messages), ["assistant"]);
    assert_eq!(*requests.entries()[0].messages, [user("Hook content")]);
}

fn structured_echo() -> Tool {
    let mut tool = Tool::new(
        "echo",
        value_schema(),
        immediate(|inv: Invocation| {
            (inv.update)(tool_output("partial"));
            let mut result = tool_output(inv.args["value"].as_str().unwrap());
            result["structuredContent"] = inv.args;
            result
        }),
    );
    tool.declaration["outputSchema"] = value_schema();
    tool
}

async fn invoke(call: Value, tools: &[Tool], config: &Config, updates: Sink) -> Value {
    run_tool_call(
        call,
        tools,
        &response("stop", vec![]),
        &Context::default(),
        config,
        CancellationToken::new(),
        updates,
    )
    .await
}

#[tokio::test]
async fn loop_39_single_call_validates_runs_hooks_and_returns_error_outcomes() {
    let failed = Tool::new(
        "failing",
        json!({ "type": "object" }),
        immediate(|_| {
            json!({
                "content": [text_block("bad")],
                "details": { "partial": true },
                "isError": true
            })
        }),
    );
    let tools = [structured_echo(), failed];
    let hooks = Log::new();
    let before = hooks.clone();
    let after = hooks.clone();
    let config = Config {
        before_tool_call: Some(immediate(move |hook: Hook| {
            before.push(format!("before {}", hook.tool_call["id"].as_str().unwrap()));
            if hook.args["value"] == "blocked" {
                json!({ "block": true, "reason": "nope" })
            } else {
                Value::Null
            }
        })),
        after_tool_call: Some(immediate(move |hook: Hook| {
            after.push(format!("after {}", hook.tool_call["id"].as_str().unwrap()));
            Value::Null
        })),
        ..Config::default()
    };
    let updates = Log::new();
    let execute = |call| invoke(call, &tools, &config, updates.sink());
    let valid = execute(call("a", "echo", json!({ "value": "a" }))).await;
    assert_eq!(valid["toolCall"]["id"], "a");
    assert_eq!(valid["isError"], false);
    assert_eq!(
        valid["result"]["structuredContent"],
        json!({ "value": "a" })
    );

    let invalid = execute(call("b", "echo", json!({ "value": { "nested": true } }))).await;
    assert_eq!(invalid["isError"], true);
    let blocked = execute(call("c", "echo", json!({ "value": "blocked" }))).await;
    assert_eq!(blocked["isError"], true);
    assert_eq!(blocked["result"]["content"], json!([text_block("nope")]));
    let missing = execute(call("d", "missing", json!({}))).await;
    assert_eq!(missing["isError"], true);
    assert_eq!(
        missing["result"]["content"],
        json!([text_block("Tool missing not found")])
    );
    let failure = execute(call("e", "failing", json!({}))).await;
    assert_eq!(failure["isError"], true);
    assert_eq!(failure["result"]["details"], json!({ "partial": true }));

    assert_eq!(updates.entries(), [tool_output("partial")]);
    assert_eq!(
        hooks.entries(),
        ["before a", "after a", "before c", "before e", "after e"]
    );
}

#[tokio::test]
async fn loop_40_after_hook_replaces_or_invalidates_structured_content() {
    let redacted = json!([text_block("redacted")]);
    let cases = [
        (json!({ "content": redacted }), None),
        (
            json!({ "structuredContent": { "value": "replaced" } }),
            Some("replaced"),
        ),
        (
            json!({ "content": redacted, "structuredContent": { "value": "both" } }),
            Some("both"),
        ),
        (json!({ "details": { "note": "kept" } }), Some("original")),
    ];
    let tools = [structured_echo()];
    for (patch, expected) in cases {
        let config = Config {
            after_tool_call: Some(immediate(move |_| patch.clone())),
            ..Config::default()
        };
        let call = call("x", "echo", json!({ "value": "original" }));
        let outcome = invoke(call, &tools, &config, discard()).await;
        assert_eq!(outcome["isError"], false);
        assert_eq!(
            outcome["result"].get("structuredContent"),
            expected.map(|value| json!({ "value": value })).as_ref()
        );
    }
}
