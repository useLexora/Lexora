//! Offline ports of the Mistral tests in earendil-works/pi v1.10.0 packages/ai/test.
//! Assertions target the serialized HTTP body and real byte decoder.
mod common;
use common::*;
use lexora_agent_core::{ProviderEvent, Request, StopReason};
use lexora_pi_ai::{build_request, decode_bytes};
use serde_json::{Value, json};

const API: &str = "mistral-conversations";

fn frame(delta: Value, reason: &str) -> Value {
    json!({
        "id": "response-1",
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": if reason.is_empty() { Value::Null } else { reason.into() }
        }]
    })
}

// mistral-http-transport.test.ts — serializes SDK-style payloads to the Mistral wire format.
#[test]
fn wire_fields_and_images_use_native_chat_completion_names() {
    let mut req = request(API);
    req.model["input"] = json!(["text", "image"]);
    req.messages = vec![
        json!({ "role": "system", "content": "Be precise" }),
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "describe" },
                { "type": "image", "mimeType": "image/png", "data": "aGVsbG8=" }
            ]
        }),
    ]
    .into();
    req.options = json!({
        "apiKey": "secret",
        "maxTokens": 123,
        "sessionId": "session-1",
        "promptMode": "reasoning",
        "reasoningEffort": "high",
        "headers": { "x-custom": "value" },
        "toolChoice": { "type": "function", "function": { "name": "lookup" } },
        "topP": 0.9,
        "randomSeed": 42,
        "responseFormat": {
            "type": "json_schema",
            "jsonSchema": {
                "name": "result",
                "schemaDefinition": {
                    "type": "object",
                    "properties": { "maxTokens": { "type": "number" } }
                }
            }
        },
        "presencePenalty": 0.1,
        "frequencyPenalty": 0.2,
        "parallelToolCalls": true,
        "safePrompt": true
    });
    let http = build_request(&req).unwrap();
    assert_eq!(http.url, "https://api.mistral.ai/v1/chat/completions");
    assert_eq!(http.headers["authorization"], "Bearer secret");
    assert_eq!(http.headers["accept"], "text/event-stream");
    assert_eq!(http.headers["x-affinity"], "session-1");
    assert_eq!(http.headers["x-custom"], "value");
    let body = http.body;
    assert_eq!(body["max_tokens"], 123);
    assert_eq!(body["reasoning_effort"], "high");
    assert_eq!(body["prompt_mode"], "reasoning");
    assert_eq!(body["tool_choice"]["function"]["name"], "lookup");
    assert_eq!(body["prompt_cache_key"], "session-1");
    assert_eq!(body["top_p"], 0.9);
    assert_eq!(body["random_seed"], 42);
    assert_eq!(body["presence_penalty"], 0.1);
    assert_eq!(body["frequency_penalty"], 0.2);
    assert_eq!(body["parallel_tool_calls"], true);
    assert_eq!(body["safe_prompt"], true);
    assert_eq!(
        body["response_format"]["json_schema"]["schema"]["properties"]["maxTokens"]["type"],
        "number"
    );
    assert!(body.get("maxTokens").is_none());
    assert_eq!(
        body["messages"],
        json!([
            { "role": "system", "content": "Be precise" },
            {
                "role": "user",
                "content": [
                    { "type": "text", "text": "describe" },
                    { "type": "image_url", "image_url": "data:image/png;base64,aGVsbG8=" }
                ]
            }
        ])
    );
}

#[test]
fn case_insensitive_header_overrides_can_remove_affinity() {
    let mut req = request(API);
    req.model["headers"] = json!({ "Authorization": "Bearer old", "X-Affinity": "model-affinity" });
    req.options["sessionId"] = "automatic".into();
    req.options["headers"] =
        json!({ "authorization": null, "x-affinity": null, "User-Agent": "custom-agent" });
    let wire = build_request(&req).unwrap();
    assert!(!wire.headers.contains_key("authorization"));
    assert!(!wire.headers.contains_key("x-affinity"));
    assert_eq!(wire.headers["user-agent"], "custom-agent");
}

#[test]
fn assistant_thinking_tools_and_images_are_replayed() {
    let mut req = request(API);
    req.model["input"] = json!(["text", "image"]);
    req.messages = vec![
        json!({
            "role": "assistant",
            "api": API,
            "provider": req.model["provider"],
            "model": req.model["id"],
            "content": [
                { "type": "thinking", "thinking": "reason" },
                { "type": "text", "text": "answer" },
                {
                    "type": "toolCall",
                    "id": "abc123456",
                    "name": "lookup",
                    "arguments": { "query": "pi" }
                }
            ]
        }),
        json!({
            "role": "toolResult",
            "toolCallId": "abc123456",
            "toolName": "lookup",
            "content": [
                { "type": "text", "text": "found" },
                { "type": "image", "data": "aGVsbG8=", "mimeType": "image/png" }
            ]
        }),
    ]
    .into();
    let wire = build_request(&req).unwrap();
    assert_eq!(
        wire.body["messages"],
        json!([
            {
                "role": "assistant",
                "prefix": false,
                "content": [
                    { "type": "thinking", "thinking": [{ "type": "text", "text": "reason" }] },
                    { "type": "text", "text": "answer" }
                ],
                "tool_calls": [{
                    "id": "abc123456",
                    "type": "function",
                    "function": { "name": "lookup", "arguments": r#"{"query":"pi"}"# },
                    "index": 0
                }]
            },
            {
                "role": "tool",
                "tool_call_id": "abc123456",
                "name": "lookup",
                "content": [
                    { "type": "text", "text": "found" },
                    { "type": "image_url", "image_url": "data:image/png;base64,aGVsbG8=" }
                ]
            }
        ])
    );
}

fn thought(text: &str) -> Value {
    json!({ "type": "thinking", "thinking": [{ "type": "text", "text": text }] })
}

fn call(index: usize, id: &str, name: &str, args: &str) -> Value {
    json!({ "index": index, "id": id, "function": { "name": name, "arguments": args } })
}

#[tokio::test]
async fn native_thinking_text_fragmented_tool_calls_and_cached_usage() {
    let mut final_chunk = frame(
        json!({ "tool_calls": [call(0, "", "", r#""pi"}"#)] }),
        "tool_calls",
    );
    final_chunk["usage"] = json!({
        "prompt_tokens": 10,
        "completion_tokens": 4,
        "total_tokens": 14,
        "prompt_tokens_details": { "cached_tokens": 3 }
    });
    let bytes = sse(&[
        frame(json!({ "content": [thought("reason")] }), ""),
        frame(
            json!({ "content": [{ "type": "text", "text": "answer" }] }),
            "",
        ),
        frame(
            json!({ "tool_calls": [call(0, "abc123456", "lookup", r#"{"query":"#)] }),
            "",
        ),
        final_chunk,
    ]);
    let reply = replay(request(API), bytes).await;
    assert_eq!(reply["stopReason"], "toolUse");
    assert_eq!(reply["rawStopReason"], "tool_calls");
    assert_eq!(reply["responseId"], "response-1");
    assert_eq!(
        reply["content"],
        json!([
            { "type": "thinking", "thinking": "reason" },
            { "type": "text", "text": "answer" },
            {
                "type": "toolCall",
                "id": "abc123456",
                "name": "lookup",
                "arguments": { "query": "pi" }
            }
        ])
    );
    assert_eq!(reply["usage"]["input"], 7);
    assert_eq!(reply["usage"]["cacheRead"], 3);
    assert_eq!(reply["usage"]["totalTokens"], 14);
}

#[tokio::test]
async fn ignores_empty_content_deltas_including_those_between_thoughts() {
    let bytes = sse(&[
        frame(json!({ "content": "" }), ""),
        frame(json!({ "content": [thought("first part,")] }), ""),
        frame(json!({ "content": "" }), ""),
        frame(json!({ "content": [{ "type": "text", "text": "" }] }), ""),
        frame(
            json!({
                "content": [thought(" second part."), { "type": "text", "text": "Reading." }]
            }),
            "",
        ),
        frame(
            json!({ "content": "", "tool_calls": [call(0, "abc123456", "read", "")] }),
            "",
        ),
        frame(
            json!({ "content": "", "tool_calls": [call(0, "", "", r#"{"path":"#)] }),
            "",
        ),
        frame(
            json!({ "content": "", "tool_calls": [call(0, "", "", r#""a.txt"}"#)] }),
            "",
        ),
        frame(json!({ "content": "" }), "tool_calls"),
    ]);
    let reply = replay(request(API), bytes).await;
    assert_eq!(
        reply["content"],
        json!([
            { "type": "thinking", "thinking": "first part, second part." },
            { "type": "text", "text": "Reading." },
            {
                "type": "toolCall",
                "id": "abc123456",
                "name": "read",
                "arguments": { "path": "a.txt" }
            }
        ])
    );
}

#[test]
fn split_utf8_and_done_across_transport_chunks() {
    let mut bytes = sse(&[frame(json!({ "content": "你好🦀" }), "stop")]);
    bytes.extend_from_slice(b"data: [DONE]\r\n\r\n");
    let events = decode_bytes(&request(API), bytes.chunks(1));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, ProviderEvent::TextDelta { delta, .. } if delta == "你好🦀"))
    );
    assert!(matches!(
        events.last(),
        Some(ProviderEvent::Finish {
            reason: StopReason::Stop,
            ..
        })
    ));
}

// mistral-raw-stop-reason.test.ts — successful, error, and unknown stops.
#[tokio::test]
async fn preserves_known_raw_stop_reasons() {
    for (raw, normalized) in [
        ("stop", "stop"),
        ("length", "length"),
        ("model_length", "length"),
    ] {
        let msg = replay(
            request(API),
            sse(&[frame(json!({ "content": "hello" }), raw)]),
        )
        .await;
        assert_eq!(msg["stopReason"], normalized);
        assert_eq!(msg["rawStopReason"], raw);
    }
}

#[tokio::test]
async fn unknown_and_provider_error_stops_do_not_succeed() {
    for raw in ["error", "content_filter", "new_reason"] {
        let msg = replay(
            request(API),
            sse(&[frame(json!({ "content": "partial" }), raw)]),
        )
        .await;
        assert_eq!(msg["stopReason"], "error");
        assert_eq!(msg["rawStopReason"], raw);
        assert_eq!(msg["errorMessage"], format!("Provider stopped with: {raw}"));
    }
}

// mistral-reasoning-mode.test.ts — prompt_mode, reasoning_effort and prompt cache.
fn reasoning(model: &str, capable: bool, map: Value, level: &str) -> Value {
    let mut req = request(API);
    req.model["id"] = model.into();
    req.model["reasoning"] = capable.into();
    req.model["thinkingLevelMap"] = map;
    if !level.is_empty() {
        req.options["reasoning"] = level.into();
    }
    build_request(&req).unwrap().body
}

#[test]
fn magistral_uses_prompt_mode_only_for_enabled_reasoning() {
    for (capable, level, enabled) in [
        (true, "medium", true),
        (true, "", false),
        (false, "medium", false),
    ] {
        let wire = reasoning("magistral-medium-latest", capable, Value::Null, level);
        assert_eq!(wire["prompt_mode"] == "reasoning", enabled);
        assert!(wire.get("reasoning_effort").is_none());
    }
}

#[test]
fn medium_small_and_glm_map_or_clamp_levels() {
    for id in ["mistral-small-2603", "mistral-medium-latest", "zai-glm-5-2"] {
        let map = json!({
            "off": "none",
            "minimal": null,
            "low": null,
            "medium": null,
            "high": "high",
            "max": "max"
        });
        for (requested, wire) in [
            ("", "none"),
            ("high", "high"),
            ("low", "high"),
            ("max", "max"),
        ] {
            let body = reasoning(id, true, map.clone(), requested);
            assert_eq!(body["reasoning_effort"], wire);
            assert!(body.get("prompt_mode").is_none());
        }
    }
}

#[test]
fn glm_53_preserves_low_high_and_max_and_maps_medium_to_high() {
    let map = json!({ "off": "none", "low": "low", "medium": null, "high": "high", "max": "max" });
    for (requested, wire) in [
        ("low", "low"),
        ("medium", "high"),
        ("high", "high"),
        ("max", "max"),
    ] {
        assert_eq!(
            reasoning("zai-glm-5-3", true, map.clone(), requested)["reasoning_effort"],
            wire
        );
    }
}

#[test]
fn cache_retention_controls_both_affinity_and_prompt_cache_key() {
    for retention in ["none", "short", "long"] {
        let mut req = request(API);
        req.options["sessionId"] = "session-123".into();
        req.options["cacheRetention"] = retention.into();
        let wire = build_request(&req).unwrap();
        assert_eq!(
            wire.body.get("prompt_cache_key").is_some(),
            retention != "none"
        );
        assert_eq!(wire.headers.contains_key("x-affinity"), retention != "none");
    }
}

// mistral-tool-schema.test.ts — strict tools need an explicit model capability.
fn tool(supports: bool, strict: &str) -> Request {
    let mut req = request(API);
    req.model["compat"] = json!({ "supportsStrictMode": supports });
    req.messages = vec![json!({
        "role": "system",
        "content": "",
        "toolsAdded": [{
            "name": "inspect_schema",
            "description": "inspect",
            "parameters": {
                "type": "object",
                "properties": {
                    "nested": { "type": "object", "properties": { "value": { "type": "string" } } },
                    "limit": { "type": "number" }
                },
                "required": ["nested"]
            },
            "constrainedSampling": { "type": "json_schema", "strict": strict }
        }]
    })]
    .into();
    req
}

#[test]
fn strict_mode_serializes_nested_schema_and_nullable_optional_fields() {
    let req = tool(true, "require");
    let wire = build_request(&req).unwrap();
    let function = &wire.body["tools"][0]["function"];
    assert_eq!(function["strict"], true);
    let schema = &function["parameters"];
    assert_eq!(schema["required"], json!(["nested", "limit"]));
    assert_eq!(
        schema["properties"]["nested"]["additionalProperties"],
        false
    );
    assert_eq!(schema["properties"]["limit"]["anyOf"][1]["type"], "null");
}

#[test]
fn preferred_strict_mode_falls_back_without_explicit_support() {
    let wire = build_request(&tool(false, "prefer")).unwrap();
    let function = &wire.body["tools"][0]["function"];
    assert_eq!(function["strict"], false);
    assert_eq!(function["parameters"]["required"], json!(["nested"]));
    assert!(build_request(&tool(false, "require")).is_err());
}

// Additional regression coverage for concurrent calls and malformed streams.
#[tokio::test]
async fn fragmented_interleaved_calls_keep_the_order_they_first_appeared() {
    let bytes = sse(&[
        frame(
            json!({
                "tool_calls": [
                    call(9, "nine", "first", r#"{"a":"#),
                    call(2, "two", "second", r#"{"b":"#)
                ]
            }),
            "",
        ),
        frame(
            json!({ "tool_calls": [call(2, "", "", "2}"), call(9, "", "", "9}")] }),
            "tool_calls",
        ),
    ]);
    let reply = replay(request(API), bytes).await;
    assert_eq!(reply["content"][0]["arguments"], json!({ "a": 9 }));
    assert_eq!(reply["content"][1]["arguments"], json!({ "b": 2 }));
}

#[tokio::test]
async fn incomplete_arguments_are_marked_invalid_and_never_pass_off_as_a_valid_prefix() {
    let bytes = sse(&[frame(
        json!({ "tool_calls": [call(0, "null", "lookup", r#"{"a":1"#)] }),
        "tool_calls",
    )]);
    let reply = replay(request(API), bytes).await;
    assert_eq!(reply["content"][0]["id"], "135hokky2");
    assert_eq!(reply["content"][0]["arguments"], json!({}));
    assert!(reply["content"][0]["argumentsError"].is_string());
}

#[tokio::test]
async fn done_without_a_finish_reason_is_an_error() {
    let mut bytes = sse(&[frame(json!({ "content": "partial" }), "")]);
    bytes.extend_from_slice(b"data: [DONE]\n\n");
    let reply = replay(request(API), bytes).await;
    assert_eq!(reply["stopReason"], "error");
    assert_eq!(reply["content"][0]["text"], "partial");
}

#[test]
fn foreign_tool_ids_match_pi_normalization_even_after_collisions() {
    let mut req = request(API);
    req.messages = vec![json!({
        "role": "assistant",
        "provider": "other",
        "model": "other",
        "api": "other",
        "content": [
            { "type": "toolCall", "id": "tool_A", "name": "read", "arguments": {} },
            { "type": "toolCall", "id": "tool-A", "name": "read", "arguments": {} }
        ]
    })]
    .into();
    let wire = build_request(&req).unwrap();
    let messages = &wire.body["messages"];
    for (index, expected) in ["ku08pygh5", "yga5c11tv"].into_iter().enumerate() {
        assert_eq!(messages[0]["tool_calls"][index]["id"], expected);
        assert_eq!(messages[index + 1]["tool_call_id"], expected);
    }
}
