//! Port of packages/agent/test/proxy.test.ts (pi v1.10.0).
use async_trait::async_trait;
use futures::{StreamExt, stream};
use lexora_agent_core::*;
use serde_json::{Value, json};
use std::{
    fmt::Write,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

fn model() -> Value {
    json!({
        "id": "gpt-5.4",
        "name": "GPT-5.4",
        "api": "openai-responses",
        "provider": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "reasoning": true,
        "input": ["text"],
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
        "contextWindow": 400000,
        "maxTokens": 128000,
    })
}

fn usage() -> Value {
    json!({
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0,
        "totalTokens": 0,
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 },
    })
}

fn options() -> ProxyStreamOptions {
    ProxyStreamOptions {
        auth_token: "test-token".into(),
        proxy_url: "https://proxy.example.com".into(),
        options: json!({
            "apiKey": "local-only",
            "sessionId": "session",
            "disableContinuation": false
        }),
        ..Default::default()
    }
}

struct Mock(String, u16);

#[async_trait]
impl ProxyTransport for Mock {
    async fn send(
        &self,
        request: ProxyRequest,
        _: CancellationToken,
    ) -> Result<ProxyResponse, String> {
        assert_eq!(request.method, "POST");
        assert_eq!(request.url, "https://proxy.example.com/api/stream");
        assert_eq!(request.headers["Authorization"], "Bearer test-token");
        assert_eq!(request.headers["Content-Type"], "application/json");
        assert_eq!(
            request.body,
            json!({
                "model": model(),
                "context": { "messages": [] },
                "options": { "sessionId": "session", "disableContinuation": false },
            })
        );
        let size = if self.0.len() < 4096 { 1 } else { 4096 };
        let chunks = self
            .0
            .as_bytes()
            .chunks(size)
            .map(|chunk| Ok(chunk.to_vec()))
            .collect::<Vec<_>>();
        Ok(ProxyResponse {
            status: self.1,
            status_text: if self.1 == 200 { "OK" } else { "Forbidden" }.into(),
            body: stream::iter(chunks).boxed(),
        })
    }
}

fn sse(events: &[Value]) -> String {
    events
        .iter()
        .map(|event| format!("data: {event}\n\n"))
        .collect()
}

#[tokio::test]
async fn proxy_01_preserves_tool_call_metadata_received_only_on_end() {
    let tool = json!({
        "type": "toolCall",
        "id": "call_test|fc_test",
        "name": "lookup",
        "arguments": { "value": "hello" },
        "namespace": "dynamic_tools",
    });
    let wire = Mock(
        sse(&[
            json!({ "type": "start" }),
            json!({
                "type": "toolcall_start",
                "contentIndex": 0,
                "id": "call_test|fc_test",
                "toolName": "lookup"
            }),
            json!({
                "type": "toolcall_delta",
                "contentIndex": 0,
                "delta": r#"{"value":"hello"}"#
            }),
            json!({ "type": "toolcall_end", "contentIndex": 0, "toolCall": tool }),
            json!({ "type": "done", "reason": "toolUse", "usage": usage() }),
        ]),
        200,
    );
    let mut end = None;
    let result = stream_proxy(
        &wire,
        &model(),
        &json!({ "messages": [] }),
        &options(),
        |event| {
            if event["type"] == "toolcall_end" {
                end = Some(event["toolCall"].clone());
            }
        },
    )
    .await;
    assert_eq!(end.as_ref(), Some(&tool));
    assert_eq!(result["content"][0], tool);

    // Check the preview before a final toolCall can replace the parsed arguments.
    let nested = Mock(
        sse(&[
            json!({ "type": "start" }),
            json!({ "type": "toolcall_start", "contentIndex": 0, "id": "a", "toolName": "lookup" }),
            json!({
                "type": "toolcall_delta",
                "contentIndex": 0,
                "delta": r#"{"a":"one","b":["two",{"c":"中\uD83D"#
            }),
            json!({ "type": "toolcall_start", "contentIndex": 1, "id": "b", "toolName": "lookup" }),
            json!({
                "type": "toolcall_delta",
                "contentIndex": 1,
                "delta": r#"{"key":"foo"#
            }),
            json!({
                "type": "toolcall_delta",
                "contentIndex": 0,
                "delta": r#"\uDE80","d":tr"#
            }),
            json!({
                "type": "toolcall_delta",
                "contentIndex": 1,
                "delta": r#"bar"}"#
            }),
            json!({ "type": "toolcall_delta", "contentIndex": 0, "delta": "ue},null,2e-" }),
            json!({
                "type": "toolcall_delta",
                "contentIndex": 0,
                "delta": r#"1],"e":"end"}"#
            }),
            json!({ "type": "done", "reason": "toolUse", "usage": usage() }),
        ]),
        200,
    );
    let result = stream_proxy(
        &nested,
        &model(),
        &json!({ "messages": [] }),
        &options(),
        |event| {
            if event["delta"] == "ue},null,2e-" {
                assert_eq!(
                    event["partial"]["content"][0]["arguments"]["b"],
                    json!(["two", { "c": "中🚀", "d": true }, null, 2])
                );
            }
        },
    )
    .await;
    assert_eq!(
        result["content"][0]["arguments"],
        json!({ "a": "one", "b": ["two", { "c": "中🚀", "d": true }, null, 0.2], "e": "end" })
    );
    assert_eq!(
        result["content"][1]["arguments"],
        json!({ "key": "foobar" })
    );
}

#[tokio::test]
async fn proxy_02_processes_terminal_metadata_without_trailing_newline() {
    let body = sse(&[
        json!({ "type": "start" }),
        json!({
            "type": "done",
            "reason": "stop",
            "usage": usage(),
            "providerThinkingLevel": "high"
        }),
    ]);
    let opts = options();
    let proxy = proxy_stream_fn(
        Arc::new(Mock(body.trim_end().into(), 200)),
        opts.auth_token,
        opts.proxy_url,
    );
    let response = proxy(Request {
        model: model(),
        messages: Default::default(),
        options: opts.options,
        signal: opts.signal,
        on_provider_stream_event: None,
        on_response: None,
        on_payload: None,
    })
    .await
    .unwrap();
    let events = response.events.collect::<Vec<_>>().await;
    assert_eq!(
        events.iter().map(|e| &e["type"]).collect::<Vec<_>>(),
        ["start", "done"]
    );
    assert_eq!(events[1]["message"]["stopReason"], "stop");
    assert_eq!(events[1]["message"]["providerThinkingLevel"], "high");

    let signed = sse(&[
        json!({ "type": "start" }),
        json!({ "type": "thinking_start", "contentIndex": 0 }),
        json!({ "type": "thinking_delta", "contentIndex": 0, "delta": "想" }),
        json!({ "type": "thinking_end", "contentIndex": 0, "contentSignature": "a" }),
        json!({ "type": "text_start", "contentIndex": 1 }),
        json!({ "type": "text_delta", "contentIndex": 1, "delta": "答" }),
        json!({ "type": "text_end", "contentIndex": 1, "contentSignature": "b" }),
        json!({ "type": "done", "reason": "stop", "usage": usage() }),
    ]);
    let result = stream_proxy(
        &Mock(signed.trim_end().into(), 200),
        &model(),
        &json!({ "messages": [] }),
        &options(),
        |_| {},
    )
    .await;
    assert_eq!(
        result["content"],
        json!([
            { "type": "thinking", "thinking": "想", "thinkingSignature": "a" },
            { "type": "text", "text": "答", "textSignature": "b" }
        ])
    );
}

#[tokio::test]
async fn proxy_03_emits_error_on_eof_without_terminal_event() {
    let wire = Mock(sse(&[json!({ "type": "start" })]), 200);
    let mut types = Vec::new();
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        stream_proxy(
            &wire,
            &model(),
            &json!({ "messages": [] }),
            &options(),
            |event| {
                types.push(event["type"].clone());
            },
        ),
    )
    .await
    .unwrap();
    assert_eq!(types, ["start", "error"]);
    assert_eq!(result["stopReason"], "error");
    assert!(
        result["errorMessage"]
            .as_str()
            .unwrap()
            .contains("Connection closed by proxy server")
    );

    let opts = options();
    let cancelled = stream_proxy(
        &wire,
        &model(),
        &json!({ "messages": [] }),
        &opts,
        |event| {
            if event["type"] == "start" {
                opts.signal.cancel();
            }
        },
    )
    .await;
    assert_eq!(cancelled["stopReason"], "aborted");
    for (body, detail) in [(r#"{"error":"denied"}"#, "denied"), ("", "403 Forbidden")] {
        let response = stream_proxy(
            &Mock(body.into(), 403),
            &model(),
            &json!({ "messages": [] }),
            &options(),
            |_| {},
        )
        .await;
        assert_eq!(response["stopReason"], "error");
        assert_eq!(response["errorMessage"], format!("Proxy error: {detail}"));
    }
}

#[tokio::test]
async fn proxy_04_growing_partial_arguments_without_raw_text_in_linear_time() {
    let content = "line \"quoted\" \\\\ end\n".repeat(20_000);
    let args = json!({ "path": "a.ts", "content": content });
    let tool = json!({ "type": "toolCall", "id": "call_1", "name": "write", "arguments": args });
    let mut body = sse(&[
        json!({ "type": "start" }),
        json!({ "type": "toolcall_start", "contentIndex": 0, "id": "call_1", "toolName": "write" }),
    ]);
    for part in args.to_string().as_bytes().chunks(32) {
        let event = json!({
            "type": "toolcall_delta",
            "contentIndex": 0,
            "delta": std::str::from_utf8(part).unwrap()
        });
        write!(&mut body, "data: {event}\n\n").unwrap();
    }
    body.push_str(&sse(&[
        json!({ "type": "toolcall_end", "contentIndex": 0, "toolCall": tool }),
        json!({ "type": "done", "reason": "toolUse", "usage": usage() }),
    ]));
    let started = Instant::now();
    let mut shown = 0;
    let mut deltas = 0usize;
    let result = stream_proxy(
        &Mock(body, 200),
        &model(),
        &json!({ "messages": [] }),
        &options(),
        |event| {
            if event["type"] != "toolcall_delta" {
                return;
            }
            let block = &event["partial"]["content"][0];
            let mut keys = block
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>();
            keys.sort_unstable();
            assert_eq!(keys, ["arguments", "id", "name", "type"]);
            let Some(partial) = block["arguments"]["content"].as_str() else {
                return;
            };
            if deltas.is_multiple_of(500) {
                assert!(content.starts_with(partial));
            }
            deltas += 1;
            assert!(partial.len() >= shown);
            shown = partial.len();
        },
    )
    .await;
    assert!(shown > content.len() - 64);
    assert_eq!(result["content"], json!([tool]));
    assert!(started.elapsed() < Duration::from_secs(10));
}
