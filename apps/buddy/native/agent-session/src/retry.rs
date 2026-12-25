//! Agent-level errors and backoff, adapted from Pi 1.10 packages/ai/src/utils/retry.ts.
//! An attempt counts one retry, never the initial request.
use regex::{Regex, RegexBuilder};
use serde_json::Value;
use std::{sync::LazyLock, time::Duration};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    /// None is Lexora's explicit unlimited setting. Some(0) disables retries.
    pub max_retries: Option<u32>,
    pub base_delay_ms: u64,
    pub max_delay_ms: u64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_retries: Some(3),
            base_delay_ms: 2000,
            max_delay_ms: 60_000,
        }
    }
}

impl RetryPolicy {
    pub fn delay(self, attempt: u32) -> Option<Duration> {
        if attempt == 0 || self.max_retries.is_some_and(|n| attempt > n) {
            return None;
        }
        let multiplier = 1u64.checked_shl(attempt - 1).unwrap_or(u64::MAX);
        Some(Duration::from_millis(
            self.base_delay_ms
                .saturating_mul(multiplier)
                .min(self.max_delay_ms),
        ))
    }
}

fn pattern(parts: &[&str]) -> Regex {
    RegexBuilder::new(&parts.join("|"))
        .case_insensitive(true)
        .build()
        .expect("fixed Pi error patterns")
}

// Pi's overflow detection distinguishes token windows and request byte limits
// from transient throttling, including Bedrock's ambiguous "too many tokens".
static OVERFLOW: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&[
        r"prompt (?:is )?too long",
        r"prompt exceeds max length",
        r"(?:^|[^a-z0-9_])request_too_large(?:$|[^a-z0-9_])",
        r"decoded body exceeds [0-9]+ bytes",
        r"input is too long for requested model",
        r"exceeds the context window",
        r"exceeds (?:the )?(?:model'?s )?maximum context length(?: of [0-9,]+ tokens?|\s*\([0-9,]+\))",
        r"context window exceeded",
        r"input token count.*exceeds the maximum",
        r"maximum prompt length is [0-9]+",
        r"reduce the length of the messages",
        r"maximum context length is [0-9]+ tokens",
        r"exceeds (?:the )?maximum allowed input length of [0-9,]+ tokens?",
        r"input \([0-9]+ tokens\) is longer than the model'?s context length \([0-9]+ tokens\)",
        r"exceeds the limit of [0-9]+",
        r"exceeds the available context size",
        r"greater than the context length",
        r"context window exceeds limit",
        r"exceeded model token limit",
        r"too large for model with [0-9]+ maximum context length",
        r"prompt has [0-9,]+ tokens?, but the configured context size is [0-9,]+ tokens?",
        r"model_context_window_exceeded",
        r"range of input length should be",
        r"context[_ ]length[_ ]exceeded",
        r"too many tokens",
        r"token limit exceeded",
        r"^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))",
        r"context window is full",
        r"context[_ ]overflow",
    ])
});

pub fn context_overflow(error: &str) -> bool {
    static THROTTLE: LazyLock<Regex> = LazyLock::new(|| {
        pattern(&[
            r"^(?:throttling error|service unavailable):",
            r"rate limit",
            r"too many requests",
        ])
    });
    !THROTTLE.is_match(error) && OVERFLOW.is_match(error)
}

/// Include silent overflows, truncated zero-output replies and Cerebras's
/// provider-specific bodyless 400. A zero window means the limit is unknown.
pub fn message_overflow(message: &Value, context_window: u64) -> bool {
    let usage = &message["usage"];
    let input = || {
        usage["input"]
            .as_u64()
            .unwrap_or_default()
            .saturating_add(usage["cacheRead"].as_u64().unwrap_or_default())
    };
    match message["stopReason"].as_str() {
        Some("error") => {
            static BODYLESS: LazyLock<Regex> =
                LazyLock::new(|| pattern(&[r"^4(?:00|13)\s*(?:status code)?\s*\(no body\)"]));
            let error = message["errorMessage"].as_str().unwrap_or_default();
            context_overflow(error) || message["provider"] == "cerebras" && BODYLESS.is_match(error)
        }
        Some("stop") => context_window > 0 && input() > context_window,
        Some("length") => {
            context_window > 0
                && usage["output"] == 0
                && u128::from(input()) * 100 >= u128::from(context_window) * 99
        }
        _ => false,
    }
}

static LIMIT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&[
        r#"GoUsageLimitError"#,
        r#"FreeUsageLimitError"#,
        r#"Monthly usage limit reached"#,
        r#"available balance"#,
        r#"insufficient_quota"#,
        r#"out of budget"#,
        r#"quota exceeded"#,
        r#"billing"#,
        r#"subscription_sharing_usage_limit_exceeded"#,
        r#"subscription_sharing_workplace_individual_usage_limit_exceeded"#,
        r#""code"\s*:\s*"?1308(?:$|[^0-9])"#,
        r#"reached (?:your monthly|today's) .*?(?:allowance|limit)"#,
        r#"Monthly Google AI Ultra allowance reached"#,
        r#"is not available on the Google AI Ultra plan"#,
    ])
});

static TRANSIENT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&[
        r#"overloaded"#,
        r#"server_busy"#,
        r#"servers are currently busy"#,
        r#"currently experiencing high demand"#,
        r#"model is at capacity"#,
        r#"admission ceiling"#,
        r#"rate.?limit"#,
        r#"too many requests"#,
        r#"^throttling error:"#,
        r#"rate increased too quickly"#,
        r#"(?:^|[^a-z0-9])(?:429|500|502|503|504|520|524|525)(?:$|[^a-z0-9])"#,
        r#"service.?(?:is.?)?(?:temporarily.?)?unavailable"#,
        r#"provider.?(?:is.?)?temporarily.?unavailable"#,
        r#"server.?error"#,
        r#"internal.?error"#,
        r#"provider.?returned.?(?:an.?)?error"#,
        r#""type"\s*:\s*"api_error""#,
        r#"exceeded request buffer limit while retrying upstream"#,
        r#"unable to forward upstream"#,
        r#"upstream.?request.?failed"#,
        r#"upstream_stream_read_error"#,
        r#"stream was interrupted"#,
        r#"http/?2 stream failed"#,
        r#"upstream.?sse.?stream.?failed"#,
        r#"network.?error"#,
        r#"connection.?error"#,
        r#"connection.?refused"#,
        r#"connection.?lost"#,
        r#"connection.?closed"#,
        r#"other side closed"#,
        r#"fetch failed"#,
        r#"request to \S+ failed, reason:"#,
        r#"getaddrinfo"#,
        r#"(?:^|[^a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?:$|[^a-z0-9_])"#,
        r#"connection reset by peer"#,
        r#"ENOTFOUND"#,
        r#"EAI_AGAIN"#,
        r#"upstream.?connect"#,
        r#"reset before headers"#,
        r#"socket hang up"#,
        r#"socket connection was closed"#,
        r#"timed? out"#,
        r#"timeout"#,
        r#"terminated"#,
        r#"websocket.?closed"#,
        r#"websocket.?error"#,
        r#"websocket.?connection.?limit.?reached"#,
        r#"ended without"#,
        r#"stream ended before message_stop"#,
        r#"stream ended before a terminal response event"#,
        r#"http2 request did not get a response"#,
        r#"provider finish_reason: error"#,
        r#"provider stopped with: error"#,
        r#"provider stopped with: malformed_response"#,
        r#"returned an empty response"#,
        r#"stopped before completing the response"#,
        r#"stream disconnected before completion"#,
        r#"cut short after the reply had begun"#,
        r#"ended the response before it was complete"#,
        r#"connection to the provider was reset"#,
        r#"reported a failure while generating the response"#,
        r#"pending stream has been canceled"#,
        r#"retry delay"#,
        r#"you can retry your request"#,
        r#"try your request again"#,
        r#"please retry your request"#,
        r#"repeat the request later"#,
        r#"ResourceExhausted"#,
        r#"subscription_sharing_usage_unavailable"#,
        r#"subscription_sharing_user_unavailable"#,
    ])
});

/// Account limits override status codes. Oversized contexts require compaction.
pub fn retryable_error(message: &str) -> bool {
    // Buddy treats a permanent HTTP status as authoritative even if the
    // provider labels the failure "server_error" (modelRetry.spec.ts).
    static CLIENT_ERROR: LazyLock<Regex> = LazyLock::new(|| {
        pattern(&[
            r"^(?:HTTP(?:/[0-9.]+)?\s+)?(?:400|401|402|403|404|413|422)(?:$|[:\s])",
            r"^[\w -]+ API error \((?:400|401|402|403|404|413|422)\):",
        ])
    });
    !message.is_empty()
        && !CLIENT_ERROR.is_match(message)
        && !LIMIT.is_match(message)
        && !context_overflow(message)
        && TRANSIENT.is_match(message)
}
