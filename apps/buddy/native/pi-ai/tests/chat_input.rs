//! Ported request cases from Pi 1.10.0 packages/ai/test/openai-completions-*.test.ts.
mod common;
use lexora_pi_ai::{Request, build_request};
use serde_json::{Value, json};

fn chat(compat: Value) -> Request {
    let mut r = common::request("openai-completions");
    r.model["compat"] = compat;
    r.model["reasoning"] = true.into();
    r.model["maxTokens"] = 16384.into();
    r.model["baseUrl"] = "http://localhost:8000/v1".into();
    r
}

fn payload(r: &Request) -> Value {
    build_request(r).unwrap().body
}

fn with_tools(r: &mut Request) {
    r.messages = vec![
        json!({
            "role": "system",
            "content": "Follow instructions.",
            "toolsAdded": [
                {
                    "name": "ping",
                    "description": "Ping",
                    "parameters": { "type": "object", "properties": {} }
                },
                {
                    "name": "read",
                    "description": "Read",
                    "parameters": { "type": "object", "properties": {} }
                }
            ]
        }),
        json!({ "role": "user", "content": "Read the file" }),
    ]
    .into();
}

// tool-choice, vllm-priority, empty-tools
#[test]
fn required_choice_and_non_strict_tools() {
    let mut r = chat(json!({}));
    with_tools(&mut r);
    r.options["toolChoice"] = "required".into();
    let p = payload(&r);
    assert_eq!(p["tool_choice"], "required");
    assert_eq!(p["tools"][0]["function"]["name"], "ping");
    assert!(p["tools"][0]["function"].get("strict").is_none());
}

#[test]
fn none_choice_without_tools() {
    let mut r = chat(json!({}));
    r.options["toolChoice"] = "none".into();
    let p = payload(&r);
    assert_eq!(p["tool_choice"], "none");
    assert!(p.get("tools").is_none());
}

#[test]
fn vllm_zero_and_negative_priority_are_forwarded() {
    for n in [0, -3] {
        assert_eq!(payload(&chat(json!({ "vllmPriority": n })))["priority"], n);
    }
}

#[test]
fn multimodal_user_skips_empty_text_blocks() {
    let mut r = chat(json!({}));
    r.messages = vec![json!({
        "role": "user",
        "content": [
            { "type": "text", "text": "" },
            { "type": "image", "data": "QQ==", "mimeType": "image/png" }
        ]
    })]
    .into();
    assert_eq!(
        payload(&r)["messages"][0]["content"],
        json!([{ "type": "image_url", "image_url": { "url": "data:image/png;base64,QQ==" } }])
    );
}

// cache-control-format
#[test]
fn ephemeral_markers_target_instruction_last_tool_and_last_text() {
    let mut r = chat(json!({ "cacheControlFormat": "anthropic", "supportsDeveloperRole": true }));
    with_tools(&mut r);
    let p = payload(&r);
    assert_eq!(p["messages"][0]["role"], "developer");
    assert!(p["tools"][0].get("cache_control").is_none());
    for v in [
        &p["messages"][0]["content"][0],
        &p["tools"][1],
        &p["messages"][1]["content"][0],
    ] {
        assert_eq!(v["cache_control"], json!({ "type": "ephemeral" }));
    }
}

#[test]
fn openrouter_anthropic_batch_alias_uses_long_cache() {
    let mut r = chat(json!({}));
    r.model["provider"] = "openrouter".into();
    r.model["id"] = "anthropic/claude-sonnet-4.5:batch".into();
    r.options["cacheRetention"] = "long".into();
    assert_eq!(
        payload(&r)["messages"][0]["content"][0]["cache_control"],
        json!({ "type": "ephemeral", "ttl": "1h" })
    );
}

#[test]
fn tool_result_moves_conversation_marker() {
    let mut r = chat(json!({
        "cacheControlFormat": "anthropic",
        "requiresNonNullAssistantContent": true,
        "requiresToolsWithToolHistory": true
    }));
    r.messages = vec![
        json!({ "role": "user", "content": "Read the file" }),
        json!({
            "role": "assistant",
            "content": [{ "type": "toolCall", "name": "read", "id": "c", "arguments": {} }]
        }),
        json!({
            "role": "toolResult",
            "toolName": "read",
            "toolCallId": "c",
            "content": [{ "type": "text", "text": "ok" }]
        }),
    ]
    .into();
    let p = payload(&r);
    assert_eq!(p["messages"][0]["content"], "Read the file");
    assert_eq!(p["messages"][1]["content"], "");
    assert_eq!(
        p["messages"][2]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
    assert_eq!(p["tools"], json!([]));
}

#[test]
fn cache_none_omits_markers_keys_and_affinity() {
    let mut r = chat(json!({
        "cacheControlFormat": "anthropic",
        "sendSessionAffinityHeaders": true,
        "promptCacheKeyMode": "enabled"
    }));
    with_tools(&mut r);
    r.options = json!({ "sessionId": "s", "cacheRetention": "none" });
    let h = build_request(&r).unwrap();
    assert!(!h.body.to_string().contains("cache_control"));
    assert!(h.body.get("prompt_cache_key").is_none());
    assert!(!h.headers.contains_key("session_id"));
}

// prompt-cache
#[test]
fn proxy_key_clamped_to_unicode_scalars() {
    let mut r = chat(json!({ "promptCacheKeyMode": "enabled" }));
    r.options["sessionId"] = "𐐀".repeat(90).into();
    assert_eq!(payload(&r)["prompt_cache_key"], "𐐀".repeat(64));
}

#[test]
fn proxy_auto_key_only_for_long_retention() {
    let mut r = chat(json!({ "supportsLongCacheRetention": true }));
    r.options["sessionId"] = "s".into();
    assert!(payload(&r).get("prompt_cache_key").is_none());
    r.options["cacheRetention"] = "long".into();
    assert_eq!(payload(&r)["prompt_cache_key"], "s");
    r.model["compat"]["promptCacheKeyMode"] = "disabled".into();
    let p = payload(&r);
    assert_eq!(p["prompt_cache_retention"], "24h");
    assert!(p.get("prompt_cache_key").is_none());
}

#[test]
fn openrouter_uses_only_session_id_header() {
    let mut r = chat(json!({}));
    r.model["provider"] = "openrouter".into();
    r.options["sessionId"] = "s".into();
    let h = build_request(&r).unwrap().headers;
    assert_eq!(h["x-session-id"], "s");
    assert!(
        !h.contains_key("x-client-request-id")
            && !h.contains_key("session_id")
            && !h.contains_key("x-session-affinity")
    );
}

#[test]
fn explicit_headers_override_openai_affinity() {
    let mut r = chat(json!({ "sendSessionAffinityHeaders": true }));
    r.options = json!({ "sessionId": "s", "headers": { "X-Client-Request-Id": "request" } });
    let h = build_request(&r).unwrap().headers;
    assert_eq!(h["session_id"], "s");
    assert_eq!(h["x-client-request-id"], "request");
    assert_eq!(h["x-session-affinity"], "s");
}

// thinking-token-budget
#[test]
fn budget_alias_and_model_cap() {
    let mut r = chat(json!({ "supportsThinkingTokenBudget": true }));
    r.options["reasoning"] = "high".into();
    assert_eq!(payload(&r)["thinking_token_budget"], 15360);
    r.options["maxTokens"] = 4096.into();
    assert_eq!(payload(&r)["thinking_token_budget"], 3072);
}

#[test]
fn xhigh_and_max_use_custom_high_budget() {
    let mut r = chat(json!({ "supportsThinkingTokenBudget": true }));
    r.model["thinkingLevelMap"] = json!({ "xhigh": "xhigh", "max": "max" });
    for l in ["xhigh", "max"] {
        r.options = json!({ "reasoning": l, "thinkingBudgets": { "high": 8192 } });
        assert_eq!(payload(&r)["thinking_token_budget"], 8192);
    }
}

#[test]
fn omit_budget_if_off_or_no_answer_room() {
    let mut r = chat(json!({ "supportsThinkingTokenBudget": true }));
    assert!(payload(&r).get("thinking_token_budget").is_none());
    r.options = json!({ "reasoning": "high", "maxTokens": 1024 });
    assert!(payload(&r).get("thinking_token_budget").is_none());
}

#[test]
fn explicit_budget_field_wins_over_alias() {
    for k in ["thinking_budget", "thinking_budget_tokens"] {
        let mut r = chat(json!({
            "thinkingTokenBudgetField": k,
            "supportsThinkingTokenBudget": true
        }));
        r.options = json!({ "reasoning": "medium", "thinkingBudgets": { "medium": 4096 } });
        let p = payload(&r);
        assert_eq!(p[k], 4096);
        assert!(p.get("thinking_token_budget").is_none());
    }
}

#[test]
fn template_resolves_budget_effort_and_static_fields() {
    let mut r = chat(json!({
        "thinkingFormat": "chat-template",
        "chatTemplateKwargs": {
            "enabled": { "$var": "thinking.enabled" },
            "budget": { "$var": "thinking.budget" },
            "effort": { "$var": "thinking.effort", "omitWhenOff": true },
            "preserve": true
        }
    }));
    r.model["thinkingLevelMap"] = json!({ "xhigh": "max" });
    assert_eq!(
        payload(&r)["chat_template_kwargs"],
        json!({ "enabled": false, "preserve": true })
    );
    r.options = json!({ "reasoning": "xhigh", "maxTokens": 4096 });
    let p = payload(&r);
    assert_eq!(
        p["chat_template_kwargs"],
        json!({ "enabled": true, "budget": 3072, "effort": "max", "preserve": true })
    );
    assert!(p.get("reasoning_effort").is_none());
}

#[test]
fn ant_ling_uses_deepseek_without_zai_clear_thinking() {
    let mut r = chat(json!({}));
    r.model["provider"] = "ant-ling".into();
    assert_eq!(payload(&r)["thinking"], json!({ "type": "disabled" }));
    r.options["reasoning"] = "high".into();
    let p = payload(&r);
    assert_eq!(p["thinking"], json!({ "type": "enabled" }));
    assert!(p.get("reasoning_effort").is_none());
    r.model["compat"]["thinkingFormat"] = "ant-ling".into();
    assert_eq!(payload(&r), p);
}
