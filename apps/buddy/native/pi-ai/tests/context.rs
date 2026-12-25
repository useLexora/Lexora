//! Offline request projections for earendil-works/pi v1.10.0 packages/ai/test.
//! Inspect the final provider payload, with no network or credential lookup.
mod common;
use common::request;
use lexora_pi_ai::{Request, build_request, calculate_cost};
use serde_json::{Value, json};

const CHAT: &str = "openai-completions";
const RESPONSES: &str = "openai-responses";
const CLAUDE: &str = "anthropic-messages";

fn user(text: &str) -> Value {
    json!({ "role": "user", "content": text })
}

fn call(id: &str, name: &str, args: Value) -> Value {
    json!({ "type": "toolCall", "id": id, "name": name, "arguments": args })
}

fn result(id: &str, name: &str, text: &str) -> Value {
    json!({
        "role": "toolResult",
        "toolCallId": id,
        "toolName": name,
        "isError": false,
        "content": [{ "type": "text", "text": text }]
    })
}

fn payload(mut req: Request, messages: Vec<Value>) -> Value {
    req.messages = messages.into();
    build_request(&req).unwrap().body
}

// transform-messages-copilot-openai-to-anthropic.test.ts
fn copilot(content: Vec<Value>, tail: Vec<Value>) -> Value {
    let mut req = request(CLAUDE);
    req.model["id"] = "claude-sonnet-4.6".into();
    req.model["provider"] = "github-copilot".into();
    req.model["reasoning"] = true.into();
    req.options["cacheRetention"] = "none".into();
    let mut messages = vec![
        user("run commands"),
        json!({
            "role": "assistant",
            "provider": "github-copilot",
            "api": RESPONSES,
            "model": "gpt-5",
            "content": content,
            "stopReason": "toolUse"
        }),
    ];
    messages.extend(tail);
    payload(req, messages)["messages"].take()
}

#[test]
fn removes_thought_signature_from_tool_calls_when_migrating_between_models() {
    let mut tool = call("call_123", "bash", json!({ "command": "ls" }));
    tool["thoughtSignature"] =
        json!({ "type": "reasoning.encrypted", "id": "call_123", "data": "encrypted" })
            .to_string()
            .into();
    let messages = copilot(vec![tool], vec![result("call_123", "bash", "output")]);
    assert_eq!(
        messages[1]["content"],
        json!([
            { "type": "tool_use", "id": "call_123", "name": "bash", "input": { "command": "ls" } }
        ])
    );
    assert_eq!(messages[2]["content"][0]["tool_use_id"], "call_123");
    assert!(!messages.to_string().contains("encrypted"));
}

#[test]
fn adds_synthetic_tool_results_for_trailing_orphaned_tool_calls() {
    let messages = copilot(
        vec![call(
            "call_123|fc_123",
            "read",
            json!({ "path": "README.md" }),
        )],
        vec![],
    );
    assert_eq!(messages[1]["content"][0]["id"], "call_123_fc_123");
    assert_eq!(
        messages[2],
        json!({
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": "call_123_fc_123",
                "is_error": true,
                "content": "No result provided"
            }]
        })
    );
}

#[test]
fn adds_synthetic_results_only_for_trailing_calls_still_missing_results() {
    let messages = copilot(
        vec![
            call("call_1|fc_1", "read", json!({ "path": "README.md" })),
            call("call_2|fc_2", "bash", json!({ "command": "pwd" })),
        ],
        vec![result("call_1|fc_1", "read", "done")],
    );
    assert_eq!(
        messages[2]["content"],
        json!([
            {
                "type": "tool_result",
                "tool_use_id": "call_1_fc_1",
                "is_error": false,
                "content": "done"
            },
            {
                "type": "tool_result",
                "tool_use_id": "call_2_fc_2",
                "is_error": true,
                "content": "No result provided"
            }
        ])
    );
}

// transform-messages-cross-model-thinking.test.ts (#10995)
const KIMI: &str = "moonshotai/Kimi-K3";
const GLM: &str = "zai-org/GLM-5.3";

fn kimi() -> Request {
    let mut req = request(CHAT);
    req.model["provider"] = "sference".into();
    req.model["baseUrl"] = "https://api.sference.com/v1".into();
    req.model["id"] = KIMI.into();
    req.model["reasoning"] = true.into();
    req
}

fn reply(model: &str, thought: &str, visible: &str) -> Value {
    json!({
        "role": "assistant",
        "api": CHAT,
        "provider": "sference",
        "model": model,
        "stopReason": "stop",
        "content": [
            { "type": "thinking", "thinking": thought, "thinkingSignature": "reasoning_content" },
            { "type": "text", "text": visible }
        ]
    })
}

#[test]
fn does_not_send_another_models_readable_thinking_as_text() {
    let mut assistant = reply(
        GLM,
        "private proxy and TLS reasoning",
        "Let me check the TLS versions.",
    );
    assistant["stopReason"] = "toolUse".into();
    assistant["content"].as_array_mut().unwrap().push(call(
        "call_1",
        "bash",
        json!({ "command": "curl -v" }),
    ));
    let body = payload(
        kimi(),
        vec![
            user("Why does curl work but node fails?"),
            assistant,
            result("call_1", "bash", "TLSv1.2"),
        ],
    );
    let assistant = &body["messages"][1];
    assert_eq!(assistant["content"], "Let me check the TLS versions.");
    assert_eq!(assistant["tool_calls"][0]["id"], "call_1");
    assert_eq!(assistant["tool_calls"][0]["function"]["name"], "bash");
    assert!(!body.to_string().contains("private proxy"));
}

#[test]
fn keeps_thinking_only_from_the_target_model_when_models_alternate() {
    let body = payload(
        kimi(),
        vec![
            user("1"),
            reply(KIMI, "kimi 1", "a"),
            user("2"),
            reply(GLM, "glm 1", "b"),
            user("3"),
            reply(KIMI, "kimi 2", "c"),
            user("4"),
            reply(GLM, "glm 2", "d"),
            user("hi"),
        ],
    );
    let messages = &body["messages"];
    for (i, thought, visible) in [
        (1, Some("kimi 1"), "a"),
        (3, None, "b"),
        (5, Some("kimi 2"), "c"),
        (7, None, "d"),
    ] {
        assert_eq!(messages[i]["content"], visible);
        assert_eq!(messages[i]["reasoning_content"].as_str(), thought);
    }
}

// tool-call-without-result.test.ts — the original makes two live calls. Use a
// fixed first reply, then check the actual second HTTP body for each protocol.
fn interrupted(api: &str) -> Value {
    let mut req = request(api);
    req.options["cacheRetention"] = "none".into();
    payload(
        req,
        vec![
            json!({
                "role": "system",
                "content": "Use the calculate tool.",
                "toolsAdded": [{
                    "name": "calculate",
                    "description": "Evaluate expressions",
                    "parameters": {
                        "type": "object",
                        "properties": { "expression": { "type": "string" } },
                        "required": ["expression"]
                    }
                }]
            }),
            user("Please calculate 25 * 18 using the calculate tool."),
            json!({
                "role": "assistant",
                "provider": "test",
                "api": api,
                "model": "test-model",
                "stopReason": "toolUse",
                "content": [call("calc12345", "calculate", json!( { "expression": "25 * 18" } ))]
            }),
            user("Never mind, just tell me what is 2+2?"),
        ],
    )
}

#[test]
fn interrupted_calls_get_a_result_before_the_next_user_message_across_protocols() {
    for (api, key) in [
        (CHAT, "messages"),
        (RESPONSES, "input"),
        (CLAUDE, "messages"),
        ("bedrock-converse-stream", "messages"),
        ("google-generative-ai", "contents"),
        ("google-vertex", "contents"),
        ("mistral-conversations", "messages"),
    ] {
        let wire = interrupted(api);
        let messages = wire[key].as_array().unwrap();
        let tail = &messages[messages.len() - 3..];
        let (invocation, answer, next) = (&tail[0], &tail[1], &tail[2]);
        assert!(
            invocation.to_string().contains("calculate"),
            "{api}: {wire}"
        );
        assert_eq!(
            wire.to_string().matches("No result provided").count(),
            1,
            "{api}"
        );
        assert!(
            answer.to_string().contains("No result provided"),
            "{api}: {wire}"
        );
        assert_eq!(next["role"], "user", "{api}");
        assert!(next.to_string().contains("2+2?"), "{api}");
        match api {
            CHAT | "mistral-conversations" => {
                assert_eq!(answer["tool_call_id"], invocation["tool_calls"][0]["id"])
            }
            RESPONSES => assert_eq!(answer["call_id"], invocation["call_id"]),
            CLAUDE => assert_eq!(answer["content"][0]["is_error"], true),
            "bedrock-converse-stream" => {
                assert_eq!(answer["content"][0]["toolResult"]["status"], "error")
            }
            _ => assert_eq!(
                answer["parts"][0]["functionResponse"]["response"]["error"],
                "No result provided"
            ),
        }
    }
}

#[test]
fn system_updates_between_a_call_and_its_result_never_duplicate_the_result() {
    let messages = vec![
        user("read"),
        json!({ "role": "assistant", "content": [call("x", "read", json!( {  } ))] }),
        json!({ "role": "system", "content": "updated instructions" }),
        result("x", "read", "found"),
        user("go on"),
    ];
    let wire = payload(request(CHAT), messages);
    let messages = wire["messages"].as_array().unwrap();
    assert_eq!(messages.iter().filter(|m| m["role"] == "tool").count(), 1);
    assert_eq!(
        messages.iter().find(|m| m["role"] == "tool").unwrap()["content"],
        "found"
    );
    assert!(!wire.to_string().contains("No result provided"));
}

#[test]
fn error_and_aborted_assistants_do_not_leave_orphans_or_incomplete_text() {
    for stop in ["error", "aborted"] {
        let body = payload(
            request(CHAT),
            vec![
                user("first"),
                json!({
                    "role": "assistant",
                    "stopReason": stop,
                    "content": [
                        { "type": "text", "text": "partial" },
                        call("x", "read", json!( {  } ))
                    ]
                }),
                user("retry"),
            ],
        );
        assert_eq!(body["messages"], json!([user("first"), user("retry")]));
    }
}

#[test]
fn missing_and_null_content_from_untyped_callers_can_be_replayed() {
    let body = payload(
        request(CHAT),
        vec![
            json!({ "role": "user", "content": null }),
            json!({ "role": "assistant" }),
            json!({ "role": "assistant", "content": [call("x", "read", json!( {  } ))] }),
            json!({ "role": "toolResult", "toolCallId": "x", "toolName": "read", "content": null }),
            user("continue"),
        ],
    );
    assert_eq!(body["messages"].as_array().unwrap().len(), 3);
    assert_eq!(body["messages"][1]["content"], "(no tool output)");
}

#[test]
fn non_vision_history_collapses_adjacent_images_but_preserves_intervening_text() {
    let mut req = request(CHAT);
    req.model["input"] = json!(["text"]);
    let image = json!({ "type": "image", "mimeType": "image/png", "data": "cGl4ZWw=" });
    let user_marker = "(image omitted: model does not support images)";
    let tool_marker = "(tool image omitted: model does not support images)";
    let body = payload(
        req,
        vec![
            json!({
                "role": "user",
                "content": [image, image, { "type": "text", "text": "compare" }, image]
            }),
            json!({ "role": "assistant", "content": [call("x", "inspect", json!( {  } ))] }),
            json!({
                "role": "toolResult",
                "toolCallId": "x",
                "toolName": "inspect",
                "content": [
                    { "type": "text", "text": tool_marker },
                    image,
                    image,
                    { "type": "text", "text": "caption" },
                    image
                ]
            }),
        ],
    );
    assert_eq!(
        body["messages"][0]["content"],
        json!([
            { "type": "text", "text": user_marker },
            { "type": "text", "text": "compare" },
            { "type": "text", "text": user_marker }
        ])
    );
    assert_eq!(
        body["messages"][2]["content"],
        format!("{tool_marker}\ncaption\n{tool_marker}")
    );
    assert!(!body.to_string().contains("cGl4ZWw="));
}

// transcript-tool-changes.test.ts — transports without native tool updates.
fn tool(name: &str) -> Value {
    json!({
        "name": name,
        "description": format!("{name} tool"),
        "parameters": { "type": "object", "properties": {} }
    })
}

const FOLDED: &str = "base prompt\n\nupdated guidance\n\n<rules>\nnew rules\n</rules>";

fn folded(api: &str, provider: &str, id: &str, compat: Value) -> Value {
    let mut req = request(api);
    req.model["id"] = id.into();
    req.model["provider"] = provider.into();
    req.model["compat"] = compat;
    req.model["reasoning"] = (api != CHAT).into();
    payload(
        req,
        vec![
            json!({
                "role": "system",
                "content": "base prompt",
                "sections": {
                    "rules": "<rules>\nold rules\n</rules>",
                    "docs": "<docs>\nread docs\n</docs>"
                },
                "toolsAdded": [tool("base_tool")],
                "timestamp": 0
            }),
            user("before"),
            json!({
                "role": "system",
                "content": "updated guidance",
                "sections": { "rules": "<rules>\nnew rules\n</rules>", "docs": null },
                "toolsRemoved": [{ "name": "base_tool" }],
                "toolsAdded": [tool("late_tool")],
                "timestamp": 2
            }),
        ],
    )
}

#[test]
fn folds_anthropic_updates_into_the_system_prompt_without_native_support() {
    let body = folded(CLAUDE, "anthropic", "claude-sonnet-4-5", json!({}));
    assert_eq!(body["system"][0]["text"], FOLDED);
    assert_eq!(body["tools"].as_array().unwrap().len(), 1);
    assert_eq!(body["tools"][0]["name"], "late_tool");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1);
    assert_eq!(body["messages"][0]["role"], "user");
}

#[test]
fn requires_both_anthropic_capabilities_for_native_tool_changes() {
    let body = folded(
        CLAUDE,
        "anthropic",
        "claude-opus-5",
        json!({ "supportsMidConvoToolChanges": true }),
    );
    assert_eq!(body["tools"].as_array().unwrap().len(), 1);
    assert_eq!(body["tools"][0]["name"], "late_tool");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1);
    assert_eq!(body["messages"][0]["role"], "user");
}

#[test]
fn folds_openai_compatible_updates_into_the_system_prompt_without_native_support() {
    let body = folded(CHAT, "custom-provider", "custom-model", json!({}));
    assert_eq!(body["tools"].as_array().unwrap().len(), 1);
    assert_eq!(body["tools"][0]["function"]["name"], "late_tool");
    assert_eq!(
        body["messages"],
        json!([{ "role": "system", "content": FOLDED }, user("before")])
    );
}

#[test]
fn keeps_kimi_coding_highspeed_additions_in_top_level_tools() {
    let mut req = request(CHAT);
    req.model["provider"] = "kimi-coding".into();
    req.model["id"] = "kimi-for-coding-highspeed".into();
    let body = payload(
        req,
        vec![
            json!({
                "role": "system",
                "content": "base prompt",
                "toolsAdded": [tool("base_tool")]
            }),
            user("before"),
            json!({
                "role": "system",
                "content": "updated guidance",
                "toolsAdded": [tool("late_tool")]
            }),
        ],
    );
    let names: Vec<_> = body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| &t["function"]["name"])
        .collect();
    assert_eq!(names, ["base_tool", "late_tool"]);
    assert!(
        body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m.get("tools").is_none())
    );
}

#[test]
fn resolves_the_top_level_boundary_after_removal_readdition_and_redefinition() {
    let mut changed = tool("late_tool");
    changed["description"] = "changed".into();
    let history = [
        json!({
            "role": "system",
            "content": "base prompt",
            "toolsAdded": [tool("base_tool"), tool("drop_tool")]
        }),
        json!({ "role": "system", "content": "", "toolsRemoved": [{ "name": "drop_tool" }] }),
        json!({ "role": "system", "content": "", "toolsAdded": [tool("drop_tool")] }),
        json!({ "role": "system", "content": "", "toolsAdded": [tool("late_tool")] }),
        json!({ "role": "system", "content": "", "toolsAdded": [changed] }),
    ];
    for (i, count) in [2, 1, 2, 3, 3].into_iter().enumerate() {
        let mut messages = history[..=i].to_vec();
        messages.push(user("go"));
        let body = payload(request(CHAT), messages);
        assert_eq!(body["tools"].as_array().unwrap().len(), count);
        assert_eq!(body["tools"][0]["function"]["name"], "base_tool");
        if i > 2 {
            assert_eq!(body["tools"][1]["function"]["name"], "drop_tool");
            assert_eq!(
                body["tools"][2]["function"]["description"],
                if i == 3 { "late_tool tool" } else { "changed" }
            );
        }
    }
}

fn close(actual: &Value, expected: f64) {
    assert!(
        (actual.as_f64().unwrap() - expected).abs() < 1e-12,
        "expected {expected}, got {actual}"
    );
}

// models-runtime.test.ts — direct ports of the three calculateCost cases.
#[test]
fn applies_request_wide_pricing_tiers_above_the_configured_input_threshold() {
    let rates = json!({
        "input": 5,
        "output": 30,
        "cacheRead": 0.5,
        "cacheWrite": 6.25,
        "tiers": [{
            "inputTokensAbove": 272000,
            "input": 10,
            "output": 45,
            "cacheRead": 1,
            "cacheWrite": 12.5
        }]
    });
    for (write, expected) in [(0, [1., 3., 0.036, 0.]), (1, [2., 4.5, 0.072, 0.0000125])] {
        let usage = json!({
            "input": 200000,
            "output": 100000,
            "cacheRead": 72000,
            "cacheWrite": write
        });
        let cost = calculate_cost(&rates, &usage, 1., None);
        for (key, price) in ["input", "output", "cacheRead", "cacheWrite"]
            .into_iter()
            .zip(expected)
        {
            close(&cost[key], price);
        }
    }
}

#[test]
fn prices_image_tokens_at_the_image_rate_and_other_output_at_the_output_rate() {
    let mut rates = json!({
        "input": 2,
        "output": 12,
        "imageOutput": 120,
        "cacheRead": 0.2,
        "cacheWrite": 0.375
    });
    let mut usage = json!({ "input": 10, "output": 1370, "reasoning": 250 });
    let total = calculate_cost(&rates, &usage, 1., None);
    close(&total["output"], 0.1644);
    usage["imageOutput"] = 5000.into();
    close(&calculate_cost(&rates, &usage, 1., None)["output"], 0.1644);
    usage["imageOutput"] = 1120.into();
    close(&calculate_cost(&rates, &usage, 1., None)["total"], 0.13742);
    rates.as_object_mut().unwrap().shift_remove("imageOutput");
    close(&calculate_cost(&rates, &usage, 1., None)["output"], 0.01644);
}

#[test]
fn marks_catalog_derived_totals_as_not_provider_reported() {
    let usage = json!({ "input": 1_000_000, "cost": { "total": 9, "totalFromProvider": true } });
    let cost = calculate_cost(&json!({ "input": 2 }), &usage, 1., None);
    assert_eq!(cost["totalFromProvider"], false);
    close(&cost["total"], 2.);
}

// model-cost-tiers.test.ts exercises catalog generation upstream. Use its
// expected catalog entries here as inputs to the runtime pricing boundary.
#[test]
fn openrouter_prompt_length_tiers_change_all_rates_only_above_the_threshold() {
    let rates = json!({
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.125,
        "tiers": [{
            "inputTokensAbove": 100000,
            "input": 0.5,
            "output": 2.5,
            "cacheRead": 0.05,
            "cacheWrite": 0.625
        }]
    });
    for (read, expected) in [
        (10000, [0.008, 0.005, 0.0001, 0.00125]),
        (10001, [0.04, 0.025, 0.00050005, 0.00625]),
    ] {
        let usage = json!({
            "input": 80000,
            "cacheRead": read,
            "cacheWrite": 10000,
            "output": 10000
        });
        let cost = calculate_cost(&rates, &usage, 1., None);
        for (key, price) in ["input", "output", "cacheRead", "cacheWrite"]
            .into_iter()
            .zip(expected)
        {
            close(&cost[key], price);
        }
    }
}

#[test]
fn openrouter_tiers_preserve_the_catalogs_inherited_cache_rates() {
    let rates = json!({
        "input": 2,
        "output": 12,
        "cacheRead": 0.2,
        "cacheWrite": 0.375,
        "tiers": [{
            "inputTokensAbove": 200000,
            "input": 4,
            "output": 18,
            "cacheRead": 0.2,
            "cacheWrite": 0.375
        }]
    });
    let cost = calculate_cost(
        &rates,
        &json!({ "input": 200000, "cacheRead": 10000, "cacheWrite": 10000 }),
        1.,
        None,
    );
    close(&cost["input"], 0.8);
    close(&cost["cacheRead"], 0.002);
    close(&cost["cacheWrite"], 0.00375);
}

#[test]
fn vercel_uses_the_highest_active_bracket_regardless_of_tier_order() {
    let rates = json!({
        "input": 1,
        "output": 5,
        "cacheRead": 0.2,
        "cacheWrite": 0,
        "tiers": [
            {
                "inputTokensAbove": 128000,
                "input": 3,
                "output": 15,
                "cacheRead": 0.2,
                "cacheWrite": 0
            },
            {
                "inputTokensAbove": 32000,
                "input": 1.8,
                "output": 9,
                "cacheRead": 0.2,
                "cacheWrite": 0
            },
        ]
    });
    for (input, rate, output) in [
        (32000, 1., 5.),
        (32001, 1.8, 9.),
        (128000, 1.8, 9.),
        (128001, 3., 15.),
    ] {
        let cost = calculate_cost(
            &rates,
            &json!({
                "input": input,
                "output": 1_000_000
            }),
            1.,
            None,
        );
        close(&cost["input"], rate * f64::from(input) / 1e6);
        close(&cost["output"], output);
    }
}

#[test]
fn openrouter_and_vercel_catalogs_without_tiers_use_base_rates() {
    for (input, output) in [(0.132, 0.528), (3., 15.)] {
        let rates = json!({ "input": input, "output": output, "cacheRead": 0, "cacheWrite": 0 });
        let cost = calculate_cost(
            &rates,
            &json!({ "input": 1_000_000, "output": 1_000_000 }),
            1.,
            None,
        );
        close(&cost["input"], input);
        close(&cost["output"], output);
        close(&cost["total"], input + output);
    }
}
