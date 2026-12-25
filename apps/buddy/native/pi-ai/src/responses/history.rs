//! Transcript -> Responses input. Item ids refer to response objects, while
//! call ids associate tool results; changing model invalidates the former.
use super::{
    Api,
    input::{custom_keys, update_effort},
    updates::Updates,
};
use crate::Context;
use lexora_agent_core::Request;
use serde_json::{Value, json};
use std::collections::HashMap;

// Match Pi's short, deterministic opaque identifiers for foreign or oversized
// item ids, including its use of JavaScript UTF-16 code units.
pub(super) fn short_id(value: &str) -> String {
    fn base36(mut n: u32) -> String {
        let mut digits = Vec::with_capacity(7);
        loop {
            digits.push(char::from_digit(n % 36, 36).expect("base-36 digit"));
            n /= 36;
            if n == 0 {
                break;
            }
        }
        digits.into_iter().rev().collect()
    }
    let (mut a, mut b) = (0xdead_beef_u32, 0x41c6_ce57_u32);
    for unit in value.encode_utf16().map(u32::from) {
        a = (a ^ unit).wrapping_mul(2_654_435_761);
        b = (b ^ unit).wrapping_mul(1_597_334_677);
    }
    let mix = |x: u32, y: u32| {
        (x ^ (x >> 16)).wrapping_mul(2_246_822_507) ^ (y ^ (y >> 13)).wrapping_mul(3_266_489_909)
    };
    a = mix(a, b);
    b = mix(b, a);
    base36(b) + &base36(a)
}

fn normalized(value: &str) -> String {
    value
        .chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_end_matches('_')
        .to_owned()
}

fn image(block: &Value) -> Value {
    let mime = block["mimeType"].as_str().unwrap_or("image/png");
    let data = block["data"].as_str().unwrap_or_default();
    json!({
        "type": "input_image",
        "image_url": format!("data:{mime};base64,{data}"),
        "detail": "auto"
    })
}

fn user(message: &Value, api: Api) -> Option<Value> {
    let content = &message["content"];
    let parts = if let Some(text) = content.as_str() {
        vec![json!({ "type": "input_text", "text": text })]
    } else {
        content
            .as_array()?
            .iter()
            .filter_map(|c| match c["type"].as_str()? {
                "text" => Some(json!({ "type": "input_text", "text": c["text"] })),
                "image" => Some(image(c)),
                "document" if c["mimeType"] == "application/pdf" => {
                    let mut file = json!({
                        "type": "input_file",
                        "filename": c["name"].as_str()
                            .or_else(|| c["filename"].as_str())
                            .unwrap_or("document.pdf"),
                        "file_data": format!("data:application/pdf;base64,{}", c["data"].as_str()?)
                    });
                    if api == Api::Codex {
                        file["detail"] = "high".into();
                    }
                    Some(file)
                }
                _ => None,
            })
            .collect()
    };
    if parts.is_empty() {
        return None;
    }
    let mut msg = json!({ "role": "user" });
    msg["content"] = Value::Array(parts);
    Some(msg)
}

fn result(content: &Value) -> Value {
    if let Some(text) = content.as_str() {
        return if text.trim().is_empty() {
            "(no tool output)".into()
        } else {
            text.into()
        };
    }
    let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
    let text = blocks
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let empty = text.trim().is_empty();
    let mut parts = Vec::new();
    for block in blocks.iter().filter(|b| b["type"] == "image") {
        if !empty && parts.is_empty() {
            parts.push(json!({ "type": "input_text", "text": text }));
        }
        parts.push(image(block));
    }
    if !parts.is_empty() {
        Value::Array(parts)
    } else if empty {
        "(no tool output)".into()
    } else {
        text.into()
    }
}

fn text(block: &Value, msg: usize, seq: usize, same: bool) -> Value {
    let serialized = block["textSignature"]
        .as_str()
        .filter(|s| same && !s.is_empty());
    let sig: Option<Value> = serialized
        .filter(|s| s.starts_with('{'))
        .and_then(|s| serde_json::from_str(s).ok())
        .filter(|v: &Value| v["v"] == 1);
    let id = sig.as_ref().and_then(|v| v["id"].as_str()).or(serialized);
    let id = match id {
        Some(id) if id.encode_utf16().count() > 64 => format!("msg_{}", short_id(id)),
        Some(id) => id.to_owned(),
        None if seq == 0 => format!("msg_pi_{msg}"),
        None => format!("msg_pi_{msg}_{seq}"),
    };
    let mut item = json!({
        "type": "message",
        "role": "assistant",
        "content": [{ "type": "output_text", "text": block["text"], "annotations": [] }],
        "status": "completed",
        "id": id
    });
    if let Some(phase @ ("commentary" | "final_answer")) =
        sig.as_ref().and_then(|v| v["phase"].as_str())
    {
        item["phase"] = phase.into();
    }
    item
}

fn call(block: &Value, custom: Option<&str>, same: bool, foreign: bool) -> Result<Value, String> {
    let full = block["id"].as_str().ok_or("Expected Responses tool id")?;
    let (call_id, item_id) = full.split_once('|').unwrap_or((full, ""));
    let mut item = json!({
        "call_id": if same { call_id.to_owned() } else { normalized(call_id) },
        "name": block["name"],
        "status": "completed"
    });
    let prefix = if custom.is_some() { "ctc_" } else { "fc_" };
    if same && item_id.starts_with(prefix) {
        item["id"] = item_id.into();
    } else if foreign && custom.is_none() && !item_id.is_empty() {
        item["id"] = format!("fc_{}", short_id(item_id)).into();
    }
    if same && let Some(namespace) = block.get("namespace") {
        item["namespace"] = namespace.clone();
    }
    if let Some(key) = custom {
        item["type"] = "custom_tool_call".into();
        item["input"] = block["arguments"][key]
            .as_str()
            .ok_or("Expected string input for grammar tool")?
            .into();
    } else {
        item["type"] = "function_call".into();
        item["arguments"] = block["arguments"].to_string().into();
    }
    Ok(item)
}

// OpenAI uses a fixed request effort and item overrides. Codex instead retains
// the first effort of the replayed history, then sends actual level changes.
#[derive(Default)]
struct Effort {
    first: Option<String>,
    last: Option<String>,
}

impl Effort {
    fn change(&mut self, api: Api, value: &str) -> Option<Value> {
        if api == Api::Codex {
            if self.last.as_deref() == Some(value) {
                return None;
            }
            self.last = Some(value.into());
            if self.first.is_none() {
                self.first = Some(value.into());
                return None;
            }
        }
        Some(json!({ "type": "configuration_update", "reasoning": { "effort": value } }))
    }
}

pub(super) fn render(
    req: &Request,
    ctx: &Context,
    body: &mut Value,
) -> Result<Option<String>, String> {
    let api = Api::of(req);
    let model = &req.model;
    let custom = custom_keys(req);
    let mut input = Vec::with_capacity(ctx.messages.len() + 2);
    let mut updates = Updates::new(req, ctx, body, &mut input)?;
    let update = update_effort(req);
    let mut effort = Effort::default();
    let mut calls = HashMap::new();
    for (idx, m) in ctx.messages.iter().enumerate() {
        if m["role"] != "toolResult" {
            updates.next_turn(&mut input, idx)?;
        }
        match m["role"].as_str() {
            Some("user") => {
                if let Some(msg) = user(m, api) {
                    input.push(msg);
                }
            }
            Some("assistant") => {
                let foreign = m["api"] != model["api"] || m["provider"] != model["provider"];
                let same = !foreign && m["model"] == model["id"];
                let first = input.len();
                let mut seq = 0;
                for block in m["content"].as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("thinking") if same => {
                            if let Some(sig) = block["thinkingSignature"].as_str() {
                                let item: Value = serde_json::from_str(sig)
                                    .map_err(|_| "Invalid Responses thinking signature")?;
                                if item["type"] == "reasoning" {
                                    input.push(item);
                                }
                            }
                        }
                        Some("text") => {
                            input.push(text(block, idx + updates.offset, seq, same));
                            seq += 1;
                        }
                        Some("toolCall") => {
                            let key = custom
                                .get(block["name"].as_str().unwrap_or_default())
                                .map(String::as_str);
                            let item = call(block, key, same, foreign)?;
                            calls.insert(
                                block["id"].as_str().unwrap_or_default(),
                                item["call_id"].clone(),
                            );
                            input.push(item);
                        }
                        _ => {}
                    }
                }
                if update.is_some()
                    && input.len() > first
                    && same
                    && let Some(level) = m["providerThinkingLevel"].as_str()
                    && let Some(item) = effort.change(api, level)
                {
                    input.insert(first, item);
                }
            }
            Some("toolResult") => {
                let full = m["toolCallId"].as_str().unwrap_or_default();
                let id = calls
                    .remove(full)
                    .unwrap_or_else(|| full.split('|').next().unwrap_or_default().into());
                let kind = if custom.contains_key(m["toolName"].as_str().unwrap_or_default()) {
                    "custom_tool_call_output"
                } else {
                    "function_call_output"
                };
                let mut item = json!({ "type": kind, "call_id": id });
                item["output"] = result(&m["content"]);
                input.push(item);
            }
            _ => {}
        }
    }
    updates.next_turn(&mut input, ctx.messages.len())?;
    if let Some(level) = update
        && let Some(item) = effort.change(api, level)
    {
        input.push(item);
    }
    body["input"] = Value::Array(input);
    Ok(effort.first)
}
