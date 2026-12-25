//! Ported from packages/ai/test at earendil-works/pi v1.10.0. Tests are
//! grouped by upstream file. Each test runs against the native HTTP boundary.
mod common;
use common::*;
use lexora_pi_ai::{ProviderEvent, Request, StopReason, build_request, decode_bytes};
use serde_json::{Value, json};

fn req() -> Request {
    request("anthropic-messages")
}

fn start() -> Value {
    json!({
        "type": "message_start",
        "message": { "id": "msg_test", "usage": { "input_tokens": 12, "output_tokens": 0 } }
    })
}

fn stop(reason: &str) -> Value {
    json!({ "type": "message_delta", "delta": { "stop_reason": reason } })
}

fn end() -> Value {
    json!({ "type": "message_stop" })
}

fn block(i: u32, b: Value) -> Value {
    json!({ "type": "content_block_start", "index": i, "content_block": b })
}

fn delta(i: u32, d: Value) -> Value {
    json!({ "type": "content_block_delta", "index": i, "delta": d })
}

fn close(i: u32) -> Value {
    json!({ "type": "content_block_stop", "index": i })
}

fn model_tool() -> Value {
    json!({
        "role": "system",
        "content": "system",
        "toolsAdded": [{
            "name": "echo",
            "description": "echo",
            "parameters": { "type": "object", "properties": {} }
        }]
    })
}

// anthropic-sse-parsing.test.ts
#[tokio::test]
async fn preserves_content_from_content_block_start_events() {
    let bytes = sse(&[
        start(),
        block(0, json!({ "type": "text", "text": "Initial text" })),
        delta(0, json!({ "type": "text_delta", "text": " plus delta" })),
        close(0),
        block(
            1,
            json!({
                "type": "thinking",
                "thinking": "Initial thinking",
                "signature": "initial signature"
            }),
        ),
        delta(
            1,
            json!({ "type": "thinking_delta", "thinking": " plus delta" }),
        ),
        delta(
            1,
            json!({ "type": "signature_delta", "signature": " plus delta" }),
        ),
        close(1),
        stop("end_turn"),
        end(),
    ]);
    let m = replay(req(), bytes).await;
    assert_eq!(m["responseId"], "msg_test");
    assert_eq!(
        m["content"],
        json!([
            { "type": "text", "text": "Initial text plus delta" },
            {
                "type": "thinking",
                "thinking": "Initial thinking plus delta",
                "thinkingSignature": "initial signature plus delta"
            }
        ])
    );
}

#[tokio::test]
async fn preserves_refusal_stop_details_from_message_delta() {
    let mut refusal = stop("refusal");
    refusal["delta"]["stop_details"] = json!({ "explanation": "request declined" });
    let m = replay(req(), sse(&[start(), refusal, end()])).await;
    assert_eq!(m["rawStopReason"], "refusal");
    assert_eq!(m["stopReason"], "error");
    assert_eq!(m["errorMessage"], "request declined");
}

#[tokio::test]
async fn preserves_sensitive_stop_reasons_with_a_descriptive_error_message() {
    let m = replay(req(), sse(&[start(), stop("sensitive"), end()])).await;
    assert_eq!(m["rawStopReason"], "sensitive");
    assert_eq!(m["stopReason"], "error");
    assert_eq!(m["errorMessage"], "Provider stopped with: sensitive");
}

#[tokio::test]
async fn treats_message_delta_without_usage_as_a_no_op_for_usage_accumulation() {
    let m = replay(
        req(),
        sse(&[
            start(),
            block(0, json!({ "type": "text", "text": "Hello" })),
            close(0),
            stop("end_turn"),
            end(),
        ]),
    )
    .await;
    assert_eq!(m["content"][0]["text"], "Hello");
    assert_eq!(m["usage"]["totalTokens"], 12);
    assert_eq!(m["usage"]["input"], 12);
}

#[tokio::test]
async fn ignores_unknown_sse_events_after_message_stop() {
    let mut data = sse(&[start(), stop("end_turn"), end()]);
    data.extend_from_slice(b"event: done\ndata: [DONE]\n\nevent: proxy.stats\ndata: not json\n\n");
    let m = replay(req(), data).await;
    assert_eq!(m["stopReason"], "stop");
}

#[tokio::test]
async fn uses_the_total_reported_by_openrouter() {
    let mut r = req();
    r.model["baseUrl"] = "https://openrouter.ai/api".into();
    let mut d = stop("end_turn");
    d["usage"] = json!({
        "cost": 0.004,
        "is_byok": false,
        "cost_details": { "upstream_inference_cost": 0.003 }
    });
    let m = replay(r, sse(&[start(), d, end()])).await;
    assert_eq!(m["usage"]["cost"]["total"], 0.004);
    assert_eq!(m["usage"]["cost"]["totalFromProvider"], true);
}

#[tokio::test]
async fn uses_a_returned_fallback_model_for_cost_attribution() {
    let mut r = req();
    r.model["compat"] = json!({
        "allowedFallbackModels": [{
            "model": "fallback",
            "provider": r.model["provider"],
            "cost": { "input": 5, "output": 10 }
        }]
    });
    let mut initial = start();
    initial["message"]["model"] = "fallback".into();
    initial["message"]["usage"] = json!({ "input_tokens": 100, "output_tokens": 20 });
    let m = replay(r, sse(&[initial, stop("end_turn"), end()])).await;
    assert_eq!(m["responseModel"], "fallback");
    assert!((m["usage"]["cost"]["total"].as_f64().unwrap() - 0.0007).abs() < 1e-10);
}

#[tokio::test]
async fn fails_safely_when_anthropic_falls_back_after_output_begins() {
    let m = replay(
        req(),
        sse(&[
            start(),
            block(0, json!({ "type": "text", "text": "preserve" })),
            close(0),
            block(1, json!({ "type": "fallback" })),
            stop("end_turn"),
            end(),
        ]),
    )
    .await;
    assert_eq!(m["stopReason"], "error");
    assert_eq!(m["content"][0]["text"], "preserve");
    assert!(m["errorMessage"].as_str().unwrap().contains("fallback"));
}

#[tokio::test]
async fn uses_serving_model_input_transformations_from_the_final_stream_event() {
    let mut initial = start();
    initial["message"]["input_transformations"] = json!([{ "type": "old" }]);
    let mut d = stop("end_turn");
    d["input_transformations"] = json!([
        { "type": "new", "path": "messages.0", "reason": "changed" }
    ]);
    let m = replay(req(), sse(&[initial, d.clone(), end()])).await;
    assert_eq!(
        m["diagnostics"][0]["details"]["transformations"],
        d["input_transformations"]
    );
}

#[tokio::test]
async fn keeps_signed_thinking_replayable_when_a_proxy_relabels_the_model() {
    let mut initial = start();
    initial["message"]["model"] = "other".into();
    let m = replay(
        req(),
        sse(&[
            initial,
            block(
                0,
                json!({ "type": "thinking", "signature": "sig", "thinking": "plan" }),
            ),
            close(0),
            stop("end_turn"),
            end(),
        ]),
    )
    .await;
    assert_eq!(m["responseModel"], "other");
    let mut r = req();
    assert_eq!(m["model"], r.model["id"]);
    r.messages = vec![m].into();
    assert_eq!(
        build_request(&r).unwrap().body["messages"][0]["content"][0]["signature"],
        "sig"
    );
}

// anthropic-cache-write-1h-cost.test.ts
fn priced() -> Request {
    let mut r = req();
    r.model["cost"] = json!({ "input": 5, "cacheWrite": 6.25 });
    r
}

#[tokio::test]
async fn prices_the_1h_portion_at_twice_input_and_the_rest_at_the_5m_rate() {
    let mut initial = start();
    initial["message"]["usage"] = json!({
        "cache_creation_input_tokens": 1000000,
        "cache_creation": { "ephemeral_1h_input_tokens": 400000 }
    });
    let m = replay(priced(), sse(&[initial, stop("end_turn"), end()])).await;
    assert_eq!(m["usage"]["cacheWrite1h"], 400000);
    assert_eq!(m["usage"]["cost"]["cacheWrite"], 7.75);
}

#[tokio::test]
async fn prices_1h_cache_writes_reported_only_in_message_delta() {
    let mut d = stop("end_turn");
    d["usage"] = json!({
        "cache_creation_input_tokens": 6535,
        "cache_creation": { "ephemeral_1h_input_tokens": 6535 }
    });
    let m = replay(priced(), sse(&[start(), d, end()])).await;
    assert_eq!(m["usage"]["cacheWrite1h"], 6535);
    assert_eq!(m["usage"]["cost"]["cacheWrite"], 0.06535);
}

#[tokio::test]
async fn falls_back_to_5m_rate_when_no_breakdown_is_reported() {
    let mut initial = start();
    initial["message"]["usage"] = json!({ "cache_creation_input_tokens": 1000000 });
    let m = replay(priced(), sse(&[initial, stop("end_turn"), end()])).await;
    assert_eq!(m["usage"]["cacheWrite1h"], 0);
    assert_eq!(m["usage"]["cost"]["cacheWrite"], 6.25);
}

// anthropic-eager-tool-input-compat.test.ts
#[test]
fn sends_per_tool_eager_input_streaming_by_default() {
    let mut r = req();
    r.messages = vec![model_tool()].into();
    let request = build_request(&r).unwrap();
    assert_eq!(request.body["tools"][0]["eager_input_streaming"], true);
    assert!(!request.headers.contains_key("anthropic-beta"));
}

#[test]
fn uses_legacy_fine_grained_tool_streaming_beta_when_eager_input_disabled() {
    let mut r = req();
    r.messages = vec![model_tool()].into();
    r.model["compat"] = json!({ "supportsEagerToolInputStreaming": false });
    let request = build_request(&r).unwrap();
    assert!(
        request.body["tools"][0]
            .get("eager_input_streaming")
            .is_none()
    );
    assert_eq!(
        request.headers["anthropic-beta"],
        "fine-grained-tool-streaming-2025-05-14"
    );
}

#[test]
fn omits_legacy_fine_grained_beta_when_there_are_no_tools() {
    let mut r = req();
    r.model["compat"] = json!({ "supportsEagerToolInputStreaming": false });
    assert!(
        !build_request(&r)
            .unwrap()
            .headers
            .contains_key("anthropic-beta")
    );
}

// anthropic-force-adaptive-thinking.test.ts
fn thinking() -> Request {
    let mut r = req();
    r.model["reasoning"] = true.into();
    r.model["maxTokens"] = 32000.into();
    r.options["reasoning"] = "medium".into();
    r
}

#[test]
fn sends_legacy_thinking_payload_for_custom_model_ids_by_default() {
    let request = build_request(&thinking()).unwrap();
    assert_eq!(request.body["thinking"]["type"], "enabled");
    assert_eq!(request.body["thinking"]["budget_tokens"], 8192);
    assert!(request.body.get("output_config").is_none());
}

#[test]
fn sends_adaptive_payload_when_force_adaptive_thinking_is_true() {
    let mut r = thinking();
    r.model["compat"] = json!({ "forceAdaptiveThinking": true });
    let body = build_request(&r).unwrap().body;
    assert_eq!(body["thinking"]["type"], "adaptive");
    assert_eq!(body["output_config"]["effort"], "medium");
}

#[test]
fn preserves_disabled_thinking_when_reasoning_is_off() {
    let mut r = thinking();
    r.options["reasoning"] = "off".into();
    for flag in [true, false] {
        r.model["compat"] = json!({ "forceAdaptiveThinking": flag });
        let request = build_request(&r).unwrap();
        assert_eq!(request.body["thinking"]["type"], "disabled");
        assert!(!request.headers.contains_key("anthropic-beta"));
    }
}

// anthropic-temperature-compat.test.ts
#[test]
fn omits_temperature_for_custom_models_with_support_disabled() {
    let mut r = req();
    r.options["temperature"] = 0.4.into();
    r.model["compat"] = json!({ "supportsTemperature": false });
    assert!(build_request(&r).unwrap().body.get("temperature").is_none());
}

// anthropic-empty-thinking-signature-compat.test.ts
fn replay_block(text: &str, signature: &str, allow: bool) -> Value {
    let mut r = req();
    r.model["compat"] = json!({ "allowEmptySignature": allow });
    r.messages = vec![json!({
        "role": "assistant",
        "model": r.model["id"],
        "provider": r.model["provider"],
        "api": r.model["api"],
        "content": [{ "type": "thinking", "thinking": text, "thinkingSignature": signature }]
    })]
    .into();
    build_request(&r).unwrap().body["messages"][0]["content"][0].clone()
}

#[test]
fn converts_empty_signature_thinking_to_text_by_default() {
    assert_eq!(
        replay_block("think", "", false),
        json!({ "type": "text", "text": "think" })
    );
}

#[test]
fn preserves_empty_thinking_text_when_signature_is_present() {
    assert_eq!(
        replay_block("", "sig", false),
        json!({ "type": "thinking", "thinking": "", "signature": "sig" })
    );
}

#[test]
fn preserves_empty_signature_when_allowed() {
    assert_eq!(
        replay_block("think", "", true),
        json!({ "type": "thinking", "thinking": "think", "signature": "" })
    );
}

// Additional Lexora wire regressions.
#[test]
fn preserves_affinity_and_explicit_header_precedence() {
    let mut r = req();
    r.options["sessionId"] = "one".into();
    let request = build_request(&r).unwrap();
    assert_eq!(request.headers["x-session-affinity"], "one");
    assert_eq!(request.headers["x-api-key"], "test-key");
    r.options["headers"] = json!({ "X-Session-Affinity": "two" });
    assert_eq!(
        build_request(&r).unwrap().headers["x-session-affinity"],
        "two"
    );
}

#[test]
fn sparse_interleaved_tool_indices_are_compact_and_utf8_survives_byte_splits() {
    let data = sse(&[
        start(),
        block(
            12,
            json!({ "type": "tool_use", "id": "a", "name": "echo", "input": {} }),
        ),
        block(14, json!({ "type": "text" })),
        delta(
            12,
            json!({ "type": "input_json_delta", "partial_json": "{\"key\":" }),
        ),
        delta(14, json!({ "type": "text_delta", "text": "文" })),
        close(14),
        delta(
            12,
            json!({ "type": "input_json_delta", "partial_json": "\"中文\"}" }),
        ),
        close(12),
        stop("tool_use"),
        end(),
    ]);
    let events = decode_bytes(&req(), data.chunks(1));
    assert!(events.iter().any(|e| matches!(
        e,
        ProviderEvent::TextDelta { content_index: 1, delta } if delta == "文"
    )));
    assert!(events.iter().any(|e| matches!(
        e,
        ProviderEvent::ToolCallEnd { content_index: 0, tool_call }
            if tool_call["arguments"]["key"] == "中文"
    )));
    assert!(matches!(
        events.last(),
        Some(ProviderEvent::Finish {
            reason: StopReason::ToolUse,
            ..
        })
    ));
}

#[tokio::test]
async fn a_stop_reason_does_not_replace_message_stop() {
    let m = replay(req(), sse(&[start(), stop("tool_use")])).await;
    assert_eq!(m["stopReason"], "error");
    assert!(m["errorMessage"].as_str().unwrap().contains("message_stop"));
}
