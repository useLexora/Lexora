//! Pi 1.10.0 packages/ai/test/pi-messages.test.ts. A one-shot gateway
//! replaces the Node server while retaining request and SSE byte boundaries.
mod common;
use async_trait::async_trait;
use bytes::Bytes;
use common::{request, sse};
use futures::{StreamExt, stream as streams};
use lexora_agent_core::{callback, collect_provider_message};
use lexora_pi_ai::{
    Api, HttpRequest, HttpResponse, ProviderEvent as Event, Request, Transport, build_request,
    complete, stream,
};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

fn model_request() -> Request {
    let mut req = request("pi-messages");
    req.model = json!({
        "api": "pi-messages",
        "id": "auto",
        "name": "Radius Auto",
        "provider": "radius",
        "baseUrl": "https://gateway.invalid/v1/",
        "reasoning": false,
        "input": ["text"],
        "cost": { "input": 1, "output": 2, "cacheRead": 0.1, "cacheWrite": 0.2 },
        "contextWindow": 128000,
        "maxTokens": 16384
    });
    req.messages = vec![json!({ "role": "user", "content": "Hello", "timestamp": 1 })].into();
    req
}

fn usage() -> Value {
    json!({
        "input": 10,
        "output": 5,
        "cacheRead": 0,
        "cacheWrite": 0,
        "totalTokens": 15,
        "cost": { "input": 0.1, "output": 0.2, "cacheRead": 0, "cacheWrite": 0, "total": 0.3 }
    })
}

fn done() -> Value {
    json!({ "type": "done", "reason": "stop", "usage": usage(), "responseId": "resp_1" })
}

struct Gateway {
    request: Mutex<Option<HttpRequest>>,
    status: u16,
    data: Vec<u8>,
}

impl Gateway {
    fn with_events(events: &[Value]) -> Self {
        Self {
            request: Mutex::default(),
            status: 200,
            data: sse(events),
        }
    }

    fn sent(&self) -> HttpRequest {
        self.request.lock().unwrap().take().expect("one POST")
    }
}

#[async_trait]
impl Transport for Gateway {
    async fn post(
        &self,
        request: HttpRequest,
        signal: CancellationToken,
    ) -> Result<HttpResponse, String> {
        assert!(!signal.is_cancelled());
        assert!(
            self.request.lock().unwrap().replace(request).is_none(),
            "unexpected retry"
        );
        let chunks: Vec<_> = self
            .data
            .chunks(3)
            .map(|b| Ok(Bytes::copy_from_slice(b)))
            .collect();
        Ok(HttpResponse {
            status: self.status,
            headers: [("x-pi-gateway-upstream-provider".into(), "anthropic".into())].into(),
            body: streams::iter(chunks).boxed(),
        })
    }
}

#[tokio::test]
async fn streams_text_and_tool_calls_and_resolves_the_terminal_message() {
    let call = json!({
        "type": "toolCall",
        "id": "call_1",
        "name": "read",
        "arguments": { "path": "a.txt" }
    });
    let gateway = Gateway::with_events(&[
        json!({ "type": "start" }),
        json!({ "type": "text_start", "contentIndex": 0 }),
        json!({ "type": "text_delta", "contentIndex": 0, "delta": "Hel" }),
        json!({ "type": "text_delta", "contentIndex": 0, "delta": "lo" }),
        json!({ "type": "text_end", "contentIndex": 0, "content": "Hello" }),
        json!({ "type": "toolcall_start", "contentIndex": 1, "id": "call_1", "toolName": "read" }),
        json!({ "type": "toolcall_delta", "contentIndex": 1, "delta": r#"{"path":"# }),
        json!({ "type": "toolcall_delta", "contentIndex": 1, "delta": r#""a.txt"}"# }),
        json!({ "type": "toolcall_end", "contentIndex": 1, "toolCall": call }),
        json!({
            "type": "done",
            "reason": "toolUse",
            "usage": usage(),
            "responseId": "resp_1",
            "responseModel": "claude-opus-5-5",
            "providerThinkingLevel": "high"
        }),
    ]);
    let mut req = model_request();
    req.options = json!({
        "apiKey": "test-key",
        "sessionId": "session-1",
        "toolChoice": "auto",
        "maxTokens": 100,
        "headers": { "x-custom": "1" }
    });
    let events = stream(&gateway, req.clone())
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(
        events.first(),
        Some(Event::Start { partial }) if partial["stopReason"] == "pending"
    ));
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, Event::TextDelta { .. }))
            .count(),
        2
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, Event::ToolCallEnd { .. }))
            .count(),
        1
    );
    let msg = collect_provider_message(streams::iter(events).boxed(), &req.model, &req.signal)
        .await
        .unwrap();
    assert_eq!(msg["stopReason"], "toolUse");
    assert_eq!(msg["usage"], usage());
    assert_eq!(msg["responseId"], "resp_1");
    assert_eq!(msg["responseModel"], "claude-opus-5-5");
    assert_eq!(msg["providerThinkingLevel"], "high");
    assert_eq!(msg["model"], "auto");
    assert_eq!(msg["provider"], "radius");
    assert_eq!(
        msg["content"],
        json!([{ "type": "text", "text": "Hello" }, call])
    );
    let sent = gateway.sent();
    assert_eq!(sent.url, "https://gateway.invalid/v1/messages");
    assert_eq!(sent.headers["authorization"], "Bearer test-key");
    assert_eq!(sent.headers["x-custom"], "1");
    assert_eq!(
        sent.body,
        json!({
            "model": "auto",
            "context": { "messages": req.messages },
            "options": { "maxTokens": 100, "sessionId": "session-1", "toolChoice": "auto" }
        })
    );
}

async fn capture_wire(wire: &[Value]) -> (Value, Vec<Value>) {
    let gateway = Gateway::with_events(wire);
    let mut req = model_request();
    let model = req.model.clone();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let received = seen.clone();
    req.on_provider_stream_event = Some(callback(move |(event, actual_model): (Value, Value)| {
        assert_eq!(actual_model, model);
        let received = received.clone();
        async move {
            tokio::task::yield_now().await;
            received.lock().unwrap().push(event);
            Ok(())
        }
    }));
    let msg = complete(&gateway, req).await.unwrap();
    let events = Arc::try_unwrap(seen).unwrap().into_inner().unwrap();
    (msg, events)
}

#[tokio::test]
async fn forwards_parsed_wire_events_in_order_before_converting_them() {
    let events = [
        json!({ "type": "start" }),
        json!({ "type": "text_start", "contentIndex": 0 }),
        json!({
            "type": "text_delta",
            "contentIndex": 0,
            "delta": "Hello",
            "gatewayField": "upstream-value"
        }),
        json!({ "type": "text_end", "contentIndex": 0, "content": "Hello" }),
        done(),
    ];
    let (msg, received) = capture_wire(&events).await;
    assert_eq!(received, events);
    assert_eq!(msg["stopReason"], "stop");
    assert_eq!(msg["responseId"], "resp_1");
    assert!(msg.get("responseModel").is_none());
    assert_eq!(msg["content"], json!([{ "type": "text", "text": "Hello" }]));
}

#[tokio::test]
async fn skips_wire_events_whose_data_is_null() {
    let (msg, received) = capture_wire(&[json!({ "type": "start" }), Value::Null, done()]).await;
    assert_eq!(received, [json!({ "type": "start" }), done()]);
    assert_eq!(msg["stopReason"], "stop");
}

#[tokio::test]
async fn appends_debug_and_reports_response_headers_via_on_response() {
    let gateway = Gateway::with_events(&[done()]);
    let mut req = model_request();
    req.options["debug"] = true.into();
    let observed = Arc::new(Mutex::new(None));
    let slot = observed.clone();
    req.on_response = Some(callback(move |(response, _): (Value, Value)| {
        assert!(slot.lock().unwrap().replace(response).is_none());
        async { Ok(()) }
    }));
    let msg = complete(&gateway, req).await.unwrap();
    assert_eq!(msg["stopReason"], "stop");
    assert_eq!(
        gateway.sent().url,
        "https://gateway.invalid/v1/messages?debug=1"
    );
    let head = observed.lock().unwrap().take().unwrap();
    assert_eq!(head["status"], 200);
    assert_eq!(
        head["headers"]["x-pi-gateway-upstream-provider"],
        "anthropic"
    );
}

#[tokio::test]
async fn surfaces_backend_error_responses_with_diagnostics() {
    let gateway = Gateway {
        request: Mutex::default(),
        status: 401,
        data: br#"{"error":{"message":"Token expired","code":"unauthorized"}}"#.to_vec(),
    };
    let msg = complete(&gateway, model_request()).await.unwrap();
    assert_eq!(msg["stopReason"], "error");
    let error = msg["errorMessage"].as_str().unwrap();
    for detail in ["401", "Token expired", "unauthorized"] {
        assert!(error.contains(detail));
    }
    assert_eq!(
        msg["diagnostics"][0]["type"],
        "pi_messages_response_failure"
    );
    assert_eq!(msg["diagnostics"][0]["details"]["status"], 401);
}

#[tokio::test]
async fn propagates_server_sent_error_events() {
    let gateway = Gateway::with_events(&[
        json!({ "type": "start" }),
        json!({
            "type": "error",
            "reason": "error",
            "usage": usage(),
            "errorMessage": "Upstream failed",
            "responseModel": "claude-opus-5-5"
        }),
    ]);
    let msg = complete(&gateway, model_request()).await.unwrap();
    assert_eq!(msg["stopReason"], "error");
    assert_eq!(msg["usage"], usage());
    assert_eq!(msg["errorMessage"], "Upstream failed");
    assert_eq!(msg["responseModel"], "claude-opus-5-5");
}

#[tokio::test]
async fn errors_when_no_api_key_is_provided() {
    let gateway = Gateway::with_events(&[]);
    let mut req = model_request();
    req.options = json!({});
    let error = complete(&gateway, req).await.unwrap_err();
    assert!(error.contains("No API key provided"));
    assert!(gateway.request.lock().unwrap().is_none());
}

#[tokio::test]
async fn rejects_content_indexes_that_are_not_the_next_or_an_existing_block() {
    for bad in [
        vec![json!({ "type": "text_start", "contentIndex": 4294967000_u64 })],
        vec![json!({ "type": "text_start", "contentIndex": "__proto__" })],
        vec![
            json!({ "type": "text_start", "contentIndex": 0 }),
            json!({
                "type": "toolcall_end",
                "contentIndex": "__proto__",
                "toolCall": { "polluted": true }
            }),
        ],
        vec![json!({ "type": "text_delta", "contentIndex": 0, "delta": "x" })],
    ] {
        let mut events = vec![json!({ "type": "start" })];
        events.extend(bad);
        events.push(done());
        let gateway = Gateway::with_events(&events);
        let msg = complete(&gateway, model_request()).await.unwrap();
        assert_eq!(msg["stopReason"], "error");
        assert!(
            msg["errorMessage"]
                .as_str()
                .unwrap()
                .contains("Invalid contentIndex"),
            "{msg}"
        );
        assert!(msg["content"].as_array().unwrap().len() <= 1);
        assert!(msg["content"].get("polluted").is_none());
    }
}

#[tokio::test]
async fn errors_when_the_stream_ends_without_a_terminal_event() {
    let gateway = Gateway::with_events(&[
        json!({ "type": "start" }),
        json!({ "type": "text_start", "contentIndex": 0 }),
        json!({ "type": "text_delta", "contentIndex": 0, "delta": "partial" }),
    ]);
    let msg = complete(&gateway, model_request()).await.unwrap();
    assert_eq!(msg["stopReason"], "error");
    assert!(
        msg["errorMessage"]
            .as_str()
            .unwrap()
            .contains("stream ended without a terminal event")
    );
}

#[test]
fn is_registered_as_a_builtin_api_provider() {
    assert_eq!("pi-messages".parse::<Api>().unwrap(), Api::PiMessages);
}

#[test]
fn is_a_known_api_usable_on_models() {
    let req = model_request();
    let http = build_request(&req).unwrap();
    assert_eq!(http.body["model"], req.model["id"]);
}

// Additional coverage of final-value corrections and rewrite diagnostics.
#[tokio::test]
async fn preserves_redaction_signatures_and_corrected_content() {
    let mut end = done();
    end["rewrite"] = json!({ "source": "gateway", "count": 1 });
    let gateway = Gateway::with_events(&[
        json!({ "type": "start" }),
        json!({ "type": "thinking_start", "contentIndex": 0 }),
        json!({ "type": "thinking_delta", "contentIndex": 0, "delta": "provisional" }),
        json!({
            "type": "thinking_end",
            "contentIndex": 0,
            "content": "hidden",
            "contentSignature": "sig_1",
            "redacted": true
        }),
        json!({ "type": "text_start", "contentIndex": 1 }),
        json!({ "type": "text_delta", "contentIndex": 1, "delta": "old" }),
        json!({
            "type": "text_end",
            "contentIndex": 1,
            "content": "new",
            "contentSignature": "sig_2"
        }),
        end,
    ]);
    let msg = complete(&gateway, model_request()).await.unwrap();
    assert_eq!(
        msg["content"],
        json!([
            {
                "type": "thinking",
                "thinking": "hidden",
                "thinkingSignature": "sig_1",
                "redacted": true
            },
            { "type": "text", "text": "new", "textSignature": "sig_2" }
        ])
    );
    assert_eq!(msg["diagnostics"][0]["type"], "pi_messages_rewrite");
    assert_eq!(
        msg["diagnostics"][0]["details"],
        json!({ "source": "gateway", "count": 1 })
    );
}

#[tokio::test]
async fn server_aborted_terminal_preserves_reason_message_and_usage() {
    let gateway = Gateway::with_events(&[
        json!({ "type": "start" }),
        json!({
            "type": "error",
            "reason": "aborted",
            "usage": usage(),
            "errorMessage": "Request aborted"
        }),
    ]);
    let msg = complete(&gateway, model_request()).await.unwrap();
    assert_eq!(msg["stopReason"], "aborted");
    assert_eq!(msg["errorMessage"], "Request aborted");
    assert_eq!(msg["usage"], usage());
}
