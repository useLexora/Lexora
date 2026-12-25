//! Adapted from earendil-works/pi v1.10.0 packages/ai/test/bedrock-*.test.ts.
//! The upstream tests mock SDK events. Feed the same payloads as binary
//! frames to exercise header parsing, CRC validation, and chunk boundaries.
mod common;
use common::*;
use lexora_pi_ai::{ProviderEvent, Request, StopReason, build_request, decode_bytes};
use serde_json::{Value, json};

fn req() -> Request {
    request("bedrock-converse-stream")
}

fn frame(kind: &str, data: Value) -> Vec<u8> {
    let mut headers = Vec::new();
    let exception = kind.ends_with("Exception");
    let ty = if exception { "exception" } else { "event" };
    let key = if exception {
        ":exception-type"
    } else {
        ":event-type"
    };
    for (name, value) in [
        (":message-type", ty),
        (key, kind),
        (":content-type", "application/json"),
    ] {
        headers.push(name.len() as u8);
        headers.extend(name.as_bytes());
        headers.push(7);
        headers.extend((value.len() as u16).to_be_bytes());
        headers.extend(value.as_bytes());
    }
    let payload = data.to_string();
    let mut bytes = ((16 + headers.len() + payload.len()) as u32)
        .to_be_bytes()
        .to_vec();
    bytes.extend((headers.len() as u32).to_be_bytes());
    bytes.extend(crc32fast::hash(&bytes).to_be_bytes());
    bytes.extend(headers);
    bytes.extend(payload.as_bytes());
    bytes.extend(crc32fast::hash(&bytes).to_be_bytes());
    bytes
}

fn start() -> Vec<u8> {
    frame("messageStart", json!({ "role": "assistant" }))
}

fn stop(reason: &str) -> Vec<u8> {
    frame("messageStop", json!({ "stopReason": reason }))
}

fn close(index: u32) -> Vec<u8> {
    frame("contentBlockStop", json!({ "contentBlockIndex": index }))
}

fn change(i: u32, v: Value) -> Vec<u8> {
    frame(
        "contentBlockDelta",
        json!({ "contentBlockIndex": i, "delta": v }),
    )
}

fn redacted(data: &str) -> Vec<u8> {
    change(
        0,
        json!({ "reasoningContent": { "redactedContent": data } }),
    )
}

// bedrock-raw-stop-reason.test.ts
#[tokio::test]
async fn preserves_raw_bedrock_stop_reasons_for_successful_stops() {
    for (raw, expected) in [
        ("end_turn", "stop"),
        ("stop_sequence", "stop"),
        ("max_tokens", "length"),
        ("model_context_window_exceeded", "length"),
        ("tool_use", "toolUse"),
    ] {
        let m = replay(req(), [start(), stop(raw)].concat()).await;
        assert_eq!(m["stopReason"], expected);
        assert_eq!(m["rawStopReason"], raw);
    }
}

#[tokio::test]
async fn preserves_raw_bedrock_stop_reasons_for_provider_error_stops() {
    let m = replay(req(), [start(), stop("guardrail_intervened")].concat()).await;
    assert_eq!(m["stopReason"], "error");
    assert_eq!(m["rawStopReason"], "guardrail_intervened");
    assert_eq!(
        m["errorMessage"],
        "Provider stopped with: guardrail_intervened"
    );
}

// bedrock-cache-write-1h-cost.test.ts
#[tokio::test]
async fn prices_1h_cache_details_at_twice_input_while_preserving_total_cache_write() {
    let mut r = req();
    r.model["cost"] = json!({ "input": 5, "cacheWrite": 6.25 });
    let metadata = frame(
        "metadata",
        json!({
            "usage": {
                "inputTokens": 2,
                "outputTokens": 3,
                "totalTokens": 1000005,
                "cacheWriteInputTokens": 1000000,
                "cacheDetails": [
                    { "ttl": "5m", "inputTokens": 600000 },
                    { "ttl": "1h", "inputTokens": 400000 }
                ]
            }
        }),
    );
    let m = replay(r, [start(), stop("end_turn"), metadata].concat()).await;
    assert_eq!(m["usage"]["cacheWrite"], 1000000);
    assert_eq!(m["usage"]["cacheWrite1h"], 400000);
    assert_eq!(m["usage"]["totalTokens"], 1000005);
    assert_eq!(m["usage"]["cost"]["cacheWrite"], 7.75);
}

// bedrock-redacted-reasoning.test.ts
#[tokio::test]
async fn preserves_encrypted_reasoning_payload_on_assistant_message() {
    let m = replay(
        req(),
        [start(), redacted("AQID"), close(0), stop("end_turn")].concat(),
    )
    .await;
    assert_eq!(m["stopReason"], "stop");
    assert_eq!(
        m["content"][0],
        json!({
            "type": "thinking",
            "thinking": "[Reasoning redacted]",
            "thinkingSignature": "AQID",
            "redacted": true
        })
    );
}

#[tokio::test]
async fn encodes_the_payload_without_content_block_stop() {
    let m = replay(
        req(),
        [start(), redacted("AQID"), stop("end_turn")].concat(),
    )
    .await;
    assert_eq!(m["stopReason"], "stop");
    assert_eq!(m["content"][0]["thinkingSignature"], "AQID");
}

#[tokio::test]
async fn joins_encrypted_reasoning_split_across_deltas() {
    let m = replay(
        req(),
        [
            start(),
            redacted("AQ=="),
            redacted("AgM="),
            close(0),
            stop("end_turn"),
        ]
        .concat(),
    )
    .await;
    assert_eq!(m["content"][0]["thinkingSignature"], "AQID");
    assert_eq!(m["content"][0]["thinking"], "[Reasoning redacted]");
}

#[tokio::test]
async fn replays_redacted_reasoning_as_reasoning_content() {
    let m = replay(
        req(),
        [start(), redacted("AQID"), close(0), stop("end_turn")].concat(),
    )
    .await;
    let mut r = req();
    r.messages = vec![m].into();
    assert_eq!(
        build_request(&r).unwrap().body["messages"][0]["content"][0],
        json!({ "reasoningContent": { "redactedContent": "AQID" } })
    );
}

// bedrock-stream-state.test.ts
#[tokio::test]
async fn keeps_stream_state_off_blocks_and_finishes_the_tool_call_with_exact_arguments() {
    let tool = frame(
        "contentBlockStart",
        json!({
            "contentBlockIndex": 9,
            "start": { "toolUse": { "toolUseId": "a", "name": "write" } }
        }),
    );
    let mut data = [start(), redacted("AQ=="), close(0), tool].concat();
    let args = json!({
        "path": "/src/file.ts",
        "content": "const line = \"value\"; // \\ done\n".repeat(256)
    });
    for part in args.to_string().as_bytes().chunks(32) {
        data.extend(change(
            9,
            json!({ "toolUse": { "input": std::str::from_utf8(part).unwrap() } }),
        ));
    }
    data.extend(close(9));
    data.extend(stop("tool_use"));
    let m = replay(req(), data).await;
    assert_eq!(m["stopReason"], "toolUse");
    assert_eq!(
        m["content"][1],
        json!({ "type": "toolCall", "id": "a", "name": "write", "arguments": args })
    );
}

// bedrock-convert-messages.test.ts
fn with_user(content: Value) -> Value {
    let mut r = req();
    r.messages = vec![json!({ "role": "user", "content": content })].into();
    build_request(&r).unwrap().body["messages"][0]["content"].clone()
}

#[test]
fn skips_unknown_user_content_blocks_instead_of_throwing() {
    assert_eq!(
        with_user(json!([{ "type": "unknown" }, { "type": "text", "text": "ok" }])),
        json!([{ "text": "ok" }])
    );
}

#[test]
fn replaces_user_messages_with_only_unknown_content_blocks_with_a_placeholder() {
    assert_eq!(
        with_user(json!([{ "type": "unknown" }])),
        json!([{ "text": "<empty>" }])
    );
}

#[test]
fn replaces_blank_user_string_content_with_a_placeholder() {
    assert_eq!(with_user(json!(" \n ")), json!([{ "text": "<empty>" }]));
}

#[test]
fn filters_blank_user_text_blocks_when_other_content_remains() {
    assert_eq!(
        with_user(json!([{ "type": "text", "text": " " }, { "type": "text", "text": "here" }])),
        json!([{ "text": "here" }])
    );
}

#[test]
fn skips_assistant_messages_with_only_unknown_content_blocks() {
    let mut r = req();
    r.messages = vec![json!({ "role": "assistant", "content": [{ "type": "unknown" }] })].into();
    assert_eq!(build_request(&r).unwrap().body["messages"], json!([]));
}

#[test]
fn replaces_blank_tool_result_content_with_a_placeholder() {
    let mut r = req();
    r.messages = vec![json!({
        "role": "toolResult",
        "toolCallId": "t",
        "content": [{ "type": "text", "text": " " }]
    })]
    .into();
    assert_eq!(
        build_request(&r).unwrap().body["messages"][0]["content"][0]["toolResult"]["content"],
        json!([{ "text": "<empty>" }])
    );
}

#[test]
fn removes_empty_property_names_only_from_replayed_bedrock_input() {
    let mut r = req();
    let args = json!({ "": 1, "nested": [{ "": 2, "key": 3 }] });
    r.messages = vec![json!({
        "role": "assistant",
        "content": [{ "type": "toolCall", "id": "t", "name": "write", "arguments": args }]
    })]
    .into();
    let body = build_request(&r).unwrap().body;
    assert_eq!(
        body["messages"][0]["content"][0]["toolUse"]["input"],
        json!({ "nested": [{ "key": 3 }] })
    );
    assert_eq!(r.messages[0]["content"][0]["arguments"], args);
}

// bedrock-thinking-payload.test.ts
fn model(name: &str, level: &str) -> Request {
    let mut r = req();
    r.model["name"] = name.into();
    r.model["reasoning"] = true.into();
    r.model["maxTokens"] = 32000.into();
    r.model["thinkingLevelMap"] = json!({ "xhigh": "xhigh" });
    r.options["reasoning"] = level.into();
    r
}

#[test]
fn uses_adaptive_thinking_for_claude_opus_4_8() {
    let r = model("Claude Opus 4.8", "high");
    let body = build_request(&r).unwrap().body;
    assert_eq!(
        body["additionalModelRequestFields"]["thinking"]["type"],
        "adaptive"
    );
    assert_eq!(
        body["additionalModelRequestFields"]["output_config"]["effort"],
        "high"
    );
}

#[test]
fn maps_xhigh_reasoning_to_xhigh_for_claude_fable_5() {
    let body = build_request(&model("Claude Fable 5", "xhigh"))
        .unwrap()
        .body;
    assert_eq!(
        body["additionalModelRequestFields"]["output_config"]["effort"],
        "xhigh"
    );
}

#[test]
fn omits_display_for_govcloud_regions_on_adaptive_thinking() {
    let mut r = model("Claude Opus 4.8", "high");
    r.options["region"] = "us-gov-west-1".into();
    let body = build_request(&r).unwrap().body;
    assert!(
        body["additionalModelRequestFields"]["thinking"]
            .get("display")
            .is_none()
    );
    assert!(
        body["additionalModelRequestFields"]["thinking"]
            .get("block_binding")
            .is_none()
    );
}

#[test]
fn sends_reasoning_effort_when_only_model_name_identifies_gpt() {
    let body = build_request(&model("OpenAI GPT-5.4", "high"))
        .unwrap()
        .body;
    assert_eq!(
        body["additionalModelRequestFields"],
        json!({ "reasoning": { "effort": "high" } })
    );
}

#[test]
fn sends_flat_effort_for_gpt_oss_clamped_to_high() {
    let body = build_request(&model("OpenAI GPT-OSS", "xhigh"))
        .unwrap()
        .body;
    assert_eq!(
        body["additionalModelRequestFields"],
        json!({ "reasoning_effort": "high" })
    );
}

#[test]
fn sends_no_reasoning_fields_when_off() {
    let body = build_request(&model("Claude Opus 4.8", "off"))
        .unwrap()
        .body;
    assert!(body.get("additionalModelRequestFields").is_none());
}

#[test]
fn sends_none_when_model_maps_off_to_none() {
    let mut r = model("Other", "off");
    r.model["thinkingLevelMap"]["off"] = "none".into();
    assert_eq!(
        build_request(&r).unwrap().body["additionalModelRequestFields"],
        json!({ "reasoning_effort": "none" })
    );
}

#[test]
fn uses_adaptive_thinking_when_model_name_identifies_claude_but_arn_does_not() {
    let mut r = model("Claude Sonnet 4.6", "medium");
    r.model["id"] =
        "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/sample".into();
    let http = build_request(&r).unwrap();
    assert_eq!(
        http.body["additionalModelRequestFields"]["thinking"]["type"],
        "adaptive"
    );
    assert!(http.url.contains("%2Fsample/converse-stream"));
}

#[test]
fn injects_cache_points_when_model_name_identifies_a_supported_claude_model() {
    let mut r = model("Claude Sonnet 4.6", "medium");
    r.messages = vec![
        json!({ "role": "system", "content": "sys" }),
        json!({ "role": "user", "content": "go" }),
    ]
    .into();
    r.options["cacheRetention"] = "long".into();
    let body = build_request(&r).unwrap().body;
    assert_eq!(body["system"][1]["cachePoint"]["ttl"], "1h");
    assert_eq!(body["messages"][0]["content"][1]["cachePoint"]["ttl"], "1h");
}

#[test]
fn falls_back_to_fixed_budget_thinking_for_non_adaptive_claude_via_name() {
    let body = build_request(&model("Claude 3.7 Sonnet", "medium"))
        .unwrap()
        .body;
    assert_eq!(
        body["additionalModelRequestFields"]["thinking"]["budget_tokens"],
        8192
    );
}

// Additional wire integrity regressions.
#[test]
fn parses_one_byte_chunks_and_batched_frames_identically() {
    let data = [
        start(),
        change(99, json!({ "text": "中文🦀" })),
        close(99),
        stop("end_turn"),
    ]
    .concat();
    for chunks in [data.len(), 1, 2, 13, 22] {
        let events = decode_bytes(&req(), data.chunks(chunks));
        assert!(events.iter().any(|e| matches!(
            e,
            ProviderEvent::TextDelta { content_index: 0, delta } if delta == "中文🦀"
        )));
        assert!(matches!(
            events.last(),
            Some(ProviderEvent::Finish {
                reason: StopReason::Stop,
                ..
            })
        ));
    }
}

#[test]
fn corrupt_prelude_and_body_checksums_fail_before_dispatch() {
    for offset in [8, 15] {
        let mut bytes = start();
        bytes[offset] ^= 1;
        let events = decode_bytes(&req(), [bytes]);
        assert!(matches!(
            events.last(),
            Some(ProviderEvent::Finish {
                reason: StopReason::Error,
                error_message: Some(msg),
                ..
            }) if msg.contains("CRC32")
        ));
    }
}

#[tokio::test]
async fn truncated_metadata_after_stop_rejects_the_response() {
    let data = [start(), stop("end_turn"), start()[..7].to_vec()].concat();
    let m = replay(req(), data).await;
    assert_eq!(m["stopReason"], "error");
    assert!(m["errorMessage"].as_str().unwrap().contains("Truncated"));
}

#[tokio::test]
async fn explicit_service_exception_preserves_error_details() {
    let data = [
        start(),
        frame("throttlingException", json!({ "message": "slow down" })),
    ]
    .concat();
    let m = replay(req(), data).await;
    assert_eq!(m["stopReason"], "error");
    assert_eq!(m["errorMessage"], "Throttling error: slow down");
}
