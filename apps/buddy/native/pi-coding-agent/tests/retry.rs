//! Pi packages/ai/src/utils/{retry,overflow}.ts, coding-agent/agent-session-retry.test.ts
//! and Buddy service/src/agent/sessions/__tests__/modelRetry.spec.ts.
use lexora_pi_coding_agent::retry::{
    RetryPolicy, context_overflow, message_overflow, retryable_error,
};
use serde_json::json;
use std::time::Duration;

#[test]
fn buddy_defaults_count_only_retries() {
    let policy = RetryPolicy::default();
    assert_eq!(policy.delay(0), None);
    assert_eq!(policy.delay(1), Some(Duration::from_secs(2)));
    assert_eq!(policy.delay(2), Some(Duration::from_secs(4)));
    assert_eq!(policy.delay(3), Some(Duration::from_secs(8)));
    assert_eq!(policy.delay(4), None);
    assert_eq!(policy.max_delay_ms, 60_000);
}

#[test]
fn disabled_policy_and_zero_delay_are_distinct() {
    let mut policy = RetryPolicy {
        max_retries: Some(0),
        base_delay_ms: 0,
        ..Default::default()
    };
    assert_eq!(policy.delay(1), None);
    policy.max_retries = Some(1);
    assert_eq!(policy.delay(1), Some(Duration::ZERO));
    assert_eq!(policy.delay(2), None);
}

#[test]
fn unlimited_budget_caps_each_delay_without_integer_wraparound() {
    let policy = RetryPolicy {
        max_retries: None,
        base_delay_ms: 5,
        max_delay_ms: 17,
    };
    for (attempt, delay) in [(1, 5), (2, 10), (3, 17), (64, 17), (65, 17), (u32::MAX, 17)] {
        assert_eq!(policy.delay(attempt), Some(Duration::from_millis(delay)));
    }
    assert_eq!(
        RetryPolicy {
            base_delay_ms: u64::MAX,
            ..policy
        }
        .delay(2),
        Some(Duration::from_millis(17))
    );
}

#[test]
fn buddy_retries_gateway_and_transport_errors() {
    for error in [
        "Unable to forward upstream stream",
        "The service is temporarily unavailable",
        "The upstream provider returned an error",
        "429 rate limit",
        "terminated: other side closed (UND_ERR_SOCKET)",
        "network_error: upstream request failed",
    ] {
        assert!(retryable_error(error), "{error}");
    }
}

#[test]
fn permanent_client_errors_override_transient_phrases() {
    for error in [
        "401 invalid api key",
        "429 insufficient_quota",
        "400 server_error",
        "HTTP 403: server_error",
        "openai API error (400): provider returned an error",
        "HTTP/2 422: server error",
        "provider unavailable",
        "unknown model",
        "",
    ] {
        assert!(!retryable_error(error), "{error}");
    }
    assert!(retryable_error("HTTP/2 503: server error"));
}

#[test]
fn bare_http_status_codes_must_have_word_boundaries() {
    for status in [429, 500, 502, 503, 504, 520, 524, 525] {
        assert!(retryable_error(&format!("API error ({status}): error")));
        assert!(retryable_error(&status.to_string()));
        for id in [
            format!("id{status}"),
            format!("{status}x"),
            format!("2{status}2"),
        ] {
            assert!(!retryable_error(&id), "{id}");
        }
    }
}

#[test]
fn retry_node_socket_failures_but_not_longer_identifiers() {
    for code in [
        "ECONNRESET",
        "ECONNABORTED",
        "ECONNREFUSED",
        "ETIMEDOUT",
        "EPIPE",
    ] {
        assert!(retryable_error(&format!("read {code}: failed")));
        assert!(!retryable_error(&format!("ERR_{code}")));
        assert!(!retryable_error(&format!("{code}_MSG")));
    }
}

#[test]
fn retry_stream_disconnections_and_transient_stop_reasons() {
    for error in [
        "Anthropic stream ended before message_stop",
        "stream ended before a terminal response event",
        "Provider finish_reason: error",
        "Provider stopped with: MALFORMED_RESPONSE",
        "upstream_error: upstream SSE stream failed",
        "websocket_connection_limit_reached",
        "socket hang up",
        "HTTP/2 stream failed",
        "The provider ended the response before it was complete",
        r#"{"type":"error","error":{"type":"api_error"}}"#,
        "subscription_sharing_usage_unavailable",
        "subscription_sharing_user_unavailable",
        "Server requested 120s retry delay",
        "Try your request again",
        "ResourceExhausted",
    ] {
        assert!(retryable_error(error), "{error}");
    }
    assert!(!retryable_error("Provider stopped with: SAFETY"));
}

#[test]
fn account_exhaustion_overrides_http_429() {
    for limit in [
        "GoUsageLimitError",
        "FreeUsageLimitError",
        "Monthly usage limit reached",
        "available balance",
        "out of budget",
        "quota exceeded",
        "Billing issue",
        "subscription_sharing_usage_limit_exceeded",
        "subscription_sharing_workplace_individual_usage_limit_exceeded",
        "You reached today's model limit",
        "Monthly Google AI Ultra allowance reached",
        "This model is not available on the Google AI Ultra plan",
        r#"{"code":"1308"}"#,
        r#"{"code": 1308}"#,
    ] {
        assert!(
            !retryable_error(&format!("429 rate limit exceeded: {limit}")),
            "{limit}"
        );
    }
    assert!(retryable_error(r#"429: {"code":13089}"#));
}

#[test]
fn provider_specific_context_errors_request_compaction_instead_of_retry() {
    for msg in [
        "prompt is too long: 213462 tokens > 200000 maximum",
        "Prompt exceeds max length",
        "Your input exceeds the context window of this model",
        "Requested token count exceeds the model's maximum context length of 131072 tokens",
        "Input length (265330) exceeds model's maximum context length (262144).",
        "Context Window exceeded for given call.",
        "The input token count (1196265) exceeds the maximum number of tokens allowed",
        "This model's maximum prompt length is 131072",
        "Please reduce the length of the messages or completion",
        "Input length 341 exceeds the maximum allowed input length of 330 tokens.",
        "The input (340 tokens) is longer than the model's context length (300 tokens).",
        "the request exceeds the available context size",
        "tokens to keep from the initial prompt is greater than the context length",
        "prompt token count of 1024 exceeds the limit of 500",
        "invalid params, context window exceeds limit",
        "Your request exceeded model token limit: 1024",
        "Prompt has 4,301 tokens, but the configured context size is 4,096 tokens",
        "model_context_window_exceeded",
        "context_length_exceeded",
        "Range of input length should be [1, 300]",
    ] {
        assert!(context_overflow(msg), "{msg}");
        assert!(!retryable_error(&format!("503: {msg}")), "{msg}");
    }
}

#[test]
fn request_byte_limits_and_http_413_are_not_generic_upstream_errors() {
    for msg in [
        "413",
        "413: payload rejected",
        "github-copilot API error (413): failed to parse request",
        r#"{"type":"request_too_large"}"#,
        "Upstream request failed: decoded body exceeds 50331648 bytes",
    ] {
        assert!(context_overflow(msg), "{msg}");
        assert!(!retryable_error(msg));
    }
    for non_error in [
        "id=413",
        "body contains 413 bytes",
        "previous_request_too_large",
        "request_too_large_message",
    ] {
        assert!(!context_overflow(non_error));
    }
}

#[test]
fn bedrock_rate_limits_have_priority_over_too_many_tokens() {
    for prefix in [
        "Throttling error:",
        "Service unavailable:",
        "Rate limit",
        "Too many requests",
    ] {
        let error = format!("{prefix} Too many tokens, please wait.");
        assert!(!context_overflow(&error));
        assert!(retryable_error(&error), "{error}");
    }
}

#[test]
fn only_cerebras_treats_a_bodyless_400_as_overflow() {
    let mut msg = json!({
        "stopReason": "error",
        "provider": "cerebras",
        "errorMessage": "400 status code (no body)"
    });
    assert!(message_overflow(&msg, 0));
    msg["provider"] = "other".into();
    assert!(!message_overflow(&msg, 0));
    msg["errorMessage"] = "413 (no body)".into();
    assert!(message_overflow(&msg, 0));
    msg["stopReason"] = "aborted".into();
    assert!(!message_overflow(&msg, 0));
}

#[test]
fn silent_success_overflow_counts_input_and_read_cache_once() {
    let msg = json!({
        "stopReason": "stop",
        "usage": {"input": 900, "output": 100, "cacheRead": 100, "cacheWrite": 800}
    });
    assert!(message_overflow(&msg, 999));
    assert!(!message_overflow(&msg, 1000));
    assert!(!message_overflow(&msg, 0));
}

#[test]
fn mimo_length_truncation_requires_zero_output_and_a_nearly_full_window() {
    let mut msg = json!({
        "stopReason": "length",
        "usage": {"input": 890, "cacheRead": 100, "output": 0}
    });
    assert!(message_overflow(&msg, 1000));
    assert!(!message_overflow(&msg, 1001));
    assert!(!message_overflow(&msg, 0));
    msg["usage"]["output"] = 1.into();
    assert!(!message_overflow(&msg, 1000));
}
