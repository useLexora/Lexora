//! Resolve the transcript before projecting it into each provider's wire format.
use lexora_agent_core::{Request, Role, StopReason, now_ms};
use serde_json::{Value, json};
use std::{borrow::Cow, collections::HashSet};

pub(crate) struct Context<'a> {
    pub tools: Vec<Value>,
    pub messages: Vec<Cow<'a, Value>>,
    pub system: String,
}

pub(crate) fn reasoning(req: &Request) -> Option<&'static str> {
    let requested = req.options["reasoning"]
        .as_str()
        .or_else(|| req.options["reasoningEffort"].as_str())
        .unwrap_or("off");
    let level = clamp_thinking_level(&req.model, requested);
    (level != "off").then_some(level)
}

pub fn clamp_thinking_level(model: &Value, requested: &str) -> &'static str {
    const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    if model["reasoning"] != true {
        return "off";
    }
    let i = LEVELS.iter().position(|s| *s == requested).unwrap_or(0);
    LEVELS[i..]
        .iter()
        .chain(LEVELS[..i].iter().rev())
        .copied()
        .find(|&s| match model["thinkingLevelMap"].get(s) {
            Some(value) => !value.is_null(),
            None => !matches!(s, "max" | "xhigh"),
        })
        .unwrap_or("off")
}

enum BlockEdit {
    Keep,
    Remove,
    Replace(Value),
}

/// Keep an unchanged message borrowed. When an edit is necessary, copy only
/// retained blocks: an omitted image can be much larger than the request.
fn project_blocks<'a>(
    message: &'a Value,
    blocks: &'a [Value],
    mut edit: impl FnMut(&'a Value) -> BlockEdit,
) -> Cow<'a, Value> {
    let mut changed: Option<Vec<Value>> = None;
    for (index, block) in blocks.iter().enumerate() {
        let action = edit(block);
        if changed.is_none() && matches!(action, BlockEdit::Keep) {
            continue;
        }
        let output = changed.get_or_insert_with(|| {
            let mut output = Vec::with_capacity(blocks.len());
            output.extend_from_slice(&blocks[..index]);
            output
        });
        match action {
            BlockEdit::Keep => output.push(block.clone()),
            BlockEdit::Replace(value) => output.push(value),
            BlockEdit::Remove => {}
        }
    }
    let Some(values) = changed else {
        return Cow::Borrowed(message);
    };
    let mut content = Value::Array(values);
    let fields = message
        .as_object()
        .expect("a message with content is an object");
    let projected = fields
        .iter()
        .map(|(key, value)| {
            let value = if key == "content" {
                content.take()
            } else {
                value.clone()
            };
            (key.clone(), value)
        })
        .collect();
    Cow::Owned(Value::Object(projected))
}

fn project_assistant<'a>(
    original: &'a Value,
    blocks: &'a [Value],
    model: &Value,
    pending: &mut Vec<(&'a str, &'a str)>,
) -> Cow<'a, Value> {
    let same = original["provider"] == model["provider"]
        && original["model"] == model["id"]
        && original["api"] == model["api"];
    project_blocks(original, blocks, |block| {
        match block["type"].as_str() {
            Some("thinking") => {
                let keep = same
                    && (block["redacted"] == true
                        || !block["thinkingSignature"].is_null()
                        || block["thinking"]
                            .as_str()
                            .is_some_and(|s| !s.trim().is_empty()));
                if !keep {
                    return BlockEdit::Remove;
                }
            }
            Some("text") if !same => {
                return BlockEdit::Replace(json!({ "type": "text", "text": block["text"] }));
            }
            Some("toolCall") => {
                if let Some(id) = block["id"].as_str() {
                    pending.push((id, block["name"].as_str().unwrap_or_default()));
                }
                if !same
                    && let Some(fields) = block.as_object()
                    && fields.contains_key("thoughtSignature")
                {
                    let call = fields
                        .iter()
                        .filter(|(key, _)| key.as_str() != "thoughtSignature")
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect();
                    return BlockEdit::Replace(Value::Object(call));
                }
            }
            _ => {}
        }
        BlockEdit::Keep
    })
}

fn downgrade_images<'a>(
    original: &'a Value,
    blocks: &'a [Value],
    placeholder: &str,
) -> Cow<'a, Value> {
    let mut last = false;
    project_blocks(original, blocks, |block| {
        if block["type"] == "image" {
            if last {
                return BlockEdit::Remove;
            }
            last = true;
            return BlockEdit::Replace(json!({ "type": "text", "text": placeholder }));
        }
        last = block["text"] == placeholder;
        BlockEdit::Keep
    })
}

impl<'a> Context<'a> {
    pub fn resolve(req: &'a Request) -> Self {
        let (system, tools) = req.messages.system_prompt_and_tools();
        let vision = req.model["input"]
            .as_array()
            .is_some_and(|xs| xs.iter().any(|v| v == "image"));
        let mut messages = Vec::with_capacity(req.messages.len());
        let mut pending = Vec::new();
        let mut answered = HashSet::new();
        let close = |messages: &mut Vec<Cow<'a, Value>>,
                     pending: &mut Vec<(&'a str, &'a str)>,
                     answered: &mut HashSet<&'a str>| {
            for (id, name) in pending.drain(..) {
                if !answered.contains(id) {
                    messages.push(Cow::Owned(json!({
                        "role": "toolResult",
                        "toolCallId": id,
                        "toolName": name,
                        "content": [{ "type": "text", "text": "No result provided" }],
                        "isError": true,
                        "timestamp": now_ms()
                    })));
                }
            }
            answered.clear();
        };
        for message in req.messages.typed() {
            let role = message.role();
            if matches!(role, Role::System | Role::Custom) {
                continue;
            }
            if role != Role::ToolResult {
                close(&mut messages, &mut pending, &mut answered);
            }
            if role == Role::Assistant
                && matches!(
                    message.stop_reason(),
                    Some(StopReason::Error | StopReason::Aborted)
                )
            {
                continue;
            }
            let original = message.as_value();
            if role == Role::ToolResult
                && !pending.is_empty()
                && let Some(id) = original["toolCallId"].as_str()
            {
                answered.insert(id);
            }
            let projected = match &original["content"] {
                Value::Null => {
                    let mut msg = original.clone();
                    msg["content"] = json!([]);
                    Cow::Owned(msg)
                }
                Value::Array(blocks) if role == Role::Assistant => {
                    project_assistant(original, blocks, &req.model, &mut pending)
                }
                Value::Array(blocks) if !vision => {
                    let placeholder = if role == Role::User {
                        "(image omitted: model does not support images)"
                    } else {
                        "(tool image omitted: model does not support images)"
                    };
                    downgrade_images(original, blocks, placeholder)
                }
                _ => Cow::Borrowed(original),
            };
            messages.push(projected);
        }
        close(&mut messages, &mut pending, &mut answered);
        Self {
            system,
            tools,
            messages,
        }
    }
}

#[cfg(test)]
mod tests;

pub(crate) fn tool_arguments(raw: &str) -> Result<Value, String> {
    if raw.trim().is_empty() {
        return Ok(json!({}));
    }
    let parsed =
        serde_json::from_str::<Value>(raw).map_err(|e| format!("Invalid JSON arguments: {e}"))?;
    if parsed.is_object() {
        Ok(parsed)
    } else {
        Err("Tool arguments must be an object".into())
    }
}
