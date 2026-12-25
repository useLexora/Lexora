use super::{Preparation, prompt};
use crate::{
    journal::convert_to_llm,
    retry::{RetryPolicy, retryable_error},
};
use lexora_agent_core::{DeltaStreamFn, Request, collect_provider_message, now_ms};
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionResult {
    pub first_kept_entry_id: String,
    pub summary: String,
    pub tokens_before: u64,
    /// Computed by the session after committing and projecting the checkpoint.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_tokens_after: Option<u64>,
    pub usage: Value,
    pub details: Value,
}

fn text(content: &Value, separator: &str) -> String {
    if let Some(s) = content.as_str() {
        return s.to_owned();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join(separator)
}

// Keep a complete Unicode scalar even when the UTF-16 cut would split a pair.
// Count the full result, but avoid building a second copy of its discarded tail.
fn tool_excerpt(content: &Value) -> String {
    const LIMIT: usize = 2000;
    let mut result = String::new();
    let mut units = 0;
    for s in content.as_str().into_iter().chain(
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str()),
    ) {
        for c in s.chars() {
            units += c.len_utf16();
            if units <= LIMIT {
                result.push(c);
            }
        }
    }
    if units > LIMIT {
        result.push_str(&format!(
            "\n\n[... {} more characters truncated]",
            units - LIMIT
        ));
    }
    result
}

/// Serialize already-converted LLM messages into quoted evidence for a
/// standalone request. Thinking and non-text media are never replayed.
pub fn serialize_conversation(messages: &[Value]) -> String {
    let mut parts = Vec::new();
    for msg in messages {
        let blocks = &msg["content"];
        match msg["role"].as_str() {
            Some("user") => {
                let content = text(blocks, "");
                if !content.is_empty() {
                    parts.push(format!("[User]: {content}"));
                }
            }
            Some("assistant") => {
                let mut calls = Vec::new();
                let mut show = blocks.is_string();
                for block in blocks.as_array().into_iter().flatten() {
                    if block["type"] == "text" {
                        show = true
                    }
                    if block["type"] != "toolCall" {
                        continue;
                    }
                    let args = block["arguments"]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(k, v)| format!("{k}={v}"))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let name = block["name"].as_str().unwrap_or_default();
                    calls.push(format!("{name}({args})"));
                }
                if show {
                    parts.push(format!("[Assistant]: {}", text(blocks, "\n")));
                }
                if !calls.is_empty() {
                    parts.push(format!("[Assistant tool calls]: {}", calls.join("; ")));
                }
            }
            Some("toolResult") => {
                let content = tool_excerpt(blocks);
                if !content.is_empty() {
                    parts.push(format!("[Tool result]: {content}"));
                }
            }
            _ => {}
        }
    }
    parts.join("\n\n")
}

fn combine_usage(first: &Value, second: &Value) -> Value {
    let mut result = json!({"cost": {}});
    for key in [
        "input",
        "output",
        "cacheRead",
        "cacheWrite",
        "totalTokens",
        "cacheWrite1h",
        "reasoning",
        "imageOutput",
    ] {
        if matches!(key, "cacheWrite1h" | "reasoning" | "imageOutput")
            && first.get(key).is_none()
            && second.get(key).is_none()
        {
            continue;
        }
        result[key] = first[key]
            .as_u64()
            .unwrap_or(0)
            .saturating_add(second[key].as_u64().unwrap_or(0))
            .into();
    }
    for key in ["input", "output", "cacheRead", "cacheWrite", "total"] {
        result["cost"][key] = (first["cost"][key].as_f64().unwrap_or(0.)
            + second["cost"][key].as_f64().unwrap_or(0.))
        .into();
    }
    result["cost"]["totalFromProvider"] = (first["cost"]["totalFromProvider"] == true
        && second["cost"]["totalFromProvider"] == true)
        .into();
    result
}

pub fn summary_prompt(
    messages: &[Value],
    prefix: bool,
    previous: Option<&str>,
    instructions: Option<&str>,
) -> String {
    let transcript = serialize_conversation(&convert_to_llm(messages));
    let mut body = if prefix {
        format!(
            "# Conversation\n{transcript}\n\n# Instructions\n{}",
            prompt::PREFIX
        )
    } else if let Some(previous) = previous.filter(|s| !s.is_empty()) {
        format!(
            "<conversation>\n{transcript}\n</conversation>\n\n<previous-summary>\n{previous}\n</previous-summary>\n\n{}",
            prompt::UPDATE
        )
    } else {
        format!(
            "<conversation>\n{transcript}\n</conversation>\n\n{}",
            prompt::HISTORY
        )
    };
    if let Some(focus) = instructions.filter(|s| !s.is_empty()) {
        body.push_str("\n\nAdditional focus: ");
        body.push_str(focus);
    }
    body
}

pub fn summary_messages(body: String) -> Vec<Value> {
    vec![
        json!({"role": "system", "content": prompt::SYSTEM, "timestamp": 0}),
        json!({
            "role": "user",
            "content": [{"type": "text", "text": body}],
            "timestamp": now_ms()
        }),
    ]
}

/// Validate both embedded and callback-based summaries before checkpointing.
pub fn summary_reply(mut msg: Value, label: &str) -> Result<(String, Value), String> {
    match msg["stopReason"].as_str() {
        Some("error") => Err(format!(
            "{label} failed: {}",
            msg["errorMessage"].as_str().unwrap_or("Unknown error")
        )),
        Some("aborted") => Err("Compaction cancelled".into()),
        Some("length") => Err(format!(
            "{label} failed: generation hit the token cap and the summary is incomplete"
        )),
        _ => {
            if msg["stopReason"] == "toolUse"
                || msg["content"]
                    .as_array()
                    .is_some_and(|v| v.iter().any(|b| b["type"] == "toolCall"))
            {
                return Err(format!("{label} attempted to call a tool"));
            }
            let summary = text(&msg["content"], "\n");
            if summary.trim().is_empty() {
                return Err(format!("{label} failed: empty summary"));
            }
            Ok((summary, msg["usage"].take()))
        }
    }
}

async fn summarize(
    mut request: Request,
    stream: &DeltaStreamFn,
    body: String,
    label: &str,
    retry: &RetryPolicy,
) -> Result<(String, Value), String> {
    request.messages = summary_messages(body).into();
    if !request.options.is_object() {
        request.options = json!({});
    }
    if (request.model["reasoning"] != true || request.options["reasoning"] == "off")
        && let Some(opts) = request.options.as_object_mut()
    {
        opts.remove("reasoning");
        opts.remove("reasoningEffort");
    }
    request.options["cacheRetention"] = "none".into();
    if request.options["sessionId"].is_null() {
        request.options["sessionId"] = Uuid::now_v7().to_string().into();
    }
    // A summary never inherits a normal turn's output cap.
    if let Some(opts) = request.options.as_object_mut() {
        opts.remove("maxTokens");
    }

    let mut attempt = 0_u32;
    loop {
        let next = async {
            let events = stream(request.clone()).await?;
            collect_provider_message(events, &request.model, &request.signal).await
        };
        let reply = tokio::select! {
            biased;
            _ = request.signal.cancelled() => return Err("Compaction cancelled".into()),
            result = next => result,
        };
        if request.signal.is_cancelled() {
            return Err("Compaction cancelled".into());
        }
        let error = match reply {
            Err(reason) => reason,
            Ok(msg) => match msg["stopReason"].as_str() {
                Some("error") => msg["errorMessage"]
                    .as_str()
                    .unwrap_or("Unknown error")
                    .to_owned(),
                _ => return summary_reply(msg, label),
            },
        };
        attempt = attempt.saturating_add(1);
        let Some(delay) = retry.delay(attempt).filter(|_| retryable_error(&error)) else {
            return Err(format!("{label} failed: {error}"));
        };
        tokio::select! {
            biased;
            _ = request.signal.cancelled() => return Err("Compaction cancelled".into()),
            _ = tokio::time::sleep(delay) => {}
        }
    }
}

/// Complete both parts before returning a checkpoint. The owner commits it
/// only if the source branch is still current and cancellation has not fired.
pub async fn compact(
    preparation: &Preparation,
    request: Request,
    stream: &DeltaStreamFn,
    instructions: Option<&str>,
    retry: &RetryPolicy,
) -> Result<CompactionResult, String> {
    let previous = preparation.previous_summary.as_deref();
    let mut history = None;
    if !preparation.messages_to_summarize.is_empty() {
        let body = summary_prompt(
            &preparation.messages_to_summarize,
            false,
            previous,
            instructions,
        );
        history = Some(summarize(request.clone(), stream, body, "Summarization", retry).await?);
    }
    let prefix = if preparation.is_split_turn() {
        let body = summary_prompt(&preparation.turn_prefix_messages, true, None, instructions);
        Some(summarize(request, stream, body, "Turn prefix summarization", retry).await?)
    } else {
        None
    };
    finish_summary(preparation, history, prefix)
}

pub fn finish_summary(
    preparation: &Preparation,
    history: Option<(String, Value)>,
    prefix: Option<(String, Value)>,
) -> Result<CompactionResult, String> {
    let previous = preparation.previous_summary.as_deref();
    let (mut summary, usage) = if preparation.is_split_turn() {
        let (prefix, usage) = prefix.ok_or("Missing turn prefix summary")?;
        let (context, usage) = match history {
            Some((context, original)) => (context, combine_usage(&original, &usage)),
            None => (previous.unwrap_or("No prior history.").to_owned(), usage),
        };
        (
            format!("{context}\n\n---\n\n**Turn Context (split turn):**\n\n{prefix}"),
            usage,
        )
    } else {
        history.ok_or("No messages to compact")?
    };
    for (tag, files) in [
        ("read-files", &preparation.file_ops.read_files),
        ("modified-files", &preparation.file_ops.modified_files),
    ] {
        if files.is_empty() {
            continue;
        }
        summary.push_str(&format!("\n\n<{tag}>\n"));
        for path in files {
            summary.push_str(path);
            summary.push('\n');
        }
        summary.push_str(&format!("</{tag}>"));
    }
    Ok(CompactionResult {
        first_kept_entry_id: preparation.first_kept_entry_id.clone(),
        summary,
        tokens_before: preparation.tokens_before,
        estimated_tokens_after: None,
        usage,
        details: json!(preparation.file_ops),
    })
}
