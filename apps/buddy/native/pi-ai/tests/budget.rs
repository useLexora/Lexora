//! Pi v1.10.0, packages/ai/test. Test names follow the original cases.
mod common;
use common::request;
use lexora_agent_core::Request;
use lexora_pi_ai::{estimate_context_tokens, max_tokens};
use serde_json::{Value, json};

fn assistant(timestamp: u64, total: u64) -> Value {
    json!({
        "role": "assistant",
        "content": [{ "type": "text", "text": "kept" }],
        "stopReason": "stop",
        "timestamp": timestamp,
        "usage": { "input": total, "totalTokens": total }
    })
}

fn user(timestamp: u64, text: &str) -> Value {
    json!({ "role": "user", "content": text, "timestamp": timestamp })
}

fn context(messages: Vec<Value>, window: u64, limit: u64) -> Request {
    let mut req = request("openai-responses");
    req.messages = messages.into();
    req.model["contextWindow"] = json!(window);
    req.model["maxTokens"] = json!(limit);
    req
}

// context-estimate.test.ts
#[test]
fn reserves_3_5_characters_per_token_for_new_text_when_limiting_output() {
    let req = context(
        vec![assistant(100, 2_000), user(200, &"x".repeat(3500))],
        10_000,
        8_000,
    );
    assert_eq!(estimate_context_tokens(&req.messages), 3_000);
    assert_eq!(max_tokens(&req), Some(2_904));
}

#[test]
fn ignores_stale_assistant_usage_after_a_newer_message_is_inserted_before_it() {
    let req = context(
        vec![
            json!({ "role": "system", "content": "system", "timestamp": 0 }),
            user(200, "summary"),
            assistant(100, 9_500),
            user(300, &"x".repeat(4_000)),
        ],
        10_000,
        8_000,
    );
    assert_eq!(estimate_context_tokens(&req.messages), 1_149);
    assert_eq!(max_tokens(&req), Some(4_755));
}

#[test]
fn uses_assistant_usage_again_after_a_response_to_the_inserted_context() {
    let messages = vec![
        user(200, "summary"),
        assistant(100, 9_500),
        user(300, "new prompt"),
        assistant(400, 2_000),
        user(500, "tail"),
    ]
    .into();
    assert_eq!(estimate_context_tokens(&messages), 2_002);
}

// clamp-max-tokens.test.ts
const WINDOW: u64 = 1_048_576;

fn clamp(input: u64, window: u64, max: u64) -> u64 {
    let req = context(vec![user(1, "hi"), assistant(2, input)], window, max);
    max_tokens(&req).unwrap()
}

#[test]
fn leaves_15_percent_of_the_input_unused_so_an_openrouter_overcount_still_fits_10497() {
    let output = clamp(220_815, WINDOW, 943_718);
    assert_eq!(output, WINDOW - 220_815 - 33_123);
    assert!(229_747 + output <= WINDOW);
}

#[test]
fn leaves_at_least_4096_tokens_unused_for_small_inputs() {
    assert_eq!(clamp(10_000, WINDOW, WINDOW), WINDOW - 10_000 - 4096);
}

#[test]
fn keeps_the_model_output_limit_when_it_already_fits() {
    assert_eq!(clamp(100_000, WINDOW, 64_000), 64_000);
}

#[test]
fn sends_up_to_32768_tokens_when_the_proportional_margin_leaves_no_room() {
    assert_eq!(clamp(912_000, WINDOW, 943_718), 32_768);
}

#[test]
fn uses_the_real_room_minus_4096_when_less_than_32768_tokens_fit() {
    assert_eq!(clamp(1_030_000, WINDOW, 943_718), WINDOW - 1_030_000 - 4096);
}

#[test]
fn keeps_only_the_fixed_4096_margin_for_small_windows() {
    assert_eq!(clamp(20_000, 32_768, 32_768), 32_768 - 20_000 - 4096);
}

#[test]
fn sends_1_token_when_the_input_already_exceeds_the_window() {
    assert_eq!(clamp(1_050_000, WINDOW, 943_718), 1);
}

// Additional Rust coverage.
#[test]
fn system_sections_and_tool_deltas_are_rounded_separately_in_utf16() {
    let messages = vec![json!({
        "role": "system",
        "content": [{ "type": "text", "text": "a" }, { "type": "text", "text": "b" }],
        "sections": { "added": "😄", "empty": "", "removed": null },
        "toolsAdded": [{ "name": "甲" }],
        "toolsRemoved": [{ "name": "😀" }]
    })]
    .into();
    assert_eq!(estimate_context_tokens(&messages), 2 + 4 + 5);
}

#[test]
fn counts_images_thinking_and_escaped_tool_arguments() {
    let messages = vec![
        json!({ "role": "user", "content": [{ "type": "image", "data": "AA==" }] }),
        json!({
            "role": "assistant",
            "content": [
                { "type": "thinking", "thinking": "✨文😀" },
                { "type": "toolCall", "name": "读", "arguments": { "x": "😀\"\n" } }
            ]
        }),
        json!({
            "role": "toolResult",
            "content": [{ "type": "text", "text": "x" }, { "type": "image" }]
        }),
    ]
    .into();
    assert_eq!(estimate_context_tokens(&messages), 1372 + 6 + 1372);
}

#[test]
fn usage_falls_back_to_parts_and_ignores_failed_or_empty_samples() {
    let mut valid = assistant(1, 0);
    valid["usage"] = json!({
        "totalTokens": 0,
        "input": 10,
        "output": 20,
        "cacheRead": 30,
        "cacheWrite": 40
    });
    let mut error = assistant(2, 900);
    error["stopReason"] = json!("error");
    let mut aborted = assistant(3, 900);
    aborted["stopReason"] = json!("aborted");
    let history = vec![valid, error, aborted, assistant(4, 0)].into();
    assert_eq!(estimate_context_tokens(&history), 100 + 3 * 2);
}

#[test]
fn output_limit_can_be_omitted_or_overridden() {
    let mut req = request("openai-responses");
    assert_eq!(max_tokens(&req), None);
    req.model["maxTokens"] = json!(4_000);
    req.options["maxTokens"] = json!(2_000);
    assert_eq!(max_tokens(&req), Some(2_000));
    req.model["contextWindow"] = json!(0);
    req.options["maxTokens"] = json!(0);
    assert_eq!(max_tokens(&req), Some(1));
}

#[test]
fn usage_and_margins_handle_out_of_range_provider_counters() {
    let req = context(
        vec![assistant(1, u64::MAX), user(2, "tail")],
        WINDOW,
        WINDOW,
    );
    assert_eq!(estimate_context_tokens(&req.messages), u64::MAX);
    assert_eq!(max_tokens(&req), Some(1));
}
