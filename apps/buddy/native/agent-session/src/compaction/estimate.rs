//! Coding-agent uses four UTF-16 units per token. This deliberately differs
//! from the model client's output budget heuristic.
use crate::journal::{ProjectedEntry, project};
use lexora_agent_core::current_system_message;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Copy, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageEstimate {
    pub tokens: u64,
    pub usage_tokens: u64,
    pub trailing_tokens: u64,
    pub last_usage_index: Option<usize>,
}

pub fn calculate_context_tokens(usage: &Value) -> u64 {
    if let Some(total) = usage["totalTokens"].as_u64().filter(|n| *n > 0) {
        return total;
    }
    ["input", "output", "cacheRead", "cacheWrite"]
        .into_iter()
        .filter_map(|k| usage[k].as_u64())
        .fold(0, u64::saturating_add)
}

fn assistant_usage(message: &Value) -> Option<&Value> {
    (message["role"] == "assistant"
        && !matches!(message["stopReason"].as_str(), Some("aborted" | "error"))
        && calculate_context_tokens(&message["usage"]) > 0)
        .then_some(&message["usage"])
}

pub fn last_assistant_usage<'a>(branch: &[&'a Value]) -> Option<&'a Value> {
    branch
        .iter()
        .rev()
        .filter(|e| e["type"] == "message")
        .find_map(|e| assistant_usage(&e["message"]))
}

/// Buddy reports unknown usage until a valid reply follows the checkpoint.
pub fn has_unknown_post_compaction_usage(branch: &[&Value]) -> bool {
    branch
        .iter()
        .rposition(|e| e["type"] == "compaction")
        .is_some_and(|i| last_assistant_usage(&branch[i + 1..]).is_none())
}

fn units(s: &str) -> u64 {
    if s.is_ascii() {
        s.len() as u64
    } else {
        s.encode_utf16().count() as u64
    }
}

fn chars(v: &Value) -> u64 {
    v.as_str().map_or(0, units)
}

fn json_chars(v: &Value) -> u64 {
    units(&v.to_string())
}

pub fn estimate_tokens(message: &Value) -> u64 {
    let content = &message["content"];
    let visible = || match content.as_str() {
        Some(text) => units(text),
        None => content
            .as_array()
            .into_iter()
            .flatten()
            .map(|b| match b["type"].as_str() {
                Some("image") => 4800,
                Some("text") => chars(&b["text"]),
                _ => 0,
            })
            .sum(),
    };
    let count = match message["role"].as_str() {
        Some("system") => {
            visible()
                + message["sections"]
                    .as_object()
                    .into_iter()
                    .flat_map(|m| m.values())
                    .map(chars)
                    .sum::<u64>()
                + message
                    .get("toolsAdded")
                    .filter(|t| t.is_array())
                    .map_or(0, json_chars)
        }
        Some("user" | "custom" | "toolResult") => visible(),
        Some("assistant") => content
            .as_array()
            .into_iter()
            .flatten()
            .map(|b| match b["type"].as_str() {
                Some("text") => chars(&b["text"]),
                Some("thinking") => chars(&b["thinking"]),
                Some("toolCall") => chars(&b["name"]) + json_chars(&b["arguments"]),
                _ => 0,
            })
            .sum(),
        Some("bashExecution") if message["excludeFromContext"] != true => {
            chars(&message["command"]) + chars(&message["output"])
        }
        Some("branchSummary" | "compactionSummary") => chars(&message["summary"]),
        _ => 0,
    };
    count.div_ceil(4)
}

fn anchored(usage: &Value, index: usize, trailing_tokens: u64) -> ContextUsageEstimate {
    let usage_tokens = calculate_context_tokens(usage);
    ContextUsageEstimate {
        tokens: usage_tokens.saturating_add(trailing_tokens),
        usage_tokens,
        trailing_tokens,
        last_usage_index: Some(index),
    }
}

pub fn estimate_context_tokens(messages: &[Value]) -> ContextUsageEstimate {
    let mut tokens = 0;
    for (index, message) in messages.iter().enumerate().rev() {
        if let Some(usage) = assistant_usage(message) {
            return anchored(usage, index, tokens);
        }
        tokens += estimate_tokens(message);
    }
    ContextUsageEstimate {
        tokens,
        trailing_tokens: tokens,
        ..Default::default()
    }
}

pub fn estimate_projected_context_tokens(branch: &[&Value]) -> ContextUsageEstimate {
    // The common append-only branch needs no materialized projection.
    // Borrow messages directly, including tool results with large payloads.
    let mut trailing = 0;
    let mut anchor = None;
    let mut index = 0;
    for entry in branch.iter().rev() {
        match entry["type"].as_str() {
            Some("context_edit" | "compaction" | "custom_message" | "branch_summary") => {
                return projected(&project(branch), branch);
            }
            Some("message") if anchor.is_some() => index += 1,
            Some("message") => {
                let message = &entry["message"];
                anchor = assistant_usage(message);
                if anchor.is_none() {
                    trailing += estimate_tokens(message)
                }
            }
            _ => {}
        }
    }
    match anchor {
        Some(usage) => anchored(usage, index, trailing),
        None => fallback(
            branch
                .iter()
                .filter(|e| e["type"] == "message")
                .map(|e| &e["message"]),
        ),
    }
}

pub(super) fn projected(entries: &[ProjectedEntry<'_>], branch: &[&Value]) -> ContextUsageEstimate {
    let mut index = entries.iter().map(|e| e.messages.len()).sum::<usize>();
    let mut trailing = 0;
    for entry in entries.iter().rev() {
        for msg in entry.messages.iter().rev() {
            index -= 1;
            if let Some(usage) = assistant_usage(msg) {
                // A retained assistant can precede an edit or compaction even
                // when it appears after the summary in the visible sequence.
                let fresh = branch
                    .iter()
                    .rev()
                    .take_while(|e| {
                        !matches!(e["type"].as_str(), Some("context_edit" | "compaction"))
                    })
                    .any(|e| e["id"] == entry.source_entry["id"]);
                if fresh {
                    return anchored(usage, index, trailing);
                }
                return fallback(entries.iter().flat_map(|e| &e.messages));
            }
            trailing += estimate_tokens(msg);
        }
    }
    fallback(entries.iter().flat_map(|e| &e.messages))
}

fn fallback<'a>(messages: impl Iterator<Item = &'a Value>) -> ContextUsageEstimate {
    let mut systems = vec![];
    let mut tokens = 0;
    for msg in messages {
        if msg["role"] == "system" {
            systems.push(msg.clone());
        } else {
            tokens += estimate_tokens(msg);
        }
    }
    tokens += current_system_message(&systems)
        .as_ref()
        .map_or(0, estimate_tokens);
    ContextUsageEstimate {
        tokens,
        trailing_tokens: tokens,
        ..Default::default()
    }
}
