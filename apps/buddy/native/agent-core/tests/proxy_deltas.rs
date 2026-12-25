use async_trait::async_trait;
use futures::{StreamExt, stream};
use lexora_agent_core::*;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

struct Proxy {
    status: u16,
    body: String,
}

#[async_trait]
impl ProxyTransport for Proxy {
    async fn send(
        &self,
        request: ProxyRequest,
        _: CancellationToken,
    ) -> Result<ProxyResponse, String> {
        assert_eq!(request.headers["Authorization"], "Bearer test");
        assert_eq!(request.url, "https://proxy.example/api/stream");
        assert_eq!(request.body["options"]["sessionId"], "session");
        assert!(request.body["options"].get("apiKey").is_none());
        let bytes = self.body.as_bytes().to_vec();
        Ok(ProxyResponse {
            status: self.status,
            status_text: self.status.to_string(),
            // Split even inside a UTF-8 sequence, and exercise unterminated EOF.
            body: stream::iter(bytes.into_iter().map(|b| Ok(vec![b]))).boxed(),
        })
    }
}

fn provider(status: u16, body: String) -> DeltaStreamFn {
    proxy_delta_stream_fn(
        Arc::new(Proxy { status, body }),
        "test".into(),
        "https://proxy.example".into(),
    )
}

fn request(signal: CancellationToken) -> Request {
    Request {
        model: json!({ "api": "mock", "provider": "vendor", "id": "model" }),
        messages: History::default(),
        options: json!({ "apiKey": "private", "sessionId": "session" }),
        signal,
        on_provider_stream_event: None,
        on_response: None,
        on_payload: None,
    }
}

fn sse(events: &[Value]) -> String {
    events
        .iter()
        .map(|e| format!("data: {e}"))
        .collect::<Vec<_>>()
        .join("\r\n\r\n")
}

#[tokio::test]
async fn delta_proxy_preserves_text_thinking_signatures_and_usage() {
    let body = sse(&[
        json!({ "type": "start" }),
        json!({ "type": "unknown", "opaque": "extension" }),
        json!({ "type": "thinking_start", "contentIndex": 0 }),
        json!({ "type": "thinking_delta", "contentIndex": 0, "delta": "想" }),
        json!({ "type": "thinking_end", "contentIndex": 0, "contentSignature": "a" }),
        json!({ "type": "text_start", "contentIndex": 1 }),
        json!({
            "type": "text_delta",
            "contentIndex": 1,
            "delta": "答",
            "partial": { "unexpected": "ignored" }
        }),
        json!({ "type": "text_end", "contentIndex": 1, "contentSignature": "b" }),
        json!({
            "type": "done",
            "reason": "stop",
            "usage": { "output": 2 },
            "providerThinkingLevel": "high"
        }),
    ]);
    let req = request(CancellationToken::new());
    let agent = Agent::new(AgentOptions {
        config: Config {
            model: req.model,
            options: req.options,
            delta_stream: Some(provider(200, body)),
            ..Config::default()
        },
        ..AgentOptions::default()
    })
    .unwrap();
    agent.prompt("hello").await.unwrap();
    let state = agent.state();
    let result = state.messages.last().unwrap();
    assert_eq!(
        result["content"],
        json!([
            { "type": "thinking", "thinking": "想", "thinkingSignature": "a" },
            { "type": "text", "text": "答", "textSignature": "b" },
        ])
    );
    assert_eq!(result["model"], "model");
    assert_eq!(result["usage"]["output"], 2);
    assert_eq!(result["providerThinkingLevel"], "high");
    assert_eq!(result["stopReason"], "stop");
}

#[tokio::test]
async fn delta_proxy_transfers_final_tool_arguments_without_rebuilding_previews() {
    let tool = json!({
        "type": "toolCall",
        "id": "call",
        "name": "lookup",
        "arguments": { "value": "完整" },
        "namespace": "tools"
    });
    let delta = r#"{"value":"部"#;
    let body = sse(&[
        json!({ "type": "start" }),
        json!({ "type": "toolcall_start", "contentIndex": 1, "id": "call", "toolName": "lookup" }),
        json!({ "type": "toolcall_delta", "contentIndex": 1, "delta": delta }),
        json!({ "type": "toolcall_end", "contentIndex": 1, "toolCall": tool }),
        json!({ "type": "done", "reason": "toolUse", "usage": { "output": 5 } }),
        json!({ "type": "start" }),
    ]);
    let events = provider(200, body)(request(CancellationToken::new()))
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(
        &events[..],
        [
            ProviderEvent::Start { partial },
            ProviderEvent::ToolCallStart { content_index: 1, id, tool_name },
            ProviderEvent::ToolCallDelta { content_index: 1, delta: fragment },
            ProviderEvent::ToolCallEnd { content_index: 1, tool_call },
            ProviderEvent::Finish { reason, usage: Some(usage), .. },
        ] if partial["content"] == json!([])
            && id == "call"
            && tool_name == "lookup"
            && fragment == delta
            && tool_call == &tool
            && *reason == StopReason::ToolUse
            && usage["output"] == 5
    ));
}

#[tokio::test]
async fn delta_proxy_emits_one_terminal_on_http_error_eof_and_cancellation() {
    let denied =
        provider(403, json!({ "error": "denied" }).to_string())(request(CancellationToken::new()))
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
    assert!(matches!(
        &denied[..],
        [ProviderEvent::Error { error }] if error["errorMessage"] == "Proxy error: denied"
            && error["stopReason"] == "error"
            && error["model"] == "model"
    ));
    for cancel in [false, true] {
        let signal = CancellationToken::new();
        let mut events = provider(200, sse(&[json!({ "type": "start" })]))(request(signal.clone()))
            .await
            .unwrap();
        assert!(matches!(
            events.next().await,
            Some(ProviderEvent::Start { .. })
        ));
        let (expected, detail) = if cancel {
            signal.cancel();
            ("aborted", "Request aborted")
        } else {
            ("error", "Connection closed")
        };
        assert!(matches!(
            events.next().await,
            Some(ProviderEvent::Finish {
                reason,
                error_message: Some(message),
                ..
            }) if reason.as_str() == expected && message.contains(detail)
        ));
        assert!(events.next().await.is_none());
    }
}
