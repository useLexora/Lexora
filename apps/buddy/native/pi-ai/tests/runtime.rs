//! Transport-independent request lifecycle. Every response is a local stream
//! of Bytes. Pending reads and retries are polled explicitly before cancellation.
mod common;
use async_trait::async_trait;
use bytes::Bytes;
use common::{request, sse};
use futures::{StreamExt, stream as streams};
use lexora_agent_core::callback;
use lexora_pi_ai::{
    HttpRequest, HttpResponse, ProviderEvent as Event, Request, StopReason, Transport,
    build_request, complete, provider, stream,
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    future::pending,
    pin::pin,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

enum Action {
    Reply(HttpResponse),
    NoHeaders,
    Disconnect,
    Cancel,
}

struct Server {
    requests: Mutex<Vec<HttpRequest>>,
    actions: Mutex<VecDeque<Action>>,
}

impl Server {
    fn new(actions: impl IntoIterator<Item = Action>) -> Self {
        Self {
            requests: Mutex::default(),
            actions: Mutex::new(actions.into_iter().collect()),
        }
    }

    fn attempts(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

#[async_trait]
impl Transport for Server {
    async fn post(
        &self,
        request: HttpRequest,
        signal: CancellationToken,
    ) -> Result<HttpResponse, String> {
        assert!(!signal.is_cancelled());
        self.requests.lock().unwrap().push(request);
        let action = self
            .actions
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected HTTP request");
        match action {
            Action::Reply(response) => Ok(response),
            Action::NoHeaders => pending().await,
            Action::Disconnect => Err("Connection error.".into()),
            Action::Cancel => {
                signal.cancel();
                Ok(failed(429, &[("retry-after-ms", "0")], "rate_limited"))
            }
        }
    }
}

fn req() -> Request {
    let mut r = request("openai-responses");
    r.model["baseUrl"] = "https://api.invalid/v1".into();
    r
}

fn body(stream: impl futures::Stream<Item = Result<Bytes, String>> + Send + 'static) -> Action {
    Action::Reply(HttpResponse {
        status: 200,
        headers: Default::default(),
        body: stream.boxed(),
    })
}

fn terminal() -> Value {
    json!({ "type": "response.completed", "response": { "status": "completed", "id": "rsp" } })
}

fn ok() -> Action {
    body(streams::iter([Ok(sse(&[terminal()]).into())]))
}

fn failed(status: u16, headers: &[(&str, &str)], code: &str) -> HttpResponse {
    let data = json!({ "error": { "message": "Provider error", "code": code } }).to_string();
    HttpResponse {
        status,
        headers: headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        body: streams::iter([Ok(data.into())]).boxed(),
    }
}

fn failure(status: u16, headers: &[(&str, &str)]) -> Action {
    Action::Reply(failed(status, headers, "temporary"))
}

fn record_heads(req: &mut Request) -> Arc<Mutex<Vec<Value>>> {
    let heads = Arc::new(Mutex::new(Vec::new()));
    let observed = heads.clone();
    req.on_response = Some(callback(move |(response, model): (Value, Value)| {
        assert_eq!(model["id"], "test-model");
        observed.lock().unwrap().push(response);
        async { Ok(()) }
    }));
    heads
}

// Ported from Pi 1.10.0 packages/ai/test/provider-retry.test.ts.
#[tokio::test]
async fn retries_retryable_provider_errors() {
    for status in [408, 409, 429, 500, 503] {
        let server = Server::new([failure(status, &[("retry-after-ms", "1")]), ok()]);
        let mut req = req();
        req.options["maxRetries"] = 1.into();
        let msg = complete(&server, req).await.unwrap();
        assert_eq!(msg["responseId"], "rsp");
        assert_eq!(server.attempts(), 2);
    }
}

#[tokio::test]
async fn does_not_retry_errors_the_provider_marks_as_non_retryable() {
    let server = Server::new([failure(
        429,
        &[("x-should-retry", "false"), ("retry-after-ms", "0")],
    )]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    assert!(complete(&server, req).await.unwrap_err().contains("429"));
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn does_not_retry_statuses_listed_in_no_retry_statuses() {
    let server = Server::new([failure(504, &[("retry-after-ms", "0")])]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    req.options["noRetryStatuses"] = json!([504]);
    assert!(complete(&server, req).await.unwrap_err().contains("504"));
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn rejects_a_provider_requested_retry_delay_above_the_limit() {
    let server = Server::new([failure(429, &[("retry-after", "277403")])]);
    let mut req = req();
    req.options["maxRetries"] = 1.into();
    req.options["maxRetryDelayMs"] = 1000.into();
    let error = timeout(Duration::from_secs(2), complete(&server, req))
        .await
        .unwrap()
        .unwrap_err();
    assert!(
        error.contains("Server requested 277403s retry delay (max: 1s)"),
        "{error}"
    );
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn allows_disabling_the_provider_requested_retry_delay_cap() {
    let server = Server::new([failure(429, &[("retry-after", "61")])]);
    let mut req = req();
    req.options["maxRetries"] = 1.into();
    req.options["maxRetryDelayMs"] = 0.into();
    // A 61 s delay would fail immediately at the default 60 s cap.
    let mut reply = pin!(complete(&server, req));
    assert!(futures::poll!(reply.as_mut()).is_pending());
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn aborts_a_provider_requested_retry_delay() {
    let server = Server::new([failure(429, &[("retry-after", "30")])]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    let signal = req.signal.clone();
    let mut reply = pin!(complete(&server, req));
    assert!(futures::poll!(reply.as_mut()).is_pending());
    signal.cancel();
    assert_eq!(
        timeout(Duration::from_secs(2), reply)
            .await
            .unwrap()
            .unwrap_err(),
        "Request aborted"
    );
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn reports_each_failed_attempts_status_and_headers_before_retrying() {
    let h = [("retry-after-ms", "0")];
    let server = Server::new([failure(429, &h), failure(503, &h), ok()]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    let heads = record_heads(&mut req);
    let msg = complete(&server, req).await.unwrap();
    assert_eq!(msg["stopReason"], "stop");
    assert_eq!(
        *heads.lock().unwrap(),
        [
            json!({ "status": 429, "headers": { "retry-after-ms": "0" } }),
            json!({ "status": 503, "headers": { "retry-after-ms": "0" } }),
            json!({ "status": 200, "headers": {} }),
        ]
    );
}

#[tokio::test]
async fn reports_the_final_non_retryable_failure() {
    let server = Server::new([failure(400, &[("x-request-id", "req-1")])]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    let heads = record_heads(&mut req);
    assert!(complete(&server, req).await.unwrap_err().contains("400"));
    assert_eq!(
        *heads.lock().unwrap(),
        [json!({ "status": 400, "headers": { "x-request-id": "req-1" } })]
    );
}

#[tokio::test]
async fn does_not_report_failures_without_an_http_status() {
    let server = Server::new([Action::Disconnect]);
    let mut req = req();
    let heads = record_heads(&mut req);
    assert_eq!(
        complete(&server, req).await.unwrap_err(),
        "Connection error."
    );
    assert!(heads.lock().unwrap().is_empty());
}

#[tokio::test]
async fn fails_the_request_with_the_callbacks_error_when_the_callback_throws() {
    let server = Server::new([failure(429, &[("retry-after-ms", "0")])]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    req.on_response = Some(callback(|_| async { Err("callback failed".into()) }));
    assert_eq!(complete(&server, req).await.unwrap_err(), "callback failed");
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn does_not_report_a_failure_after_the_request_was_aborted() {
    let server = Server::new([Action::Cancel]);
    let mut req = req();
    let heads = record_heads(&mut req);
    assert_eq!(complete(&server, req).await.unwrap_err(), "Request aborted");
    assert!(heads.lock().unwrap().is_empty());
}

// Lexora request policy and end-to-end stream behavior.
#[tokio::test]
async fn insufficient_quota_is_not_retried_even_on_a_retryable_status() {
    let server = Server::new([Action::Reply(failed(
        429,
        &[("retry-after-ms", "0")],
        "insufficient_quota",
    ))]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    assert!(
        complete(&server, req)
            .await
            .unwrap_err()
            .contains("insufficient_quota")
    );
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn never_replays_a_successful_body_when_the_stream_fails() {
    let server = Server::new([body(streams::iter([
        Ok(sse(&[json!({ "type": "response.created", "response": { "id": "rsp" } })]).into()),
        Err("connection reset".into()),
    ]))]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    let msg = complete(&server, req).await.unwrap();
    assert_eq!(msg["responseId"], "rsp");
    assert_eq!(msg["stopReason"], "error");
    assert_eq!(msg["errorMessage"], "connection reset");
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn payload_hook_runs_once_and_streaming_stays_enabled_across_retries() {
    let server = Server::new([
        failure(400, &[("x-should-retry", "true"), ("retry-after-ms", "0")]),
        ok(),
    ]);
    let mut req = req();
    req.options["maxRetries"] = 1.into();
    let calls = Arc::new(Mutex::new(0));
    let count = calls.clone();
    req.on_payload = Some(callback(move |(payload, model): (Value, Value)| {
        assert_eq!(payload["model"], model["id"]);
        assert_eq!(payload["input"][0]["role"], "user");
        *count.lock().unwrap() += 1;
        async { Ok(json!({ "stream": false, "custom": "data" })) }
    }));
    assert_eq!(complete(&server, req).await.unwrap()["stopReason"], "stop");
    assert_eq!(*calls.lock().unwrap(), 1);
    let requests = server.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    for request in &*requests {
        assert_eq!(request.body, json!({ "stream": true, "custom": "data" }));
        assert_eq!(request.url, "https://api.invalid/v1/responses");
    }
}

#[tokio::test]
async fn payload_hook_can_keep_the_request_or_reject_before_post() {
    let server = Server::new([ok()]);
    let mut unchanged = req();
    unchanged.on_payload = Some(callback(|_| async { Ok(Value::Null) }));
    let expected = build_request(&unchanged).unwrap().body;
    complete(&server, unchanged).await.unwrap();
    assert_eq!(server.requests.lock().unwrap()[0].body, expected);
    let mut invalid = req();
    invalid.on_payload = Some(callback(|_| async { Ok(json!(["unexpected"])) }));
    assert!(
        complete(&server, invalid)
            .await
            .unwrap_err()
            .contains("payload hook")
    );
    let mut rejected = req();
    rejected.on_payload = Some(callback(|_| async { Err("rejected payload".into()) }));
    assert_eq!(
        complete(&server, rejected).await.unwrap_err(),
        "rejected payload"
    );
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn raw_hook_finishes_before_emitting_the_corresponding_delta() {
    let frames = [
        json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": { "type": "message", "id": "msg" }
        }),
        json!({
            "type": "response.output_text.delta",
            "output_index": 0,
            "delta": "ok",
            "wireOnly": 42
        }),
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": { "type": "message", "id": "msg" }
        }),
        terminal(),
    ];
    let server = Arc::new(Server::new([body(streams::iter([
        Ok(sse(&frames).into()),
    ]))]));
    let mut req = req();
    let raw = Arc::new(Mutex::new(vec![]));
    let seen = raw.clone();
    req.on_provider_stream_event = Some(callback(move |(event, _): (Value, Value)| {
        let seen = seen.clone();
        async move {
            tokio::task::yield_now().await;
            seen.lock().unwrap().push(event);
            Ok(())
        }
    }));
    let mut events = provider(server)(req).await.unwrap();
    assert!(matches!(events.next().await, Some(Event::Start { .. })));
    assert!(raw.lock().unwrap().is_empty());
    assert!(matches!(
        events.next().await,
        Some(Event::TextStart { content_index: 0 })
    ));
    assert_eq!(raw.lock().unwrap().len(), 1);
    assert!(matches!(
        events.next().await,
        Some(Event::TextDelta { content_index: 0, delta }) if delta == "ok"
    ));
    assert_eq!(*raw.lock().unwrap(), frames[..2]);
    let remaining: Vec<_> = events.collect().await;
    assert!(matches!(
        remaining.last(),
        Some(Event::Finish {
            reason: StopReason::Stop,
            ..
        })
    ));
    assert_eq!(*raw.lock().unwrap(), frames);
}

#[tokio::test]
async fn failing_raw_hook_discards_queued_terminal_success() {
    let server = Server::new([ok()]);
    let mut req = req();
    req.on_provider_stream_event = Some(callback(|_| async { Err("raw hook failed".into()) }));
    let msg = complete(&server, req).await.unwrap();
    assert_eq!(msg["errorMessage"], "raw hook failed");
    assert_eq!(msg["stopReason"], "error");
    assert!(msg.get("responseId").is_none());
}

#[tokio::test]
async fn abort_interrupts_both_a_pending_connection_and_a_pending_body() {
    let server = Server::new([Action::NoHeaders, body(streams::pending())]);
    let connection = req();
    let signal = connection.signal.clone();
    let mut opening = pin!(complete(&server, connection));
    assert!(futures::poll!(opening.as_mut()).is_pending());
    signal.cancel();
    assert_eq!(
        timeout(Duration::from_secs(2), opening)
            .await
            .unwrap()
            .unwrap_err(),
        "Request aborted"
    );

    let reading = req();
    let signal = reading.signal.clone();
    let mut events = stream(&server, reading).await.unwrap();
    assert!(matches!(events.next().await, Some(Event::Start { .. })));
    let mut read = pin!(events.next());
    assert!(futures::poll!(read.as_mut()).is_pending());
    signal.cancel();
    assert!(matches!(
        timeout(Duration::from_secs(2), read).await.unwrap(),
        Some(Event::Finish {
            reason: StopReason::Aborted,
            ..
        })
    ));
    assert!(events.next().await.is_none());
    assert_eq!(server.attempts(), 2);
}

#[tokio::test]
async fn cancellation_interrupts_pending_raw_callback_without_emitting_queued_events() {
    let server = Server::new([ok()]);
    let mut req = req();
    let signal = req.signal.clone();
    req.on_provider_stream_event = Some(callback(|_| pending()));
    let mut events = stream(&server, req).await.unwrap();
    assert!(matches!(events.next().await, Some(Event::Start { .. })));
    let mut waiting = pin!(events.next());
    assert!(futures::poll!(waiting.as_mut()).is_pending());
    signal.cancel();
    assert!(matches!(
        timeout(Duration::from_secs(2), waiting).await.unwrap(),
        Some(Event::Finish {
            reason: StopReason::Aborted,
            ..
        })
    ));
    assert!(events.next().await.is_none());
}

#[tokio::test]
async fn pre_cancelled_request_never_opens_the_transport() {
    let server = Server::new([]);
    let req = req();
    req.signal.cancel();
    assert_eq!(complete(&server, req).await.unwrap_err(), "Request aborted");
    assert_eq!(server.attempts(), 0);
}

#[tokio::test]
async fn timeout_before_response_headers_stops_the_request() {
    let server = Server::new([Action::NoHeaders]);
    let mut req = req();
    req.options["progressTimeoutMs"] = 10.into();
    let error = timeout(Duration::from_secs(2), complete(&server, req))
        .await
        .unwrap()
        .unwrap_err();
    assert!(
        error.contains("timed out") || error.contains("timeout"),
        "{error}"
    );
    assert_eq!(server.attempts(), 1);
}

#[tokio::test]
async fn pending_body_empty_chunks_and_keepalives_do_not_count_as_model_progress() {
    for action in [
        body(streams::pending()),
        body(streams::repeat(Ok(Bytes::new()))),
        body(streams::unfold((), |()| async {
            tokio::task::yield_now().await;
            Some((Ok(Bytes::from_static(b": heartbeat\n\n")), ()))
        })),
    ] {
        let server = Server::new([action]);
        let mut req = req();
        req.options["progressTimeoutMs"] = 20.into();
        let msg = timeout(Duration::from_secs(2), complete(&server, req))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg["stopReason"], "error");
        assert!(
            msg["errorMessage"]
                .as_str()
                .unwrap()
                .contains("no model progress")
        );
        assert_eq!(server.attempts(), 1);
    }
}

#[tokio::test]
async fn terminal_sse_closes_the_stream_even_if_the_body_stays_open() {
    let bytes = sse(&[terminal()]);
    let server = Server::new([body(
        streams::iter([Ok(Bytes::from(bytes))]).chain(streams::pending()),
    )]);
    let msg = timeout(Duration::from_secs(2), complete(&server, req()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(msg["stopReason"], "stop");
    assert_eq!(msg["responseId"], "rsp");
}

#[tokio::test]
async fn malformed_stream_is_never_retried() {
    let server = Server::new([body(streams::iter([Ok(Bytes::from_static(
        b"data: {invalid}\n\n",
    ))]))]);
    let mut req = req();
    req.options["maxRetries"] = 2.into();
    let msg = complete(&server, req).await.unwrap();
    assert_eq!(msg["stopReason"], "error");
    assert_eq!(server.attempts(), 1);
}

#[test]
fn request_debug_shows_only_host_without_path_query_headers_or_prompt() {
    let mut http = HttpRequest::new(
        "https://model.invalid/private-path?token=query-secret",
        json!({ "input": "private-prompt" }),
    );
    http.headers
        .insert("authorization".into(), "Bearer private-key".into());
    for rendered in [format!("{http:?}"), format!("{http:#?}")] {
        assert!(rendered.contains("model.invalid"));
        for hidden in [
            "private-path",
            "query-secret",
            "private-prompt",
            "private-key",
            "authorization",
        ] {
            assert!(!rendered.contains(hidden));
        }
    }
}

#[test]
fn validates_endpoint_and_headers_before_dispatch() {
    for url in [
        "file:///tmp/input",
        "https://user:secret@host.invalid/v1",
        "https://host.invalid/#fragment",
    ] {
        let mut req = req();
        req.model["baseUrl"] = url.into();
        assert!(build_request(&req).is_err());
    }
    for headers in [
        json!({ "X-Bad": "line\nbreak" }),
        json!({ "Invalid Name": "value" }),
        json!({ "x-value": 42 }),
        json!({ "HoSt": "other.invalid" }),
        json!({ "transfer-encoding": "chunked" }),
        json!({ "Content-Length": "0" }),
        json!({ "connection": "keep-alive" }),
    ] {
        let mut req = req();
        req.options["headers"] = headers;
        assert!(build_request(&req).is_err());
    }
    let mut req = req();
    req.model["headers"] = json!({ "X-Overwrite": "default", "X-Remove": "default" });
    req.options["headers"] = json!({ "x-OVERWRITE": "caller", "x-remove": null });
    let headers = build_request(&req).unwrap().headers;
    assert_eq!(headers["x-overwrite"], "caller");
    assert!(!headers.contains_key("x-remove"));
}

#[tokio::test]
async fn offline_eof_flushes_unterminated_sse_before_provider_finalization() {
    let req = request("google-generative-ai");
    let payload = json!({
        "candidates": [{
            "content": { "role": "model", "parts": [{ "text": "done" }] },
            "finishReason": "STOP"
        }]
    });
    for suffix in ["", "\n", "\r", "\r\n", "\n\n"] {
        let wire = format!("data: {payload}{suffix}");
        let offline = common::replay(req.clone(), wire.into_bytes()).await;
        assert_eq!(offline["stopReason"], "stop", "{offline}");
        assert_eq!(offline["content"][0]["text"], "done");
    }
}

#[tokio::test]
async fn offline_eof_reports_provider_error_for_unterminated_non_terminal_frame() {
    let bytes = br#"data: {"type":"response.created","response":{"id":"early"}}"#.to_vec();
    let msg = common::replay(req(), bytes).await;
    assert_eq!(msg["responseId"], "early");
    assert!(
        msg["errorMessage"]
            .as_str()
            .unwrap()
            .contains("before a terminal response event")
    );
}

#[test]
fn cancelled_offline_request_without_chunks_still_aborts() {
    let req = req();
    req.signal.cancel();
    let frames = lexora_pi_ai::decode_bytes(&req, std::iter::empty::<&[u8]>());
    assert!(matches!(
        frames.last(),
        Some(Event::Finish {
            reason: StopReason::Aborted,
            ..
        })
    ));
}
