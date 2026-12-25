//! Ports of Pi's OpenAI completions suites using fragmented SSE instead of a mock SDK.
mod common;
use common::{replay, request, sse};
use lexora_pi_ai::{ProviderEvent, Request, build_request, decode_bytes};
use serde_json::{Value, json};

fn chat() -> Request {
    request("openai-completions")
}

fn router() -> Request {
    let mut req = chat();
    req.model["provider"] = "openrouter".into();
    req
}

fn delta(d: Value) -> Value {
    json!({ "choices": [{ "index": 0, "delta": d }] })
}

fn stop(reason: &str) -> Value {
    json!({ "choices": [{ "delta": {}, "finish_reason": reason }] })
}

fn native(reason: &str, inner: &str) -> Value {
    json!({ "choices": [{ "finish_reason": reason, "native_finish_reason": inner }] })
}

async fn message(req: Request, frames: &[Value]) -> Value {
    replay(req, sse(frames)).await
}

async fn answer(ds: &[Value]) -> Value {
    let mut frames: Vec<_> = ds.iter().cloned().map(delta).collect();
    frames.push(stop("stop"));
    message(chat(), &frames).await
}

fn resend(m: Value) -> Value {
    let mut req = chat();
    req.messages = vec![m].into();
    build_request(&req).unwrap().body["messages"][0].take()
}

// openai-completions-raw-stop-reason.test.ts
#[tokio::test]
async fn raw_successful_reasons_survive_normalization() {
    for (raw, kind) in [
        ("stop", "stop"),
        ("end", "stop"),
        ("length", "length"),
        ("tool_calls", "toolUse"),
        ("function_call", "toolUse"),
    ] {
        let m = message(chat(), &[stop(raw)]).await;
        assert_eq!(m["stopReason"], kind);
        assert_eq!(m["rawStopReason"], raw);
        assert!(m.get("errorMessage").is_none());
    }
}

#[tokio::test]
async fn provider_failures_preserve_raw_reason() {
    for raw in ["error", "content_filter", "network_error", "unknown"] {
        let m = message(chat(), &[stop(raw)]).await;
        assert_eq!(m["stopReason"], "error");
        assert_eq!(m["rawStopReason"], raw);
        assert_eq!(m["errorMessage"], format!("Provider finish_reason: {raw}"));
    }
}

#[tokio::test]
async fn malformed_native_stop_preserves_visible_output() {
    let m = message(
        router(),
        &[
            delta(json!({ "content": "done" })),
            native("stop", "MALFORMED_RESPONSE"),
        ],
    )
    .await;
    assert_eq!(m["stopReason"], "stop");
    assert_eq!(m["rawStopReason"], "stop.MALFORMED_RESPONSE");
}

#[tokio::test]
async fn malformed_native_stop_with_only_reasoning_or_whitespace_is_an_error() {
    for d in [json!({ "reasoning": "plan" }), json!({ "content": " \n" })] {
        let m = message(router(), &[delta(d), native("stop", "malformed_response")]).await;
        assert_eq!(m["stopReason"], "error");
        assert!(
            m["errorMessage"]
                .as_str()
                .unwrap()
                .contains("MALFORMED_RESPONSE")
        );
    }
}

#[tokio::test]
async fn native_error_includes_detail_even_after_repeated_finish() {
    let m = message(router(), &[native("error", "BAD_PROVIDER"), stop("error")]).await;
    assert_eq!(m["rawStopReason"], "error.BAD_PROVIDER");
    assert!(m["errorMessage"].as_str().unwrap().contains("BAD_PROVIDER"));
}

#[tokio::test]
async fn native_equal_to_finish_is_not_duplicated() {
    let m = message(router(), &[native("stop", "stop")]).await;
    assert_eq!(m["rawStopReason"], "stop");
}

#[tokio::test]
async fn other_providers_ignore_native_finish() {
    let m = message(chat(), &[native("stop", "MALFORMED_RESPONSE")]).await;
    assert_eq!(m["stopReason"], "stop");
    assert_eq!(m["rawStopReason"], "stop");
}

#[tokio::test]
async fn lexora_infers_completion_only_from_done_and_visible_text() {
    for (d, kind) in [
        (json!({ "content": "OK" }), "stop"),
        (json!({ "content": " " }), "error"),
        (json!({ "reasoning": "plan" }), "error"),
        (
            json!({
                "content": "OK",
                "tool_calls": [
                    { "id": "i", "index": 0, "function": { "name": "f", "arguments": "{}" } }
                ]
            }),
            "error",
        ),
    ] {
        let mut bytes = sse(&[delta(d)]);
        bytes.extend_from_slice(b"data: [DONE]\n\n");
        let m = replay(chat(), bytes).await;
        assert_eq!(m["stopReason"], kind);
        if kind == "stop" {
            assert_eq!(
                m["diagnostics"][0]["type"],
                "model.stream.completion_inferred"
            );
        }
    }
    let m = message(chat(), &[delta(json!({ "content": "no done" }))]).await;
    assert_eq!(m["stopReason"], "error");
}

#[tokio::test]
async fn explicit_compat_allows_missing_finish() {
    let mut req = chat();
    req.model["compat"] = json!({ "supportsFinishReason": false });
    let m = message(req, &[delta(json!({ "content": "ok" }))]).await;
    assert_eq!(m["stopReason"], "stop");
}

// openai-completions-response-model.test.ts
#[tokio::test]
async fn routed_response_does_not_change_requested_model() {
    let m = message(
        router(),
        &[
            json!({ "id": "gen-1", "model": "actual" }),
            json!({ "id": "gen-2", "model": "another" }),
            stop("stop"),
        ],
    )
    .await;
    assert_eq!(m["responseModel"], "actual");
    assert_eq!(m["responseId"], "gen-1");
    assert_eq!(m["model"], "test-model");
}

#[tokio::test]
async fn missing_empty_or_echoed_model_is_omitted() {
    let m = message(
        chat(),
        &[
            json!({ "model": "" }),
            json!({ "model": "test-model" }),
            stop("stop"),
        ],
    )
    .await;
    assert!(m.get("responseModel").is_none());
}

// openai-completions-reasoning-details.test.ts and reasoning-opaque.test.ts
#[tokio::test]
async fn thinking_precedes_text_in_mixed_chunks() {
    for field in ["reasoning", "reasoning_text", "reasoning_content"] {
        let m = answer(&[json!({ (field): "计划", "content": "你好" })]).await;
        assert_eq!(m["content"][0]["thinking"], "计划");
        assert_eq!(m["content"][0]["thinkingSignature"], field);
        assert_eq!(m["content"][1]["text"], "你好");
    }
}

#[tokio::test]
async fn signed_details_merge_adjacent_fragments_in_order() {
    let m = answer(&[
        json!({
            "reasoning_details": [{ "type": "reasoning.text", "index": 0, "text": "ab" }],
            "content": "yes"
        }),
        json!({
            "reasoning_details": [
                { "type": "reasoning.text", "text": "cd" },
                { "type": "reasoning.text", "text": null, "signature": "s1" },
                { "type": "reasoning.summary", "summary": "first" }
            ]
        }),
        json!({
            "reasoning_details": [
                { "type": "reasoning.summary", "summary": " second" },
                { "type": "reasoning.encrypted", "data": "secret" }
            ]
        }),
    ])
    .await;
    assert_eq!(m["content"][0]["thinking"], "");
    assert_eq!(m["content"][1]["text"], "yes");
    assert_eq!(
        resend(m)["reasoning_details"],
        json!([
            { "type": "reasoning.text", "index": 0, "text": "abcd", "signature": "s1" },
            { "type": "reasoning.summary", "summary": "first second" },
            { "type": "reasoning.encrypted", "data": "secret" }
        ])
    );
}

#[tokio::test]
async fn distinct_indexes_keep_both_signatures_and_normalize_missing_text() {
    let m = answer(&[json!({
        "reasoning_details": [
            { "type": "reasoning.text", "index": 0, "signature": "a" },
            { "type": "reasoning.text", "index": 1, "text": null, "signature": "b" }
        ],
        "content": "ok"
    })])
    .await;
    let d = &resend(m)["reasoning_details"];
    assert_eq!(d[0]["text"], "");
    assert_eq!(d[0]["signature"], "a");
    assert_eq!(d[1]["signature"], "b");
}

#[tokio::test]
async fn opaque_latest_wins_and_reasoning_text_concatenates() {
    let m = answer(&[
        json!({ "reasoning_text": "A", "reasoning_opaque": "first" }),
        json!({ "reasoning_text": "B" }),
        json!({ "reasoning_opaque": "second", "content": "ok" }),
    ])
    .await;
    let body = resend(m);
    assert_eq!(body["reasoning_text"], "AB");
    assert_eq!(body["reasoning_opaque"], "second");
}

#[tokio::test]
async fn opaque_only_does_not_invent_visible_reasoning() {
    let m = answer(&[json!({ "reasoning_opaque": "hidden", "content": "ok" })]).await;
    let body = resend(m);
    assert_eq!(body["reasoning_opaque"], "hidden");
    assert!(body.get("reasoning_text").is_none());
}

#[tokio::test]
async fn structured_details_take_priority_over_opaque() {
    let m = answer(&[json!({
        "reasoning_text": "text",
        "reasoning_opaque": "hidden",
        "reasoning_details": [{ "type": "reasoning.encrypted", "data": "signature" }],
        "content": "ok"
    })])
    .await;
    let body = resend(m);
    assert_eq!(body["reasoning_details"][0]["data"], "signature");
    assert!(body.get("reasoning_opaque").is_none());
    assert!(body.get("reasoning_text").is_none());
}

#[tokio::test]
async fn interrupted_stream_keeps_opaque_signature() {
    let m = message(
        chat(),
        &[
            delta(json!({ "reasoning_text": "plan" })),
            delta(json!({ "reasoning_opaque": "token" })),
        ],
    )
    .await;
    assert_eq!(m["stopReason"], "error");
    let signature: Value =
        serde_json::from_str(m["content"][0]["thinkingSignature"].as_str().unwrap()).unwrap();
    assert_eq!(signature["reasoning_opaque"], "token");
}

#[tokio::test]
async fn interleaved_tools_have_separate_argument_buffers_and_stable_content_indexes() {
    let bytes = sse(&[
        delta(json!({
            "reasoning": "plan",
            "tool_calls": [{
                "index": 1,
                "id": "b",
                "function": { "name": "echo", "arguments": "{\"n\":" }
            }]
        })),
        delta(json!({
            "content": "working",
            "tool_calls": [{
                "index": 0,
                "id": "a",
                "function": { "name": "echo", "arguments": "{\"n\":" }
            }]
        })),
        delta(json!({
            "tool_calls": [
                { "index": 0, "function": { "arguments": "1}" } },
                { "id": "b", "function": { "arguments": "2}" } }
            ]
        })),
        native("tool_calls", "TOOL_USE"),
    ]);
    let indexes: Vec<_> = decode_bytes(&router(), bytes.chunks(1))
        .into_iter()
        .filter_map(|ev| match ev {
            ProviderEvent::ToolCallDelta { content_index, .. } => Some(content_index),
            _ => None,
        })
        .collect();
    assert_eq!(indexes, [1, 3, 3, 1]);
    let m = replay(router(), bytes).await;
    assert_eq!(m["stopReason"], "toolUse");
    assert_eq!(m["rawStopReason"], "tool_calls.TOOL_USE");
    assert_eq!(m["content"][1]["arguments"]["n"], 2);
    assert_eq!(m["content"][3]["arguments"]["n"], 1);
}

#[tokio::test]
async fn duplicate_or_missing_call_id_fails_the_batch() {
    for calls in [
        json!([
            { "index": 0, "id": "a", "function": { "name": "f" } },
            { "index": 1, "id": "a", "function": { "name": "g" } }
        ]),
        json!([{ "index": 0, "function": { "name": "f" } }]),
    ] {
        let m = message(
            chat(),
            &[delta(json!({ "tool_calls": calls })), stop("tool_calls")],
        )
        .await;
        assert_eq!(m["stopReason"], "error");
    }
}

#[tokio::test]
async fn invalid_arguments_mark_the_call_for_tool_validation() {
    let m = message(
        chat(),
        &[
            delta(json!({
                "tool_calls": [
                    { "index": 0, "id": "bad", "function": { "name": "f", "arguments": "{bad" } }
                ]
            })),
            stop("tool_calls"),
        ],
    )
    .await;
    assert!(m["content"][0]["argumentsError"].is_string());
}

#[tokio::test]
async fn custom_tool_escapes_quotes_and_newlines_across_fragments() {
    let m = message(
        chat(),
        &[
            delta(json!({
                "tool_calls": [
                    { "index": 0, "id": "custom", "custom": { "name": "apply", "input": "a\"" } }
                ]
            })),
            delta(json!({
                "tool_calls": [{ "index": 0, "custom": { "input": "\nb" } }]
            })),
            stop("tool_calls"),
        ],
    )
    .await;
    assert_eq!(m["content"][0]["arguments"], json!({ "input": "a\"\nb" }));
}

// openrouter-cost.test.ts and Lexora providerUsage.ts
async fn accounting(req: Request, usage: Value) -> Value {
    message(
        req,
        &[stop("stop"), json!({ "choices": [], "usage": usage })],
    )
    .await["usage"]
        .take()
}

#[tokio::test]
async fn provider_cost_is_only_used_on_openrouter_or_compatible_endpoint() {
    let mut custom = chat();
    custom.model["baseUrl"] = "https://openrouter.ai/api/v1".into();
    for (req, reported) in [(chat(), false), (custom, true), (router(), true)] {
        let u = accounting(req, json!({ "cost": 0, "is_byok": false })).await;
        assert_eq!(u["cost"]["totalFromProvider"], reported);
        assert_eq!(u["cost"]["total"], 0.0);
    }
}

#[tokio::test]
async fn byok_upstream_cost_total_takes_precedence() {
    let u = accounting(
        router(),
        json!({
            "cost": 0.1,
            "is_byok": true,
            "cost_details": {
                "upstream_inference_cost": 0.9,
                "upstream_inference_prompt_cost": 0.3,
                "upstream_inference_completions_cost": 0.1
            }
        }),
    )
    .await;
    assert_eq!(u["cost"]["total"], 1.0);
    assert_eq!(u["cost"]["totalFromProvider"], true);
}

#[tokio::test]
async fn byok_fallback_adds_both_components() {
    let u = accounting(
        router(),
        json!({
            "cost": 0.1,
            "is_byok": true,
            "cost_details": {
                "upstream_inference_cost": null,
                "upstream_inference_prompt_cost": 0.6,
                "upstream_inference_completions_cost": 0.3
            }
        }),
    )
    .await;
    assert!((u["cost"]["total"].as_f64().unwrap() - 1.).abs() < 1e-10);
}

#[tokio::test]
async fn incomplete_byok_uses_catalog_rate() {
    let mut req = router();
    req.model["cost"] = json!({ "input": 1.0 });
    let u = accounting(
        req,
        json!({ "prompt_tokens": 1000000, "cost": 0.1, "is_byok": true, "cost_details": null }),
    )
    .await;
    assert_eq!(u["cost"]["total"], 1.0);
    assert_eq!(u["cost"]["totalFromProvider"], false);
}

#[tokio::test]
async fn usage_only_trailer_separates_cache_and_avoids_double_counting_reasoning() {
    for (total, output) in [(105, 5), (109, 9), (114, 5)] {
        let u = accounting(
            chat(),
            json!({
                "prompt_tokens": 100,
                "completion_tokens": 5,
                "total_tokens": total,
                "prompt_tokens_details": { "cached_tokens": 12, "cache_write_tokens": 2 },
                "completion_tokens_details": { "reasoning_tokens": 4 }
            }),
        )
        .await;
        assert_eq!(u["input"], 86);
        assert_eq!(u["cacheRead"], 12);
        assert_eq!(u["cacheWrite"], 2);
        assert_eq!(u["reasoning"], 4);
        assert_eq!(u["output"], output);
        assert_eq!(u["totalTokens"], 100 + output);
    }
}

#[tokio::test]
async fn provider_choice_usage_is_a_fallback() {
    let m = message(chat(), &[json!({
        "choices": [{
            "finish_reason": "stop",
            "usage": { "prompt_tokens": 20, "prompt_cache_hit_tokens": 8, "completion_tokens": 9 }
        }]
    })]).await;
    assert_eq!(m["usage"]["input"], 12);
    assert_eq!(m["usage"]["cacheRead"], 8);
    assert_eq!(m["usage"]["output"], 9);
}
