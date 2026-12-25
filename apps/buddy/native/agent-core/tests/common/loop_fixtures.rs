//! Offline fixtures for the loop tests. A reply is a complete assistant message.
//! No network, wall-clock timestamps, or API credentials are needed.

use lexora_agent_core::{
    Callback, Config, Context, Invocation, Messages, Request, Response, Sink, Tool, agent_loop,
    callback,
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    future::ready,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

pub fn user(text: &str) -> Value {
    json!({ "role": "user", "content": text, "timestamp": 1 })
}

pub fn text_block(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

pub fn response(reason: &str, blocks: Vec<Value>) -> Value {
    json!({
        "role": "assistant",
        "content": blocks,
        "api": "openai-responses",
        "provider": "openai",
        "model": "mock",
        "usage": {
            "input": 0,
            "output": 0,
            "cacheRead": 0,
            "cacheWrite": 0,
            "totalTokens": 0,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
        },
        "stopReason": reason,
        "timestamp": 2
    })
}

pub fn reply(text: &str) -> Value {
    response("stop", vec![text_block(text)])
}

pub fn call(id: &str, name: &str, args: Value) -> Value {
    json!({ "type": "toolCall", "id": id, "name": name, "arguments": args })
}

pub fn batch(name: &str, values: &[&str]) -> Value {
    response(
        "toolUse",
        values
            .iter()
            .enumerate()
            .map(|(i, value)| call(&format!("tool-{}", i + 1), name, json!({ "value": value })))
            .collect(),
    )
}

pub fn echo_call() -> Value {
    batch("echo", &["hello"])
}

pub fn pair() -> Value {
    batch("echo", &["first", "second"])
}

pub fn noop_call() -> Value {
    response("toolUse", vec![call("tool-1", "noop", json!({}))])
}

pub fn tool_output(text: &str) -> Value {
    json!({ "content": [text_block(text)], "details": {} })
}

pub fn fields<'a>(items: &'a [Value], key: &str) -> Vec<&'a str> {
    items
        .iter()
        .map(|item| item[key].as_str().expect(key))
        .collect()
}

pub fn roles(messages: &[Value]) -> Vec<&str> {
    fields(messages, "role")
}

pub fn results(messages: &[Value]) -> Vec<&Value> {
    messages
        .iter()
        .filter(|m| m["role"] == "toolResult")
        .collect()
}

pub fn tool_ids<'a>(events: &'a [Value], kind: &str) -> Vec<&'a str> {
    events
        .iter()
        .filter(|e| e["type"] == kind)
        .map(|e| e["toolCallId"].as_str().unwrap())
        .collect()
}

pub fn recorded_ids(events: &[Value]) -> Vec<&str> {
    events
        .iter()
        .filter(|e| e["type"] == "message_end" && e["message"]["role"] == "toolResult")
        .map(|e| e["message"]["toolCallId"].as_str().unwrap())
        .collect()
}

/// Let synchronous assertions and test hooks share the asynchronous host API.
pub fn immediate<I: 'static, O: Send + 'static>(
    f: impl Fn(I) -> O + Send + Sync + 'static,
) -> Callback<I, O> {
    callback(move |input| ready(Ok(f(input))))
}

/// Record the externally visible order without holding locks across await points.
#[derive(Clone)]
pub struct Log<T>(Arc<Mutex<Vec<T>>>);

impl<T: Clone + Send + 'static> Log<T> {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(vec![])))
    }

    pub fn push(&self, entry: T) {
        self.0.lock().unwrap().push(entry);
    }

    pub fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn entries(&self) -> Vec<T> {
        self.0.lock().unwrap().clone()
    }

    pub fn take(&self) -> Vec<T> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }

    pub fn sink(&self) -> Callback<T, ()> {
        let log = self.clone();
        immediate(move |entry| log.push(entry))
    }
}

pub fn scripted(replies: Vec<Value>) -> (Config, Log<Request>) {
    let requests = Log::new();
    let captured = requests.clone();
    let pending = Mutex::new(VecDeque::from(replies));
    let stream = immediate(move |request: Request| {
        captured.push(request);
        let message = pending
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected provider request");
        Response::complete(message)
    });
    let config = Config {
        model: json!({
            "id": "mock",
            "name": "mock",
            "api": "openai-responses",
            "provider": "openai",
            "baseUrl": "https://example.invalid",
            "reasoning": false,
            "input": ["text"],
            "contextWindow": 8192,
            "maxTokens": 2048,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }),
        stream: Some(stream),
        ..Config::default()
    };
    (config, requests)
}

pub fn value_schema() -> Value {
    json!({
        "type": "object",
        "properties": { "value": { "type": "string" } },
        "required": ["value"]
    })
}

pub fn echo(executed: &Log<Value>) -> Tool {
    let executed = executed.clone();
    Tool::new(
        "echo",
        value_schema(),
        immediate(move |inv: Invocation| {
            let value = &inv.args["value"];
            executed.push(value.clone());
            let mut result = tool_output(
                &value
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| value.to_string()),
            );
            result["details"] = inv.args;
            result
        }),
    )
}

pub fn noop() -> Tool {
    Tool::new(
        "noop",
        json!({ "type": "object" }),
        immediate(|_| tool_output("done")),
    )
}

pub fn with_tools(tools: Vec<Tool>) -> Context {
    Context {
        messages: vec![],
        tools,
    }
}

pub struct Transcript {
    pub events: Vec<Value>,
    pub messages: Messages,
}

impl Transcript {
    pub fn matching(&self, kind: &str) -> Vec<&Value> {
        self.events.iter().filter(|e| e["type"] == kind).collect()
    }
}

pub async fn run(config: Config, tools: Vec<Tool>) -> Transcript {
    run_with(
        vec![user("run")],
        with_tools(tools),
        config,
        CancellationToken::new(),
    )
    .await
}

pub async fn run_with(
    prompts: Messages,
    context: Context,
    config: Config,
    signal: CancellationToken,
) -> Transcript {
    // A broken continuation or a sequential scheduler under a parallel test must fail promptly.
    timeout(Duration::from_secs(5), async move {
        let mut stream = agent_loop(prompts, context, config, signal);
        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event);
        }
        Transcript {
            messages: stream.result().await.unwrap(),
            events,
        }
    })
    .await
    .expect("agent loop stalled")
}

pub fn ordered_events(ordering: &Log<&'static str>) -> Sink {
    let ordering = ordering.clone();
    immediate(move |event: Value| {
        if event["type"] == "turn_end" {
            ordering.push("turn_end");
        } else if event["type"] == "message_end" && event["message"]["role"] == "toolResult" {
            ordering.push("message_end:toolResult");
        }
    })
}
