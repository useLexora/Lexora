//! Pi's transcript estimate and output budget (utils/estimate.ts and api/simple-options.ts).
use lexora_agent_core::{History, Message, Request, Role, StopReason};
use serde_json::Value;
use std::io;

const IMAGE_CHARS: u64 = 4_800;
const SAFETY_TOKENS: u64 = 4_096;
const MIN_OUTPUT_WITH_RATIO_MARGIN: u64 = 32_768;

// Pi counts UTF-16 code units (JavaScript String.length). The ratio is 3.5 units/token.
fn tokens(units: u64) -> u64 {
    (units * 2).div_ceil(7)
}

fn units(text: &str) -> u64 {
    if text.is_ascii() {
        text.len() as u64
    } else {
        text.encode_utf16().count() as u64
    }
}

// Measure the escaped JSON without retaining a second copy of tool schemas or arguments.
#[derive(Default)]
struct JsonUnits(u64);

impl io::Write for JsonUnits {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        // Count UTF-8 leading bytes only, even if a character spans writes.
        self.0 += if bytes.is_ascii() {
            bytes.len() as u64
        } else {
            bytes
                .iter()
                .map(|b| match b {
                    0x80..=0xbf => 0_u64,
                    0xf0.. => 2,
                    _ => 1,
                })
                .sum()
        };
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn json_units(value: &Value) -> u64 {
    let mut count = JsonUnits::default();
    match serde_json::to_writer(&mut count, value) {
        Ok(()) => count.0,
        Err(_) => units("[unserializable]"),
    }
}

fn system_tokens(message: &Value) -> u64 {
    let content = &message["content"];
    let mut chars = match content.as_str() {
        Some(text) => units(text),
        None => {
            let mut texts = content
                .as_array()
                .into_iter()
                .flatten()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str());
            let first = texts.next().map_or(0, units);
            texts.fold(first, |sum, text| sum + 1 + units(text))
        }
    };
    for section in message["sections"]
        .as_object()
        .into_iter()
        .flat_map(|s| s.values())
        .filter_map(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        if chars != 0 {
            chars += 2; // Prompt sections are separated by two newlines.
        }
        chars += units(section);
    }
    let mut count = tokens(chars);
    for key in ["toolsAdded", "toolsRemoved"] {
        if message[key]
            .as_array()
            .is_some_and(|tools| !tools.is_empty())
        {
            count += tokens(json_units(&message[key]));
        }
    }
    count
}

fn message_tokens(message: &Message) -> u64 {
    let role = message.role();
    if role == Role::System {
        return system_tokens(message.as_value());
    }
    let content = &message.as_value()["content"];
    if let Some(text) = content.as_str() {
        return tokens(units(text));
    }
    let chars = content
        .as_array()
        .into_iter()
        .flatten()
        .map(|block| match block["type"].as_str() {
            Some("text") => block["text"].as_str().map_or(0, units),
            Some("thinking") => block["thinking"].as_str().map_or(0, units),
            Some("toolCall") => {
                block["name"].as_str().map_or(0, units)
                    + block
                        .get("arguments")
                        .map_or_else(|| units("undefined"), json_units)
            }
            Some("image") => IMAGE_CHARS,
            _ => 0,
        })
        .sum();
    tokens(chars)
}

fn usage_tokens(usage: &Value) -> u64 {
    if let Some(total) = usage["totalTokens"].as_u64().filter(|&n| n > 0) {
        return total;
    }
    ["input", "output", "cacheRead", "cacheWrite"]
        .into_iter()
        .filter_map(|key| usage[key].as_u64())
        .fold(0, u64::saturating_add)
}

/// Use the latest applicable provider token count and estimate only the remaining messages.
/// A newly inserted summary invalidates usage from responses older than that summary.
pub fn estimate_context_tokens(messages: &History) -> u64 {
    let mut latest_timestamp = f64::NEG_INFINITY;
    let mut start = 0;
    let mut total = 0;
    for (i, message) in messages.typed().iter().enumerate() {
        let value = message.as_value();
        let timestamp = value["timestamp"].as_f64().unwrap_or(f64::NEG_INFINITY);
        if message.role() == Role::Assistant
            && timestamp >= latest_timestamp
            && !matches!(
                message.stop_reason(),
                Some(StopReason::Aborted | StopReason::Error)
            )
        {
            let usage = usage_tokens(&value["usage"]);
            if usage > 0 {
                total = usage;
                start = i + 1;
            }
        }
        latest_timestamp = latest_timestamp.max(timestamp);
    }
    messages.typed()[start..]
        .iter()
        .map(message_tokens)
        .fold(total, u64::saturating_add)
}

/// Clamp the requested output to available context, reserving 15% of the input or
/// 4,096 tokens. For tight windows Pi keeps the fixed margin and caps output at 32k.
pub fn max_tokens(req: &Request) -> Option<u64> {
    let requested = req.options["maxTokens"]
        .as_u64()
        .or_else(|| req.model["maxTokens"].as_u64())?;
    let Some(window) = req.model["contextWindow"].as_u64().filter(|&n| n > 0) else {
        return Some(requested.max(1));
    };
    let input = estimate_context_tokens(&req.messages);
    let remaining = window.saturating_sub(input);
    let margin = (u128::from(input) * 3).div_ceil(20) as u64;
    let mut room = remaining.saturating_sub(margin.max(SAFETY_TOKENS));
    if room < MIN_OUTPUT_WITH_RATIO_MARGIN {
        room = remaining
            .saturating_sub(SAFETY_TOKENS)
            .min(MIN_OUTPUT_WITH_RATIO_MARGIN);
    }
    Some(requested.min(room.max(1)))
}
