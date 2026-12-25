//! Offline ports of the indicated Pi 1.10.0 packages/ai/test cases. Inputs go
//! through the SSE parser and provider adapter rather than a mock SDK object.
mod common;
use common::*;
use lexora_pi_ai::{ProviderEvent as Event, Request, StopReason, build_request, decode_bytes};
use serde_json::{Value, json};

const PUBLIC: &str = "openai-responses";
const AZURE: &str = "azure-openai-responses";
const CODEX: &str = "openai-codex-responses";

fn azure() -> Request {
    let mut req = request(AZURE);
    req.model["baseUrl"] = "https://my-resource.openai.azure.com".into();
    req
}

fn codex() -> Request {
    let mut req = request(CODEX);
    // Synthetic routing payload with no credential or signature.
    req.options["apiKey"] = "e30.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjX3Rlc3QifX0.test".into();
    req
}

fn terminal() -> Value {
    json!({
        "type": "response.completed",
        "response": {
            "status": "completed",
            "id": "resp_completed",
            "usage": {
                "input_tokens": 20,
                "output_tokens": 7,
                "total_tokens": 27,
                "input_tokens_details": { "cached_tokens": 2, "cache_write_tokens": 3 },
                "output_tokens_details": { "reasoning_tokens": 4 }
            }
        }
    })
}

fn add(i: usize) -> Value {
    json!({
        "type": "response.output_item.added",
        "output_index": i,
        "item": {
            "type": "function_call",
            "id": format!("fc_{i}"),
            "call_id": format!("call_{i}"),
            "name": "lookup",
            "arguments": ""
        }
    })
}

fn arg(i: usize, delta: &str) -> Value {
    json!({
        "type": "response.function_call_arguments.delta",
        "output_index": i,
        "item_id": format!("fc_{i}"),
        "delta": delta
    })
}

fn done(i: usize, raw: &str) -> Value {
    let mut e = add(i);
    e["type"] = "response.output_item.done".into();
    e["item"]["arguments"] = raw.into();
    e
}

// openai-responses-terminal-event.test.ts
#[tokio::test]
async fn finalizes_completed_terminal_events_as_stop() {
    let msg = replay(request(PUBLIC), sse(&[terminal()])).await;
    assert_eq!(msg["responseId"], "resp_completed");
    assert_eq!(msg["stopReason"], "stop");
    assert_eq!(msg["rawStopReason"], "completed");
    let u = &msg["usage"];
    assert_eq!(u["input"], 15);
    assert_eq!(u["output"], 7);
    assert_eq!(u["cacheRead"], 2);
    assert_eq!(u["cacheWrite"], 3);
    assert_eq!(u["totalTokens"], 27);
    assert_eq!(u["reasoning"], 4);
}

#[tokio::test]
async fn finalizes_incomplete_as_length_only_for_max_output_tokens() {
    for (reason, expected) in [
        ("max_output_tokens", "length"),
        ("content_filter", "error"),
        ("max_time_limit", "error"),
    ] {
        let event = json!({
            "type": "response.incomplete",
            "response": {
                "id": "resp_incomplete",
                "status": "incomplete",
                "incomplete_details": { "reason": reason },
                "usage": {
                    "input_tokens": 30,
                    "output_tokens": 12,
                    "total_tokens": 42,
                    "input_tokens_details": { "cached_tokens": 5 }
                }
            }
        });
        let msg = replay(request(PUBLIC), sse(&[event])).await;
        assert_eq!(msg["responseId"], "resp_incomplete");
        assert_eq!(msg["stopReason"], expected);
        assert_eq!(msg["rawStopReason"], format!("incomplete.{reason}"));
        assert_eq!(msg["usage"]["input"], 25);
        if expected == "error" {
            assert_eq!(
                msg["errorMessage"],
                format!("Response incomplete: {reason}")
            );
        }
    }
}

#[tokio::test]
async fn rejects_failed_terminal_events_with_the_provider_error() {
    let event = json!({
        "type": "response.failed",
        "response": { "status": "failed", "error": { "code": "server_error", "message": "boom" } }
    });
    let msg = replay(request(PUBLIC), sse(&[event])).await;
    assert_eq!(msg["rawStopReason"], "failed");
    assert_eq!(msg["stopReason"], "error");
    assert!(
        msg["errorMessage"]
            .as_str()
            .unwrap()
            .contains("server_error: boom")
    );
}

#[tokio::test]
async fn rejects_streams_that_end_before_a_terminal_response_event() {
    let msg = replay(
        request(PUBLIC),
        sse(&[
            json!({ "type": "response.created", "response": { "id": "resp_early_eof" } }),
            json!({
                "type": "response.output_item.added",
                "output_index": 0,
                "item": { "type": "reasoning", "id": "rs_1", "summary": [] }
            }),
            json!({
                "type": "response.reasoning_text.delta",
                "output_index": 0,
                "item_id": "rs_1",
                "delta": "partial"
            }),
        ]),
    )
    .await;
    assert_eq!(msg["stopReason"], "error");
    assert_eq!(msg["responseId"], "resp_early_eof");
    assert_eq!(msg["content"][0]["thinking"], "partial");
    assert!(
        msg["errorMessage"]
            .as_str()
            .unwrap()
            .contains("before a terminal response event")
    );
}

#[tokio::test]
async fn rejects_completed_streams_whose_tool_call_never_received_output_item_done() {
    let msg = replay(request(PUBLIC), sse(&[add(0), arg(0, "{}"), terminal()])).await;
    assert_eq!(msg["stopReason"], "error");
    assert!(
        msg["errorMessage"]
            .as_str()
            .unwrap()
            .contains("unfinished tool call")
    );
}

#[tokio::test]
async fn rejects_parallel_tool_calls_without_output_index() {
    let mut frames = [
        add(0),
        arg(0, "{}"),
        add(1),
        arg(1, "{}"),
        done(0, "{}"),
        done(1, "{}"),
        terminal(),
    ];
    for frame in &mut frames {
        frame.as_object_mut().unwrap().shift_remove("output_index");
    }
    let msg = replay(request(PUBLIC), sse(&frames)).await;
    assert_eq!(msg["stopReason"], "error");
    assert!(
        msg["errorMessage"]
            .as_str()
            .unwrap()
            .contains("output_index")
    );
}

// openai-responses-partial-json-cleanup.test.ts and openai-responses-namespace.test.ts
#[tokio::test]
async fn removes_partial_json_and_keeps_namespace_received_only_on_output_item_done() {
    let mut last = done(0, r#"{"value":"updated"}"#);
    last["item"]["namespace"] = "dynamic_tools".into();
    let msg = replay(
        request(PUBLIC),
        sse(&[add(0), arg(0, r#"{"value":"previous"}"#), last, terminal()]),
    )
    .await;
    assert_eq!(msg["stopReason"], "toolUse");
    assert!(msg.get("errorMessage").is_none());
    assert_eq!(
        msg["content"][0],
        json!({
            "type": "toolCall",
            "name": "lookup",
            "id": "call_0|fc_0",
            "namespace": "dynamic_tools",
            "arguments": { "value": "updated" }
        })
    );
    let mut req = request(PUBLIC);
    req.messages = vec![msg].into();
    let body = build_request(&req).unwrap().body;
    assert_eq!(body["input"][0]["namespace"], "dynamic_tools");
    assert_eq!(body["input"][0]["status"], "completed");
    req.model["id"] = "another-model".into();
    let foreign = build_request(&req).unwrap().body;
    assert!(foreign["input"][0].get("namespace").is_none());
    assert!(foreign["input"][0].get("id").is_none());
}

#[tokio::test]
async fn marks_malformed_final_arguments_instead_of_keeping_the_parsed_prefix() {
    let raw = r#"{"path":"README.md","content":"updated","mode":.5}"#;
    let msg = replay(
        request(PUBLIC),
        sse(&[
            add(0),
            arg(0, r#"{"path":"README.md"}"#),
            done(0, raw),
            terminal(),
        ]),
    )
    .await;
    let block = &msg["content"][0];
    assert_eq!(block["arguments"], json!({}));
    assert!(
        block["argumentsError"]
            .as_str()
            .unwrap()
            .ends_with(&format!("Received arguments:\n{raw}"))
    );
}

// azure-openai-responses-reasoning-replay.test.ts
#[tokio::test]
async fn azure_backfills_only_missing_encrypted_content() {
    for existing in [true, false] {
        let mut item = json!({
            "type": "reasoning",
            "id": "rs_1",
            "summary": [{ "type": "summary_text", "text": "plan" }]
        });
        if existing {
            item["encrypted_content"] = "original".into();
        }
        let msg = replay(
            azure(),
            sse(&[
                json!({
                    "type": "response.output_item.added",
                    "output_index": 3,
                    "item": { "type": "reasoning", "id": "rs_1" }
                }),
                json!({
                    "type": "response.reasoning_summary_text.delta",
                    "output_index": 3,
                    "delta": "plan"
                }),
                json!({ "type": "response.reasoning_summary_part.done", "output_index": 3 }),
                json!({ "type": "response.output_item.done", "output_index": 3, "item": item }),
                json!({
                    "type": "response.completed",
                    "response": {
                        "status": "completed",
                        "output": [
                            { "type": "reasoning", "id": "rs_1", "encrypted_content": "fallback" }
                        ]
                    }
                }),
            ]),
        )
        .await;
        assert_eq!(msg["content"][0]["thinking"], "plan");
        let mut req = azure();
        req.messages = vec![msg].into();
        let body = build_request(&req).unwrap().body;
        let sig = &body["input"][0];
        assert_eq!(sig["id"], "rs_1");
        assert_eq!(
            sig["encrypted_content"],
            if existing { "original" } else { "fallback" }
        );
    }
}

// openai-responses-input-transformations.test.ts
#[tokio::test]
async fn records_removed_reasoning_items_and_ignores_turn_boundaries() {
    for (req, kind) in [
        (request(PUBLIC), "response.completed"),
        (codex(), "response.done"),
    ] {
        let mut last = terminal();
        last["type"] = kind.into();
        last["response"]["input_transformations"] = json!([
            { "type": "reasoning", "action": "removed", "id": "a", "reason": "turn_boundary" },
            {
                "type": "reasoning",
                "action": "removed",
                "id": "b",
                "reason": "prefix_mismatch",
                "other": "private"
            },
            { "type": "reasoning", "action": "removed", "id": "c", "reason": "unknown_reason" },
            { "type": "tool", "action": "removed" },
            null
        ]);
        let msg = replay(req, sse(&[last])).await;
        assert_eq!(
            msg["diagnostics"][0]["type"],
            "openai_input_transformations"
        );
        assert_eq!(
            msg["diagnostics"][0]["details"]["transformations"],
            json!([
                {
                    "type": "reasoning",
                    "action": "removed",
                    "id": "b",
                    "reason": "prefix_mismatch"
                },
                { "type": "reasoning", "action": "removed", "id": "c", "reason": "unknown_reason" }
            ])
        );
    }
}

// openai-codex-stream.test.ts
#[tokio::test]
async fn processes_a_terminal_sse_event_without_a_trailing_blank_line() {
    let mut bytes = sse(&[
        json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": { "type": "message", "id": "msg", "content": [] }
        }),
        json!({ "type": "response.output_text.delta", "output_index": 0, "delta": "Hel" }),
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "type": "message",
                "id": "msg",
                "phase": "final_answer",
                "content": [{ "type": "output_text", "text": "Hello" }]
            }
        }),
        json!({
            "type": "response.done",
            "response": { "status": "completed", "end_turn": false }
        }),
    ]);
    while matches!(bytes.last(), Some(b'\n' | b'\r')) {
        bytes.pop();
    }
    let msg = replay(codex(), bytes).await;
    assert_eq!(msg["stopReason"], "stop");
    assert_eq!(msg["endTurn"], false);
    assert_eq!(msg["content"][0]["text"], "Hello");
    assert_eq!(
        msg["content"][0]["textSignature"],
        r#"{"v":1,"id":"msg","phase":"final_answer"}"#
    );
}

#[test]
fn codex_clamps_session_headers_and_omits_affinity_when_disabled() {
    let mut req = codex();
    req.options["sessionId"] = "x".repeat(100).into();
    let http = build_request(&req).unwrap();
    assert_eq!(http.url, "https://chatgpt.com/backend-api/codex/responses");
    assert_eq!(http.headers["chatgpt-account-id"], "acc_test");
    assert_eq!(http.headers["originator"], "pi");
    assert_eq!(http.headers["openai-beta"], "responses=experimental");
    for key in ["session-id", "x-client-request-id"] {
        assert_eq!(http.headers[key], "x".repeat(64));
    }
    assert_eq!(http.body["prompt_cache_key"], "x".repeat(64));
    req.options["cacheRetention"] = "none".into();
    let http = build_request(&req).unwrap();
    assert!(!http.headers.contains_key("session-id"));
    assert!(!http.headers.contains_key("x-client-request-id"));
    assert!(http.body.get("prompt_cache_key").is_none());
}

#[test]
fn codex_sends_the_system_prompt_as_a_leading_developer_item_instead_of_instructions() {
    let mut req = codex();
    req.model["reasoning"] = true.into();
    req.options["toolChoice"] = "required".into();
    req.messages = vec![
        json!({ "role": "system", "content": "sys" }),
        json!({ "role": "user", "content": "Hi" }),
    ]
    .into();
    let body = build_request(&req).unwrap().body;
    assert_eq!(
        body["input"][0],
        json!({ "role": "developer", "content": "sys" })
    );
    assert!(body.get("instructions").is_none());
    assert_eq!(body["tool_choice"], "required");
    assert_eq!(body["parallel_tool_calls"], true);
}

#[test]
fn codex_reconstructs_the_initial_request_effort_and_emits_only_level_changes() {
    let mut req = codex();
    req.model["reasoning"] = true.into();
    req.model["compat"] = json!({ "supportsMidConvoEffort": true });
    req.options["reasoning"] = "low".into();
    let reply = |level: &str| {
        json!({
            "role": "assistant",
            "provider": req.model["provider"],
            "model": req.model["id"],
            "api": CODEX,
            "stopReason": "stop",
            "providerThinkingLevel": level,
            "content": [{ "type": "text", "text": "hello" }]
        })
    };
    req.messages = vec![reply("high"), reply("high"), reply("low")].into();
    let body = build_request(&req).unwrap().body;
    assert_eq!(body["reasoning"]["effort"], "high");
    let updates = body["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["type"] == "configuration_update")
        .collect::<Vec<_>>();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["reasoning"]["effort"], "low");
}

// openai-responses-mid-convo-effort.test.ts
#[tokio::test]
async fn keeps_reasoning_effort_constant_and_only_appends_input_when_the_level_changes() {
    let mut req = request(PUBLIC);
    req.model["reasoning"] = true.into();
    req.model["compat"] = json!({ "supportsMidConvoEffort": true });
    req.options["reasoning"] = "high".into();
    let first = build_request(&req).unwrap().body;
    assert_eq!(first["reasoning"]["effort"], "medium");
    assert_eq!(
        first["input"].as_array().unwrap().last().unwrap()["reasoning"]["effort"],
        "high"
    );
    let msg = replay(req, sse(&[terminal()])).await;
    assert_eq!(msg["providerThinkingLevel"], "high");
}

// openai-responses-chatgpt-sign-in.test.ts
#[test]
fn omits_request_fields_that_token_sharing_rejects() {
    let mut req = request(PUBLIC);
    req.model["provider"] = "openai".into();
    req.model["baseUrl"] = "https://api.openai.com/v1".into();
    req.options = json!({
        "apiKey": "subscription",
        "maxTokens": 1000,
        "temperature": 0.5,
        "cacheRetention": "long"
    });
    let body = build_request(&req).unwrap().body;
    for key in ["max_output_tokens", "temperature", "prompt_cache_retention"] {
        assert!(body.get(key).is_none());
    }
    req.model["compat"] = json!({ "supportsExplicitPromptCacheMode": true });
    assert!(
        build_request(&req)
            .unwrap()
            .body
            .get("prompt_cache_options")
            .is_none()
    );
    req.options["apiKey"] = "sk-test".into();
    let body = build_request(&req).unwrap().body;
    assert_eq!(body["max_output_tokens"], 1000);
    assert_eq!(body["temperature"], 0.5);
    assert_eq!(body["prompt_cache_options"], json!({ "ttl": "30m" }));
}

// openai-responses-compat.test.ts and openai-responses-prompt-cache.test.ts
#[test]
fn openrouter_and_openai_session_affinity_and_cache_key_modes() {
    let mut req = request(PUBLIC);
    req.options["sessionId"] = "session".into();
    for (format, keys) in [
        ("openai", vec!["session-id", "x-client-request-id"]),
        ("openai-nosession", vec!["x-client-request-id"]),
        ("openrouter", vec!["x-session-id"]),
    ] {
        req.model["compat"] = json!({ "sessionAffinityFormat": format });
        let http = build_request(&req).unwrap();
        for name in [
            "session-id",
            "x-client-request-id",
            "x-session-id",
            "session_id",
        ] {
            assert_eq!(http.headers.contains_key(name), keys.contains(&name));
        }
        assert_eq!(http.body["prompt_cache_key"], "session");
    }
    req.model["compat"] = json!({ "promptCacheKeyMode": "disabled" });
    assert!(
        build_request(&req)
            .unwrap()
            .body
            .get("prompt_cache_key")
            .is_none()
    );
    req.model["compat"] = json!({ "promptCacheKeyMode": "enabled" });
    req.options["cacheRetention"] = "none".into();
    assert!(
        build_request(&req)
            .unwrap()
            .body
            .get("prompt_cache_key")
            .is_none()
    );
}

#[test]
fn lets_explicit_headers_override_the_default_openai_cache_affinity_headers() {
    let mut req = request(PUBLIC);
    req.options["sessionId"] = "default".into();
    req.options["headers"] =
        json!({ "Session-Id": "override", "x-client-request-id": "override-request" });
    let http = build_request(&req).unwrap();
    assert_eq!(http.headers["session-id"], "override");
    assert_eq!(http.headers["x-client-request-id"], "override-request");
}

#[test]
fn omits_max_output_tokens_when_support_is_disabled() {
    let mut req = request(PUBLIC);
    req.options["maxTokens"] = 8.into();
    assert_eq!(build_request(&req).unwrap().body["max_output_tokens"], 16);
    req.model["compat"] = json!({ "supportsMaxOutputTokens": false });
    assert!(
        build_request(&req)
            .unwrap()
            .body
            .get("max_output_tokens")
            .is_none()
    );
}

#[test]
fn omits_reasoning_when_no_reasoning_is_requested_by_copilot() {
    let mut req = request(PUBLIC);
    req.model["provider"] = "github-copilot".into();
    req.model["reasoning"] = true.into();
    assert!(build_request(&req).unwrap().body.get("reasoning").is_none());
}

// azure-openai-base-url.test.ts
#[test]
fn normalizes_azure_openai_cognitive_services_and_foundry_endpoints() {
    for suffix in [
        "openai.azure.com",
        "cognitiveservices.azure.com",
        "services.ai.azure.com",
    ] {
        for path in [
            "",
            "/openai",
            "/openai/v1",
            "/openai/v1/responses",
            "/?drop=true",
        ] {
            let mut req = azure();
            req.model["baseUrl"] = format!("https://demo.{suffix}{path}").into();
            let http = build_request(&req).unwrap();
            assert_eq!(
                http.url,
                format!("https://demo.{suffix}/openai/v1/responses?api-version=v1")
            );
            assert_eq!(http.headers["api-key"], "test-key");
            assert_eq!(http.body["store"], false);
        }
    }
}

#[test]
fn preserves_query_params_on_non_azure_proxy_urls() {
    let mut req = azure();
    req.options["azureBaseUrl"] = "https://proxy.example.com/v1?custom=true".into();
    let http = build_request(&req).unwrap();
    assert_eq!(
        http.url,
        "https://proxy.example.com/v1/responses?custom=true&api-version=v1"
    );
    req.options["azureBaseUrl"] = "not a url".into();
    assert!(build_request(&req).is_err());
}

#[test]
fn builds_correct_default_url_from_azure_openai_resource_name() {
    let mut req = azure();
    req.options["env"] = json!({
        "AZURE_OPENAI_RESOURCE_NAME": "demo",
        "AZURE_OPENAI_DEPLOYMENT_NAME_MAP": "test-model=demo-model"
    });
    let http = build_request(&req).unwrap();
    assert_eq!(
        http.url,
        "https://demo.openai.azure.com/openai/v1/responses?api-version=v1"
    );
    assert_eq!(http.body["model"], "demo-model");
}

// openai-responses-message-id.test.ts
#[test]
fn generates_unique_fallback_message_ids_for_multiple_text_blocks_in_one_assistant_turn() {
    let mut req = request(PUBLIC);
    req.messages = vec![
        json!({ "role": "user", "content": "hello" }),
        json!({
            "role": "assistant",
            "content": [{ "type": "text", "text": "a" }, { "type": "text", "text": "b" }]
        }),
    ]
    .into();
    let input = build_request(&req).unwrap().body["input"].clone();
    assert_eq!(input[1]["id"], "msg_pi_1");
    assert_eq!(input[2]["id"], "msg_pi_1_1");
}

// openai-responses-foreign-toolcall-id.test.ts
#[test]
fn hashes_foreign_copilot_tool_item_ids_into_a_bounded_codex_safe_shape() {
    let mut req = codex();
    req.messages = vec![json!({
        "role": "assistant",
        "api": PUBLIC,
        "provider": "github-copilot",
        "model": "other",
        "content": [
            { "type": "toolCall", "id": "tool1|foreign:opaque/456", "name": "x", "arguments": {} }
        ]
    })]
    .into();
    let body = build_request(&req).unwrap().body;
    assert_eq!(body["input"][0]["id"], "fc_1ylnspm12o7kwt");
    assert_eq!(body["input"][0]["call_id"], body["input"][1]["call_id"]);
}

// openai-responses-empty-tool-result.test.ts
#[test]
fn empty_tool_result_text_without_images_is_not_an_image_reference() {
    for text in ["", "\r\n", " \n\t"] {
        let mut req = request(PUBLIC);
        req.messages = vec![json!({
            "role": "toolResult",
            "toolCallId": "call_1|fc_1",
            "toolName": "echo",
            "content": [{ "type": "text", "text": text }]
        })]
        .into();
        let body = build_request(&req).unwrap().body;
        assert_eq!(body["input"][0]["output"], "(no tool output)");
        assert_eq!(body["input"][0]["call_id"], "call_1");
    }
}

// Additional Rust regressions.
#[test]
fn sparse_parallel_slots_keep_local_indices_and_validate_final_arguments() {
    let bytes = sse(&[
        add(8),
        add(1),
        arg(1, r#"{"y":"#),
        arg(8, r#"{"x":1}"#),
        arg(1, "2}"),
        done(1, ""),
        done(8, ""),
        terminal(),
    ]);
    let frames = decode_bytes(&request(PUBLIC), bytes.chunks(1));
    let calls = frames
        .iter()
        .filter_map(|e| match e {
            Event::ToolCallEnd {
                content_index,
                tool_call,
            } => Some((*content_index, tool_call["arguments"].clone())),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(calls, vec![(1, json!({ "y": 2 })), (0, json!({ "x": 1 }))]);
    assert!(matches!(
        frames.last(),
        Some(Event::Finish {
            reason: StopReason::ToolUse,
            ..
        })
    ));
}

#[test]
fn rejects_changed_call_ids_and_mismatched_deltas() {
    let mut renamed = done(0, "{}");
    renamed["item"]["call_id"] = "different".into();
    for bad in [
        renamed,
        json!({
            "type": "response.function_call_arguments.delta",
            "output_index": 0,
            "item_id": "wrong",
            "delta": "{}"
        }),
    ] {
        let frames = decode_bytes(&request(PUBLIC), [sse(&[add(0), bad, terminal()])]);
        assert!(
            !frames
                .iter()
                .any(|e| matches!(e, Event::ToolCallEnd { .. }))
        );
        assert!(matches!(
            frames.last(),
            Some(Event::Finish {
                reason: StopReason::Error,
                ..
            })
        ));
    }
}

// Lexora validates logical call ids separately from the provider's item id.
#[test]
fn rejects_duplicate_or_unreplayable_logical_call_ids() {
    for invalid in ["call_0", "  ", "call_2|extra"] {
        let mut second = add(1);
        second["item"]["call_id"] = invalid.into();
        let events = decode_bytes(
            &request(PUBLIC),
            [sse(&[add(0), done(0, "{}"), second, terminal()])],
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, Event::ToolCallStart { .. }))
                .count(),
            1
        );
        assert!(matches!(
            events.last(),
            Some(Event::Finish {
                reason: StopReason::Error,
                ..
            })
        ));
    }
}

// openai-codex-stream.test.ts
#[test]
fn lets_model_and_caller_headers_override_originator_and_user_agent() {
    let mut req = codex();
    req.model["headers"] = json!({ "originator": "my-app", "OpenAI-Beta": "ignored" });
    req.options["headers"] = json!({
        "User-Agent": "my-app/1.0",
        "Authorization": "Bearer ignored",
        "chatgpt-account-id": null,
        "Accept": "ignored",
        "Session-Id": "ignored"
    });
    req.options["sessionId"] = "session".into();
    let headers = build_request(&req).unwrap().headers;
    assert_eq!(headers["originator"], "my-app");
    assert_eq!(headers["user-agent"], "my-app/1.0");
    assert_eq!(
        headers["authorization"],
        format!("Bearer {}", req.options["apiKey"].as_str().unwrap())
    );
    assert_eq!(headers["chatgpt-account-id"], "acc_test");
    assert_eq!(headers["accept"], "text/event-stream");
    assert_eq!(headers["openai-beta"], "responses=experimental");
    assert_eq!(headers["session-id"], "session");
}

#[test]
fn sets_codex_strict_mode_explicitly_and_honors_constrained_sampling() {
    let mut req = codex();
    let params = json!({
        "type": "object",
        "properties": { "value": { "type": "string" } },
        "required": ["value"],
        "additionalProperties": false
    });
    req.messages = vec![json!({
        "role": "system",
        "toolsAdded": [
            { "name": "optional", "parameters": params, "constrainedSampling": false },
            {
                "name": "strict",
                "parameters": params,
                "constrainedSampling": { "type": "json_schema", "strict": "prefer" }
            }
        ]
    })]
    .into();
    let body = build_request(&req).unwrap().body;
    assert_eq!(body["tools"][0].get("strict"), Some(&Value::Null));
    assert_eq!(body["tools"][1]["strict"], true);
}

#[test]
fn clamps_minimal_reasoning_effort_to_low_when_mapped() {
    for id in ["gpt-5.3-codex", "gpt-5.4", "gpt-5.5"] {
        let mut req = codex();
        req.model["id"] = id.into();
        req.model["reasoning"] = true.into();
        req.model["thinkingLevelMap"] = json!({ "minimal": "low" });
        req.options["reasoningEffort"] = "minimal".into();
        assert_eq!(
            build_request(&req).unwrap().body["reasoning"],
            json!({ "effort": "low", "summary": "auto" })
        );
    }
}

#[tokio::test]
async fn uses_client_sent_service_tier_when_codex_echoes_default() {
    let mut event = terminal();
    event["response"]["usage"] =
        json!({ "input_tokens": 1000000, "output_tokens": 1000000, "total_tokens": 2000000 });
    event["response"]["service_tier"] = "default".into();
    for (id, tier, multiplier) in [
        ("gpt-5.1-codex", "flex", 0.5),
        ("gpt-5.1-codex", "priority", 2.0),
        ("gpt-5.5", "flex", 0.5),
        ("gpt-5.5", "priority", 2.5),
    ] {
        let mut req = codex();
        req.model["id"] = id.into();
        req.model["cost"] = json!({ "input": 1, "output": 2 });
        req.options["serviceTier"] = tier.into();
        let msg = replay(req, sse(std::slice::from_ref(&event))).await;
        let cost = &msg["usage"]["cost"];
        assert_eq!(cost["input"], multiplier);
        assert_eq!(cost["output"], 2. * multiplier);
        assert_eq!(cost["total"], 3. * multiplier);
    }
}

// openai-responses-namespace.test.ts with escaped custom input split by scalar.
#[tokio::test]
async fn round_trips_a_custom_tool_namespace_received_only_on_output_item_done() {
    let mut req = request(PUBLIC);
    req.model["compat"] = json!({ "supportsOpenAIGrammarTools": true });
    let system = json!({
        "role": "system",
        "toolsAdded": [{
            "name": "query",
            "parameters": {
                "type": "object",
                "properties": { "expression": { "type": "string" } },
                "required": ["expression"]
            },
            "constrainedSampling": { "type": "grammar", "variants": { "openai_regex": ".+" } }
        }]
    });
    req.messages = vec![system.clone()].into();
    let item = json!({
        "type": "custom_tool_call",
        "name": "query",
        "call_id": "call_test",
        "id": "ctc_test",
        "input": ""
    });
    let input = "x(\"🦀\")\n";
    let mut frames = vec![json!({ "type": "response.output_item.added", "item": item })];
    for c in input.chars() {
        frames.push(json!({
            "type": "response.custom_tool_call_input.delta",
            "item_id": "ctc_test",
            "delta": c.to_string()
        }));
    }
    frames.push(json!({ "type": "response.custom_tool_call_input.done", "input": input }));
    let mut final_item = item;
    final_item["namespace"] = "dynamic_tools".into();
    final_item["input"] = input.into();
    frames.extend([
        json!({ "type": "response.output_item.done", "item": final_item }),
        terminal(),
    ]);
    let bytes = sse(&frames);
    let deltas: String = decode_bytes(&req, bytes.chunks(1))
        .into_iter()
        .filter_map(|e| match e {
            Event::ToolCallDelta { delta, .. } => Some(delta),
            _ => None,
        })
        .collect();
    let args = json!({ "expression": input });
    assert_eq!(serde_json::from_str::<Value>(&deltas).unwrap(), args);
    let msg = replay(req.clone(), bytes).await;
    let call = &msg["content"][0];
    assert_eq!(call["namespace"], "dynamic_tools");
    assert_eq!(call["id"], "call_test|ctc_test");
    assert_eq!(call["arguments"], args);
    req.messages = vec![system, msg].into();
    let body = build_request(&req).unwrap().body;
    assert_eq!(body["tools"][0]["type"], "custom");
    assert_eq!(
        body["input"][0],
        json!({
            "type": "custom_tool_call",
            "namespace": "dynamic_tools",
            "call_id": "call_test",
            "id": "ctc_test",
            "name": "query",
            "input": input,
            "status": "completed"
        })
    );
}

// transcript-tool-changes.test.ts (Responses paths).
fn tool(name: &str) -> Value {
    json!({
        "name": name,
        "description": format!("{name} tool"),
        "parameters": { "type": "object", "properties": {} }
    })
}

fn system(add: &[&str], remove: &[&str], content: &str) -> Value {
    json!({
        "role": "system",
        "content": content,
        "toolsAdded": add.iter().map(|n|tool(n)).collect::<Vec<_>>(),
        "toolsRemoved": remove.iter().map(|name|json!( { "name": name } )).collect::<Vec<_>>()
    })
}

fn dynamic(messages: Vec<Value>, compat: Value) -> Value {
    let mut req = request(PUBLIC);
    req.model["reasoning"] = true.into();
    req.model["compat"] = compat;
    req.messages = messages.into();
    build_request(&req).unwrap().body
}

fn additional(messages: Vec<Value>) -> Value {
    dynamic(
        messages,
        json!({ "supportsMidConvoSystemMessages": true, "supportsAdditionalTools": true }),
    )
}

fn search(messages: Vec<Value>) -> Value {
    dynamic(
        messages,
        json!({ "supportsMidConvoSystemMessages": true, "supportsToolSearch": true }),
    )
}

fn additions() -> Vec<Value> {
    vec![
        system(&["base_tool"], &[], "base prompt"),
        json!({ "role": "user", "content": "before" }),
        system(&["late_tool"], &[], "updated guidance"),
    ]
}

#[test]
fn declares_every_openai_tool_in_additional_tools_at_its_developer_message() {
    let body = additional(additions());
    let input = &body["input"];
    assert!(body.get("tools").is_none());
    assert_eq!(input[0]["type"], "additional_tools");
    assert_eq!(input[0]["tools"][0]["name"], "base_tool");
    assert_eq!(
        input[1],
        json!({ "role": "developer", "content": "base prompt" })
    );
    assert_eq!(input[2]["role"], "user");
    assert!(
        input[3]["content"]
            .as_str()
            .unwrap()
            .contains("incremental tools update")
    );
    assert_eq!(input[4]["type"], "additional_tools");
    assert_eq!(input[4]["tools"][0]["name"], "late_tool");
    assert_eq!(input[5]["content"], "updated guidance");
}

#[test]
fn maps_system_message_additions_into_synthetic_tool_search() {
    let body = search(additions());
    assert_eq!(body["tools"].as_array().unwrap().len(), 1);
    assert_eq!(body["tools"][0]["name"], "base_tool");
    let input = &body["input"];
    assert_eq!(input[2]["type"], "tool_search_call");
    assert_eq!(
        input[2]["arguments"],
        json!({ "limit": 1, "query": "late_tool" })
    );
    assert_eq!(input[3]["type"], "tool_search_output");
    assert_eq!(input[2]["call_id"], input[3]["call_id"]);
    assert_eq!(input[3]["tools"][0]["name"], "late_tool");
    assert_eq!(input[3]["tools"][0]["defer_loading"], true);
}

fn changed_sections() -> Vec<Value> {
    let mut m = additions();
    m[0]["sections"] =
        json!({ "rules": "<rules>\nold rules\n</rules>", "docs": "<docs>\nread docs\n</docs>" });
    m[2]["sections"] = json!({ "rules": "<rules>\nnew rules\n</rules>", "docs": null });
    m[2]["toolsRemoved"] = json!([{ "name": "base_tool" }]);
    m
}

#[test]
fn folds_openai_updates_into_the_leading_developer_message_without_native_support() {
    let body = dynamic(
        changed_sections(),
        json!({ "supportsAdditionalTools": true }),
    );
    assert_eq!(body["tools"].as_array().unwrap().len(), 1);
    assert_eq!(body["tools"][0]["name"], "late_tool");
    let input = &body["input"];
    assert_eq!(input.as_array().unwrap().len(), 2);
    assert_eq!(input[0]["role"], "developer");
    assert_eq!(
        input[0]["content"],
        "base prompt\n\nupdated guidance\n\n<rules>\nnew rules\n</rules>"
    );
}

#[test]
fn announces_openai_removals_as_text() {
    let body = additional(changed_sections());
    let update = body["input"][5]["content"].as_str().unwrap();
    assert!(update.contains("updated guidance"));
    assert!(update.contains("Removed system prompt section \"docs\"."));
    assert!(
        update.contains(
            "The following tools are no longer available. Do not call them:\n- base_tool"
        )
    );
}

#[test]
fn redefines_an_openai_tool_with_additional_tools_instead_of_announcing_a_removal() {
    let mut messages = additions();
    messages[2] = system(&["base_tool"], &["base_tool"], "");
    messages[2]["toolsAdded"][0]["description"] = "changed".into();
    let body = additional(messages);
    let input = &body["input"];
    assert_eq!(input.as_array().unwrap().len(), 5);
    assert_eq!(input[0]["tools"][0]["description"], "base_tool tool");
    assert!(
        input[3]["content"]
            .as_str()
            .unwrap()
            .contains("latest definition replaces the earlier one")
    );
    assert_eq!(input[4]["tools"][0]["description"], "changed");
}

fn tool_history(build: fn(Vec<Value>) -> Value) -> Vec<Value> {
    let mut messages = vec![];
    let mut payloads = vec![];
    for step in [
        system(&["base_tool", "drop_tool"], &[], "base prompt"),
        system(&[], &["drop_tool"], ""),
        system(&["late_tool"], &[], ""),
        system(&["later_tool"], &[], ""),
    ] {
        messages.push(step);
        messages.push(json!({ "role": "user", "content": "continue" }));
        payloads.push(build(messages.clone()));
    }
    payloads
}

fn assert_growing_prefix(payloads: &[Value]) {
    for pair in payloads.windows(2) {
        assert!(
            pair[1]["input"]
                .as_array()
                .unwrap()
                .starts_with(pair[0]["input"].as_array().unwrap())
        );
    }
}

#[test]
fn keeps_the_openai_request_prefix_across_a_removal_and_later_loads() {
    let payloads = tool_history(additional);
    assert_growing_prefix(&payloads);
    assert!(payloads.iter().all(|p| p.get("tools").is_none()));
    assert_eq!(
        payloads[3]["input"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["content"].as_str())
            .filter(|s| s.contains("\nStill unavailable: drop_tool."))
            .count(),
        2
    );
}

#[test]
fn stops_listing_a_tool_as_unavailable_once_it_is_declared_again() {
    let body = additional(vec![
        system(&["base_tool", "drop_tool"], &[], "base prompt"),
        system(&[], &["drop_tool"], ""),
        system(&["drop_tool"], &[], ""),
    ]);
    assert!(
        !body["input"][3]["content"]
            .as_str()
            .unwrap()
            .contains("Still unavailable")
    );
    assert_eq!(body["input"][4]["tools"][0]["name"], "drop_tool");
}

#[test]
fn does_not_list_a_tool_as_still_unavailable_before_its_removal_is_announced() {
    let body = additional(vec![
        system(&["base_tool", "drop_tool"], &[], "base prompt"),
        system(&["late_tool"], &["drop_tool"], ""),
    ]);
    assert!(
        !body["input"][2]["content"]
            .as_str()
            .unwrap()
            .contains("Still unavailable")
    );
    assert_eq!(body["input"][3]["tools"][0]["name"], "late_tool");
    assert!(
        body["input"][4]["content"]
            .as_str()
            .unwrap()
            .contains("no longer available. Do not call them:\n- drop_tool")
    );
}

#[test]
fn keeps_the_openai_tool_search_prefix_across_loads_after_a_removal() {
    let payloads = tool_history(search);
    assert_eq!(payloads[0]["tools"].as_array().unwrap().len(), 2);
    for payload in &payloads[1..] {
        assert_eq!(payload["tools"].as_array().unwrap().len(), 1);
        assert_eq!(payload["tools"][0]["name"], "base_tool");
    }
    assert_growing_prefix(&payloads[1..]);
    let loaded: Vec<_> = payloads[3]["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["type"] == "tool_search_output")
        .map(|v| v["tools"][0]["name"].as_str().unwrap())
        .collect();
    assert_eq!(loaded, ["late_tool", "later_tool"]);
}
