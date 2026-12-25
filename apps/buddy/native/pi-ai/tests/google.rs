//! Offline ports from earendil-works/pi v1.10.0, packages/ai/test.
//! Adapter and level matrices run against the public HTTP and SSE interfaces.
mod common;
use common::*;
use lexora_agent_core::{ProviderEvent, Request, StopReason};
use lexora_pi_ai::{build_request, decode_bytes};
use serde_json::{Value, json};

const GOOGLE: &str = "google-generative-ai";
const VERTEX: &str = "google-vertex";
const ADAPTERS: [&str; 2] = [GOOGLE, VERTEX];

fn model(api: &str, id: &str) -> Request {
    let mut req = request(api);
    req.model["id"] = id.into();
    req.model["input"] = json!(["text", "image"]);
    req
}

fn turn(req: &Request, content: Value) -> Value {
    json!({
        "role": "assistant",
        "api": req.model["api"],
        "provider": req.model["provider"],
        "model": req.model["id"],
        "content": content
    })
}

fn tool_context(req: &mut Request, params: Value, strict: &str) {
    let mut tool = json!({ "name": "lookup", "description": "Find an item", "parameters": params });
    if !strict.is_empty() {
        tool["constrainedSampling"] = json!({ "type": "json_schema", "strict": strict });
    }
    req.messages = vec![
        json!({ "role": "system", "content": "Be precise", "toolsAdded": [tool] }),
        json!({ "role": "user", "content": "hello" }),
    ]
    .into();
}

// google-vertex-api-key-resolution.test.ts — ADC fallback and real keys.
#[test]
fn vertex_placeholder_credentials_use_the_project_path_and_are_never_sent() {
    for marker in ["<adc>", "gcp-vertex-credentials", ""] {
        let mut req = model(VERTEX, "gemini-3-flash");
        req.model["baseUrl"] = "https://{location}-aiplatform.googleapis.com".into();
        req.options = json!({
            "apiKey": marker,
            "project": "test-project",
            "location": "us-central1",
            "accessToken": "host_token"
        });
        let wire = build_request(&req).unwrap();
        assert_eq!(
            wire.url,
            "https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1/publishers/google/models/gemini-3-flash:streamGenerateContent?alt=sse"
        );
        assert!(!wire.headers.contains_key("x-goog-api-key"));
        assert_eq!(wire.headers["authorization"], "Bearer host_token");
    }
}

#[test]
fn vertex_real_api_keys_select_the_express_endpoint() {
    let mut req = model(VERTEX, "gemini-3-flash");
    req.options["project"] = "ignored".into();
    let wire = build_request(&req).unwrap();
    assert_eq!(
        wire.url,
        "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3-flash:streamGenerateContent?alt=sse"
    );
    assert_eq!(wire.headers["x-goog-api-key"], "test-key");
}

#[test]
fn vertex_custom_base_url_does_not_duplicate_version_or_project() {
    for key in ["test-key", "gcp-vertex-credentials"] {
        for (base, version) in [
            ("https://proxy.invalid", "/v1"),
            (
                "https://proxy.invalid/v1/projects/test/locations/global",
                "",
            ),
            ("https://proxy.invalid/v1beta1", ""),
        ] {
            let mut req = model(VERTEX, "gemini-4-argon");
            req.options = json!({ "apiKey": key, "project": "test", "location": "global" });
            req.model["baseUrl"] = base.into();
            assert_eq!(
                build_request(&req).unwrap().url,
                format!(
                    "{base}{version}/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse"
                )
            );
        }
    }
}

#[test]
fn google_custom_base_and_header_overrides_are_preserved() {
    let mut req = model(GOOGLE, "models/gemini-3-flash");
    req.model["baseUrl"] = "https://proxy.invalid/v1beta/".into();
    req.options["headers"] = json!({ "User-Agent": "custom-agent" });
    let wire = build_request(&req).unwrap();
    assert_eq!(
        wire.url,
        "https://proxy.invalid/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse"
    );
    assert_eq!(wire.headers["user-agent"], "custom-agent");
}

// google-thinking-level-map.test.ts — supported mappings, level/budget selection.
fn thinking(api: &str, id: &str, map: Value, level: &str) -> Request {
    let mut req = model(api, id);
    req.model["reasoning"] = true.into();
    req.model["thinkingLevelMap"] = map;
    if !level.is_empty() {
        req.options["reasoning"] = level.into();
    }
    req
}

fn config(req: &Request) -> Value {
    build_request(req).unwrap().body["generationConfig"]["thinkingConfig"].take()
}

#[test]
fn disabled_thinking_uses_lowest_supported_level_or_zero_budget() {
    for api in ADAPTERS {
        let req = thinking(
            api,
            "gemini-3.8-flash",
            json!({ "off": null, "minimal": null, "low": "low" }),
            "",
        );
        assert_eq!(config(&req), json!({ "thinkingLevel": "LOW" }));
        assert_eq!(
            config(&thinking(api, "gemini-2.5-flash", json!({}), "")),
            json!({ "thinkingBudget": 0 })
        );
    }
}

#[test]
fn native_medium_and_extended_levels_are_discrete_for_new_models() {
    for api in ADAPTERS {
        for id in [
            "gemini-3.1-pro-preview",
            "gemini-4-argon",
            "gemini-4-hydrogen",
            "gemini-flash-latest",
            "gemma-4-31b",
        ] {
            for (level, expected) in [("medium", "MEDIUM"), ("xhigh", "XHIGH"), ("max", "HIGH")] {
                let req = thinking(api, id, json!({ "xhigh": "xhigh", "max": "high" }), level);
                assert_eq!(
                    config(&req),
                    json!({ "includeThoughts": true, "thinkingLevel": expected }),
                    "{api} {id}"
                );
            }
        }
    }
}

#[test]
fn logical_levels_accept_upper_and_lowercase_values_and_reject_unknown_mappings() {
    for level in ["minimal", "low", "medium", "high", "xhigh"] {
        for value in [level.to_owned(), level.to_ascii_uppercase()] {
            for source in ["high", "xhigh", "max"] {
                let req = thinking(
                    GOOGLE,
                    "gemini-3.7-flash",
                    json!({ (source): value }),
                    source,
                );
                assert_eq!(config(&req)["thinkingLevel"], level.to_ascii_uppercase());
            }
        }
    }
    let req = thinking(
        GOOGLE,
        "gemini-3.7-flash",
        json!({ "xhigh": "extreme" }),
        "xhigh",
    );
    assert!(
        build_request(&req)
            .err()
            .unwrap()
            .contains("xhigh -> extreme")
    );
}

#[test]
fn google_25_uses_model_defaults_and_overrides_after_mapping_xhigh_and_max() {
    for api in ADAPTERS {
        for (id, level, budget) in [
            ("gemini-2.5-pro", "xhigh", 32768),
            ("gemini-2.5-flash", "max", 24576),
            ("gemini-2.5-flash-lite", "minimal", 512),
        ] {
            let mut req = thinking(api, id, json!({ "xhigh": "xhigh", "max": "high" }), level);
            assert_eq!(config(&req)["thinkingBudget"], budget);
            req.options["thinkingBudgets"] = json!({ "high": 1234, "minimal": 1234 });
            assert_eq!(config(&req)["thinkingBudget"], 1234);
        }
    }
}

// google-shared-convert-tools.test.ts — const handling and validated mode.
#[test]
fn tool_schema_rewrites_only_schema_positions_without_mutating_original() {
    let mut req = model(GOOGLE, "gemini-3-flash");
    let params = json!({
        "$schema": "draft",
        "type": "object",
        "properties": {
            "const": { "const": 42 },
            "flag": { "const": true },
            "other": { "const": "a", "enum": ["b"] }
        },
        "items": { "oneOf": [{ "const": "value" }] },
        "default": { "const": "raw" },
        "examples": [{ "const": "raw" }]
    });
    tool_context(&mut req, params.clone(), "");
    let wire = build_request(&req).unwrap();
    let converted = &wire.body["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"];
    assert_eq!(converted["properties"]["const"], json!({ "enum": [42] }));
    assert_eq!(converted["items"]["oneOf"][0], json!({ "enum": ["value"] }));
    for key in ["$schema", "default", "examples"] {
        assert_eq!(converted[key], params[key]);
    }
    for key in ["flag", "other"] {
        assert_eq!(converted["properties"][key], params["properties"][key]);
    }
    assert_eq!(req.messages[0]["toolsAdded"][0]["parameters"], params);
}

#[test]
fn schema_maps_do_not_treat_property_names_as_keywords() {
    for key in [
        "properties",
        "patternProperties",
        "$defs",
        "definitions",
        "dependentSchemas",
        "dependencies",
    ] {
        let mut req = model(GOOGLE, "gemini-3-flash");
        tool_context(
            &mut req,
            json!({ (key): { "const": { "const": "x" }, "enum": { "const": 2 } } }),
            "",
        );
        assert_eq!(
            build_request(&req).unwrap().body["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"]
                [key],
            json!({ "const": { "enum": ["x"] }, "enum": { "enum": [2] } })
        );
    }
}

#[test]
fn validated_mode_uses_model_generation_and_compat_overrides() {
    for (id, force, expected) in [
        ("randomprefix-gemini-4-argon", None, true),
        ("vendor-gemini-2.5-flash", None, false),
        ("gemini-3.8-flash", Some(false), false),
        ("other", Some(true), true),
    ] {
        let mut req = model(GOOGLE, id);
        if let Some(strict) = force {
            req.model["compat"] = json!({ "supportsStrictMode": strict });
        }
        tool_context(
            &mut req,
            json!({ "type": "object", "properties": { "q": { "type": "string" } } }),
            "prefer",
        );
        let wire = build_request(&req).unwrap();
        assert_eq!(
            wire.body["toolConfig"]["functionCallingConfig"]["mode"] == "VALIDATED",
            expected
        );
        assert_eq!(
            wire.body["systemInstruction"]["parts"][0]["text"],
            "Be precise"
        );
        for mode in ["none", "any"] {
            req.options["toolChoice"] = mode.into();
            assert_eq!(
                build_request(&req).unwrap().body["toolConfig"]["functionCallingConfig"]["mode"],
                mode.to_uppercase()
            );
        }
    }
}

// google-shared-signed-empty-blocks.test.ts — signed, unsigned and foreign empty blocks.
#[test]
fn signed_empty_thinking_and_text_survive_only_for_the_same_model() {
    let mut req = model(GOOGLE, "gemini-3.8-flash");
    let content = json!([
        { "type": "thinking", "thinking": "", "thinkingSignature": "YQ==" },
        { "type": "text", "text": "", "textSignature": "Yg==" },
        { "type": "text", "text": "" },
        { "type": "thinking", "thinking": " " }
    ]);
    let mut other = turn(&req, content.clone());
    other["model"] = "other".into();
    req.messages = vec![turn(&req, content), other].into();
    assert_eq!(
        build_request(&req).unwrap().body["contents"],
        json!([{
            "role": "model",
            "parts": [
                { "thought": true, "text": "", "thoughtSignature": "YQ==" },
                { "text": "", "thoughtSignature": "Yg==" }
            ]
        }])
    );
}

// google-shared-gemini3-unsigned-tool-call.test.ts — requiresToolCallId and unsigned tool replay.
#[test]
fn tool_ids_and_signatures_are_model_specific_and_parallel_results_share_one_turn() {
    for api in ADAPTERS {
        for (id, include) in [
            ("gemini-2.5-flash", false),
            ("gemini-3.6-flash", true),
            ("randomprefix-gemini-4-argon", true),
            ("vendor-gemini-2.5-flash", false),
            ("claude-sonnet-4-5", true),
            ("gpt-oss-120b", true),
        ] {
            let mut req = model(api, id);
            let calls = json!([
                {
                    "type": "toolCall",
                    "id": "one",
                    "name": "a",
                    "arguments": {},
                    "thoughtSignature": "-_8="
                },
                { "type": "toolCall", "id": "two", "name": "b", "arguments": {} }
            ]);
            req.messages = vec![
                turn(&req, calls),
                json!({
                    "role": "toolResult",
                    "toolCallId": "one",
                    "toolName": "a",
                    "content": []
                }),
                json!({
                    "role": "toolResult",
                    "toolCallId": "two",
                    "toolName": "b",
                    "content": []
                }),
            ]
            .into();
            let wire = build_request(&req).unwrap();
            let turns = wire.body["contents"].as_array().unwrap();
            assert_eq!(turns.len(), 2);
            assert_eq!(turns[0]["parts"][0]["thoughtSignature"], "-_8=");
            assert!(turns[0]["parts"][1].get("thoughtSignature").is_none());
            for (i, expected) in ["one", "two"].into_iter().enumerate() {
                let expected = if include {
                    Value::from(expected)
                } else {
                    Value::Null
                };
                assert_eq!(turns[0]["parts"][i]["functionCall"]["id"], expected);
                assert_eq!(turns[1]["parts"][i]["functionResponse"]["id"], expected);
            }
        }
    }
}

// google-shared-image-tool-result-routing.test.ts — images, prefixed IDs, whitespace-only tool text.
#[test]
fn images_are_nested_only_when_the_model_supports_multimodal_results() {
    for (id, nested) in [
        ("gemini-2.5-flash", false),
        ("gemini-3-pro", true),
        ("vendor-gemini-4-argon", true),
    ] {
        let mut req = model(GOOGLE, id);
        req.messages = vec![json!({
            "role": "toolResult",
            "toolName": "read",
            "toolCallId": "i",
            "content": [
                { "type": "text", "text": "   " },
                { "type": "image", "mimeType": "image/png", "data": "eA==" }
            ]
        })]
        .into();
        let wire = build_request(&req).unwrap();
        let result = &wire.body["contents"][0]["parts"][0]["functionResponse"];
        assert_eq!(result["response"]["output"], "(see attached image)");
        let image = if nested {
            &result["parts"][0]
        } else {
            &wire.body["contents"][1]["parts"][1]
        };
        assert_eq!(image["inlineData"]["data"], "eA==");
    }
}

// google-thinking-signature.test.ts — signatures never turn visible text into thoughts.
#[tokio::test]
async fn only_thought_true_starts_thinking_and_signatures_survive_fragmentation() {
    for api in ADAPTERS {
        let data = sse(&[
            json!({
                "responseId": "answer",
                "candidates": [{
                    "content": {
                        "parts": [{ "text": "a", "thought": true, "thoughtSignature": "old" }]
                    }
                }]
            }),
            json!({
                "responseId": "changed",
                "candidates": [{
                    "content": {
                        "parts": [
                            { "text": "b", "thought": true, "thoughtSignature": "new" },
                            { "text": "c", "thoughtSignature": "sig" },
                            { "text": "d", "thoughtSignature": "" },
                            { "text": "e" }
                        ]
                    },
                    "finishReason": "STOP"
                }]
            }),
            json!({
                "usageMetadata": {
                    "promptTokenCount": 18,
                    "cachedContentTokenCount": 8,
                    "candidatesTokenCount": 4,
                    "thoughtsTokenCount": 3,
                    "totalTokenCount": 25
                }
            }),
        ]);
        let reply = replay(request(api), data).await;
        assert_eq!(reply["responseId"], "answer");
        assert_eq!(
            reply["content"],
            json!([
                { "type": "thinking", "thinking": "ab", "thinkingSignature": "new" },
                { "type": "text", "text": "cde", "textSignature": "sig" }
            ])
        );
        assert_eq!(reply["usage"]["cacheRead"], 8);
        assert_eq!(reply["usage"]["input"], 10);
        assert_eq!(reply["usage"]["output"], 7);
        assert_eq!(reply["usage"]["reasoning"], 3);
        assert_eq!(reply["usage"]["totalTokens"], 25);
    }
}

// google-raw-stop-reason.test.ts — errors and tool-call finish precedence.
#[tokio::test]
async fn google_policy_and_malformed_reasons_remain_distinguishable() {
    for api in ADAPTERS {
        for reason in ["SAFETY", "MALFORMED_FUNCTION_CALL", "MALFORMED_RESPONSE"] {
            let bytes = sse(&[json!({ "candidates": [{ "finishReason": reason }] })]);
            let reply = replay(request(api), bytes).await;
            assert_eq!(reply["rawStopReason"], reason);
            assert_eq!(reply["stopReason"], "error");
            assert_eq!(
                reply["errorMessage"],
                format!("Provider stopped with: {reason}")
            );
        }
    }
}

#[tokio::test]
async fn tooling_preserves_max_tokens_as_length_and_maps_stop_to_tool_use() {
    for api in ADAPTERS {
        for (reason, stop) in [("MAX_TOKENS", "length"), ("STOP", "toolUse")] {
            let call = json!({
                "functionCall": { "id": "dup", "name": "lookup", "args": { "n": 1 } },
                "thoughtSignature": "YWJj"
            });
            let bytes = sse(&[json!({
                "candidates": [{
                    "content": {
                        "parts": [call, call, { "functionCall": { "name": "lookup" } }]
                    },
                    "finishReason": reason
                }]
            })]);
            let reply = replay(request(api), bytes).await;
            assert_eq!(reply["rawStopReason"], reason);
            assert_eq!(reply["stopReason"], stop);
            let calls = reply["content"].as_array().unwrap();
            assert_eq!(calls.len(), 3);
            assert_eq!(calls[0]["id"], "dup");
            assert_eq!(calls[0]["thoughtSignature"], "YWJj");
            assert_eq!(calls[1]["arguments"], json!({ "n": 1 }));
            assert_ne!(calls[0]["id"], calls[1]["id"]);
            assert_ne!(calls[1]["id"], calls[2]["id"]);
        }
    }
}

// google-stop-reason-continuation.test.ts — no implicit continuation.
#[test]
fn continuation_ends_once_as_length() {
    for api in ADAPTERS {
        let bytes = sse(&[json!({
            "candidates": [{ "finishReason": "CONTINUATION", "continuationToken": "ignored" }]
        })]);
        let events = decode_bytes(&request(api), bytes.chunks(1));
        assert!(matches!(
            events.last(),
            Some(ProviderEvent::Finish {
                reason: StopReason::Length,
                ..
            })
        ));
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, ProviderEvent::Finish { .. }))
                .count(),
            1
        );
    }
}

// google-stream-errors.test.ts — distinguishes a blocked prompt from an empty stream.
#[tokio::test]
async fn blocked_and_empty_google_streams_have_distinct_diagnostics() {
    for (api, name) in [(GOOGLE, "Google"), (VERTEX, "Google Vertex")] {
        let bytes = sse(&[json!({
            "promptFeedback": {
                "blockReason": "PROHIBITED_CONTENT",
                "blockReasonMessage": "Blocked by policy",
                "safetyRatings": [
                    { "category": "HARM_CATEGORY_SEXUALLY_EXPLICIT", "probability": "HIGH" }
                ]
            }
        })]);
        let blocked = replay(request(api), bytes).await;
        assert_eq!(blocked["stopReason"], "error");
        assert_eq!(
            blocked["errorMessage"],
            format!(
                "{name} prompt blocked: PROHIBITED_CONTENT. Blocked by policy. Safety rating: HARM_CATEGORY_SEXUALLY_EXPLICIT (HIGH)"
            )
        );
        let empty = replay(request(api), Vec::new()).await;
        assert_eq!(empty["stopReason"], "error");
        assert_eq!(
            empty["errorMessage"],
            format!("{name} stream ended without a finish reason after receiving 0 chunks")
        );
    }
}

#[tokio::test]
async fn mixed_part_preserves_both_text_and_tool_call() {
    let bytes = sse(&[json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {
                "parts": [{
                    "text": "checking",
                    "functionCall": { "name": "lookup", "id": "c", "args": { "q": "x" } }
                }]
            }
        }]
    })]);
    let reply = replay(request(GOOGLE), bytes).await;
    assert_eq!(reply["content"][0]["text"], "checking");
    assert_eq!(reply["content"][1]["arguments"]["q"], "x");
    assert_eq!(reply["stopReason"], "toolUse");
}
