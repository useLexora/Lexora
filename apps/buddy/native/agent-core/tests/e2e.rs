//! The pi-agent-core e2e suite uses a faux provider. These tests supply its
//! assistant events at the same boundary, without network calls or API keys.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::{StreamExt, stream};
use lexora_agent_core::*;
use serde_json::{Value, json};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

fn faux(stream: StreamFn) -> AgentOptions {
    AgentOptions {
        initial_state: AgentInitialState {
            system_prompt: "You are a helpful assistant.".into(),
            model: json!({ "id": "faux", "api": "faux", "provider": "faux" }),
            thinking_level: "off".into(),
            ..AgentInitialState::default()
        },
        config: Config {
            stream: Some(stream),
            ..Config::default()
        },
        ..AgentOptions::default()
    }
}

fn text(message: &Value) -> String {
    if let Some(content) = message["content"].as_str() {
        return content.to_owned();
    }
    message["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|block| block["type"] == "text")
        .map(|block| block["text"].as_str().unwrap())
        .collect::<Vec<_>>()
        .join("\n")
}

fn assistant(text: &str) -> Value {
    json!({
        "role": "assistant",
        "content": [{ "type": "text", "text": text }],
        "api": "faux",
        "provider": "faux",
        "model": "faux",
        "timestamp": 1,
        "usage": {
            "input": 0,
            "output": 0,
            "cacheRead": 0,
            "cacheWrite": 0,
            "totalTokens": 0,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
        },
        "stopReason": "stop"
    })
}

fn fixed(message: Value) -> AgentOptions {
    faux(callback(move |_| {
        let response = Response::complete(message.clone());
        async move { Ok(response) }
    }))
}

fn tool_request(expression: &str) -> Value {
    let mut message = assistant("Let me calculate that.");
    message["stopReason"] = json!("toolUse");
    message["content"].as_array_mut().unwrap().push(json!({
        "type": "toolCall",
        "id": "calc-1",
        "name": "calculate",
        "arguments": { "expression": expression }
    }));
    message
}

fn calculator() -> Tool {
    let schema = json!({
        "type": "object",
        "properties": { "expression": { "type": "string" } },
        "required": ["expression"]
    });
    Tool::new(
        "calculate",
        schema,
        callback(|call: Invocation| async move {
            let expression = call.args["expression"]
                .as_str()
                .ok_or("missing expression")?;
            // Only the two binary integer operations used by the fixture.
            let mut tokens = expression.split_whitespace();
            let lhs: i64 = tokens
                .next()
                .ok_or("missing operand")?
                .parse()
                .map_err(|_| "invalid integer")?;
            let op = tokens.next().ok_or("missing operation")?;
            let rhs: i64 = tokens
                .next()
                .ok_or("missing operand")?
                .parse()
                .map_err(|_| "invalid integer")?;
            let result = match op {
                "*" => lhs.checked_mul(rhs),
                "+" => lhs.checked_add(rhs),
                _ => return Err("unsupported operation".into()),
            }
            .ok_or("integer overflow")?;
            Ok(json!({
                "content": [{ "type": "text", "text": format!("{expression} = {result}") }]
            }))
        }),
    )
}

#[tokio::test]
async fn e2e_01_basic_prompt() {
    let mut opts = fixed(assistant("4"));
    opts.initial_state
        .system_prompt
        .push_str(" Keep your responses concise.");
    let agent = Agent::new(opts).unwrap();
    agent
        .prompt("What is 2+2? Answer with just the number.")
        .await
        .unwrap();
    let state = agent.state();
    assert!(!state.is_streaming);
    assert_eq!(state.messages.len(), 3);
    assert_eq!(state.messages[0]["role"], "system");
    assert_eq!(state.messages[1]["role"], "user");
    assert_eq!(state.messages[2]["role"], "assistant");
    assert_eq!(text(&state.messages[2]), "4");
}

#[tokio::test]
async fn e2e_02_tool_result_and_pending_tool_calls() {
    let mut opts = faux(callback(|request: Request| async move {
        let tail = request.messages.last().unwrap();
        if tail["role"] == "user" {
            return Ok(Response::complete(tool_request("123 * 456")));
        }
        assert_eq!(tail["role"], "toolResult");
        assert_eq!(text(tail), "123 * 456 = 56088");
        Ok(Response::complete(assistant("The result is 56088.")))
    }));
    opts.initial_state
        .system_prompt
        .push_str(" Always use the calculator tool for math.");
    opts.initial_state.tools = vec![calculator()];
    let agent = Agent::new(opts).unwrap();
    let weak = agent.downgrade();
    let snapshots = Arc::new(Mutex::new(Vec::new()));
    let pending = snapshots.clone();
    agent.subscribe_sync(move |event, _| {
        if matches!(
            event["type"].as_str(),
            Some("tool_execution_start" | "tool_execution_end")
        ) {
            let ids = weak.upgrade().unwrap().state().pending_tool_calls;
            pending
                .lock()
                .unwrap()
                .push(json!({ "type": event["type"], "ids": ids }));
        }
    });
    agent
        .prompt("Calculate 123 * 456 using the calculator tool.")
        .await
        .unwrap();
    let state = agent.state();
    assert!(!state.is_streaming);
    assert!(state.messages.len() >= 4);
    let result = state
        .messages
        .iter()
        .find(|m| m["role"] == "toolResult")
        .unwrap();
    assert!(text(result).contains("123 * 456 = 56088"));
    let last = state.messages.last().unwrap();
    assert_eq!(last["role"], "assistant");
    assert!(text(last).contains("56088"));
    assert!(state.pending_tool_calls.is_empty());
    assert_eq!(
        *snapshots.lock().unwrap(),
        [
            json!({ "type": "tool_execution_start", "ids": ["calc-1"] }),
            json!({ "type": "tool_execution_end", "ids": [] })
        ]
    );
}

#[tokio::test]
async fn e2e_03_abort_mid_stream() {
    // Pause immediately after a partial text event rather than relying on timer precision.
    let ready = CancellationToken::new();
    let resumed = ready.clone();
    let agent = Agent::new(faux(callback(move |req: Request| {
        let resumed = resumed.clone();
        async move {
            let beginning = stream::iter([
                json!({ "type": "start", "partial": assistant("") }),
                json!({
                    "type": "text_delta",
                    "contentIndex": 0,
                    "delta": "one",
                    "partial": assistant("one")
                }),
            ]);
            let terminal = stream::once(async move {
                resumed.cancel();
                req.signal.cancelled().await;
                let mut message = assistant("one");
                message["stopReason"] = json!("aborted");
                message["errorMessage"] = json!("Operation aborted");
                json!({ "type": "error", "reason": "aborted", "error": message })
            });
            Ok(Response {
                events: beginning.chain(terminal).boxed(),
                result: None,
            })
        }
    })))
    .unwrap();
    let stop = async {
        ready.cancelled().await;
        assert_eq!(text(&agent.state().streaming_message.unwrap()), "one");
        agent.abort();
    };
    timeout(Duration::from_secs(5), async {
        let (result, ()) = tokio::join!(agent.prompt("Count slowly from 1 to 20."), stop);
        result.unwrap();
    })
    .await
    .expect("provider did not observe abort");
    let state = agent.state();
    assert!(!state.is_streaming);
    assert!(state.messages.len() >= 2);
    let last = state.messages.last().unwrap();
    assert_eq!(last["role"], "assistant");
    assert_eq!(last["stopReason"], "aborted");
    assert!(last["errorMessage"].is_string());
    assert_eq!(
        state.error_message.as_deref(),
        last["errorMessage"].as_str()
    );
}

#[tokio::test]
async fn e2e_04_streaming_lifecycle() {
    let agent = Agent::new(faux(callback(|_| async {
        let mut events = vec![json!({ "type": "start", "partial": assistant("") })];
        let mut text = String::new();
        for ch in "1 2 3 4 5".chars() {
            text.push(ch);
            events.push(json!({
                "type": "text_delta",
                "contentIndex": 0,
                "delta": ch,
                "partial": assistant(&text)
            }));
        }
        let result = assistant(&text);
        events.push(json!({ "type": "done", "reason": "stop", "message": result }));
        Ok(Response::from_events(events, result))
    })))
    .unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let log = events.clone();
    agent.subscribe_sync(move |event, _| {
        log.lock()
            .unwrap()
            .push(event["type"].as_str().unwrap().to_owned())
    });
    agent.prompt("Count from 1 to 5.").await.unwrap();
    let events = events.lock().unwrap();
    let mut expected = vec![
        "agent_start",
        "turn_start",
        "message_start",
        "message_end",
        "message_start",
    ];
    expected.extend(std::iter::repeat_n("message_update", 9));
    expected.extend(["message_end", "turn_end", "agent_end"]);
    assert_eq!(*events, expected);
    assert!(!agent.state().is_streaming);
    assert_eq!(agent.state().messages.len(), 3);
}

#[tokio::test]
async fn e2e_05_multi_turn_context() {
    let agent = Agent::new(faux(callback(|req: Request| async move {
        let users: Vec<_> = req
            .messages
            .iter()
            .filter(|m| m["role"] == "user")
            .map(text)
            .collect();
        let output = match users.last().unwrap().as_str() {
            "My name is Alice." => "Nice to meet you, Alice.",
            _ if users.iter().any(|m| m.contains("Alice")) => "Your name is Alice.",
            _ => "I do not know your name.",
        };
        Ok(Response::complete(assistant(output)))
    })))
    .unwrap();
    agent.prompt("My name is Alice.").await.unwrap();
    assert_eq!(agent.state().messages.len(), 3);
    agent.prompt("What is my name?").await.unwrap();
    let state = agent.state();
    assert_eq!(state.messages.len(), 5);
    assert_eq!(state.messages[4]["role"], "assistant");
    assert!(text(&state.messages[4]).to_lowercase().contains("alice"));
}

#[tokio::test]
async fn e2e_06_preserve_thinking_blocks() {
    let mut response = assistant("4");
    response["content"]
        .as_array_mut()
        .unwrap()
        .insert(0, json!({ "type": "thinking", "thinking": "step by step" }));
    let mut opts = fixed(response.clone());
    opts.initial_state.model = json!({
        "id": "faux-reasoning",
        "provider": "faux",
        "reasoning": true
    });
    opts.initial_state.thinking_level = "low".into();
    let agent = Agent::new(opts).unwrap();
    agent.prompt("What is 2+2?").await.unwrap();
    let state = agent.state();
    assert_eq!(state.messages[2]["role"], "assistant");
    assert_eq!(state.messages[2]["content"], response["content"]);
    assert_eq!(state.messages[2]["thinkingLevel"], "low");
}

#[tokio::test]
async fn e2e_07_reject_empty_continuation() {
    let agent = Agent::new(faux(callback(|_| async {
        panic!("unexpected provider call")
    })))
    .unwrap();
    assert_eq!(
        agent.continue_run().await.unwrap_err(),
        "No messages to continue from"
    );
}

#[tokio::test]
async fn e2e_08_reject_unqueued_assistant_tail() {
    let agent = Agent::new(faux(callback(|_| async {
        panic!("unexpected provider call")
    })))
    .unwrap();
    agent.set_messages(vec![assistant("Hello")]);
    assert_eq!(
        agent.continue_run().await.unwrap_err(),
        "Cannot continue from message role: assistant"
    );
}

#[tokio::test]
async fn e2e_09_continue_from_user_message() {
    let agent = Agent::new(fixed(assistant("HELLO WORLD"))).unwrap();
    agent.set_messages(vec![json!({
        "role": "user",
        "content": [{ "type": "text", "text": "Say exactly: HELLO WORLD" }],
        "timestamp": 1
    })]);
    agent.continue_run().await.unwrap();
    let state = agent.state();
    assert!(!state.is_streaming);
    assert_eq!(state.messages.len(), 2);
    assert_eq!(state.messages[0]["role"], "user");
    assert_eq!(state.messages[1]["role"], "assistant");
    assert!(
        text(&state.messages[1])
            .to_uppercase()
            .contains("HELLO WORLD")
    );
}

#[tokio::test]
async fn e2e_10_continue_from_tool_result() {
    let mut opts = faux(callback(|req: Request| async move {
        let tool_result = req
            .messages
            .iter()
            .find(|m| m["role"] == "toolResult")
            .unwrap();
        assert_eq!(text(tool_result), "5 + 3 = 8");
        Ok(Response::complete(assistant("The answer is 8.")))
    }));
    opts.initial_state.tools = vec![calculator()];
    let agent = Agent::new(opts).unwrap();
    agent.set_messages(vec![
        json!({
            "role": "user",
            "content": [{ "type": "text", "text": "What is 5 + 3?" }],
            "timestamp": 1
        }),
        tool_request("5 + 3"),
        json!({
            "role": "toolResult",
            "toolCallId": "calc-1",
            "toolName": "calculate",
            "content": [{ "type": "text", "text": "5 + 3 = 8" }],
            "isError": false,
            "timestamp": 1
        }),
    ]);
    agent.continue_run().await.unwrap();
    let state = agent.state();
    assert!(!state.is_streaming);
    assert!(state.messages.len() >= 4);
    let last = state.messages.last().unwrap();
    assert_eq!(last["role"], "assistant");
    assert!(text(last).contains('8'));
}
