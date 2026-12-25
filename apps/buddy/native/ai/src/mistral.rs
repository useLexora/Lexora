//! Mistral Conversations uses the chat completions endpoint, with structured
//! thought chunks, per-call argument fragments and Mistral-specific cache hints.
use crate::{
    Context, HttpRequest, Output, api_key,
    parts::{Kind, Parts},
    reasoning,
    schema::tool_parameters,
    tool_arguments,
};
use lexora_agent_core::{ProviderEvent as Event, Request, StopReason};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

// Match Pi's stable shortHash for IDs from other providers. JavaScript hashes
// UTF-16 code units and uses the unsigned base-36 form of each 32-bit word.
fn short_id(seed: &str) -> String {
    fn write_base36(mut n: u32, out: &mut String) {
        let mut buf = [0; 7];
        let mut pos = buf.len();
        loop {
            pos -= 1;
            buf[pos] = b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize];
            n /= 36;
            if n == 0 {
                break;
            }
        }
        out.extend(buf[pos..].iter().copied().map(char::from));
    }
    let (mut a, mut b) = (0xdead_beef_u32, 0x41c6_ce57_u32);
    for c in seed.encode_utf16() {
        a = (a ^ u32::from(c)).wrapping_mul(2654435761);
        b = (b ^ u32::from(c)).wrapping_mul(1597334677);
    }
    let mix = |x: u32, y: u32| {
        (x ^ (x >> 16)).wrapping_mul(2246822507) ^ (y ^ (y >> 13)).wrapping_mul(3266489909)
    };
    a = mix(a, b);
    b = mix(b, a);
    let mut id = String::with_capacity(14);
    write_base36(b, &mut id);
    write_base36(a, &mut id);
    id.truncate(9);
    id
}

#[derive(Default)]
struct CallIds<'a> {
    mapped: HashMap<&'a str, String>,
    used: HashSet<String>,
}

impl<'a> CallIds<'a> {
    fn convert(&mut self, id: &'a str) -> &str {
        self.mapped.entry(id).or_insert_with(|| {
            let clean: String = id.chars().filter(char::is_ascii_alphanumeric).collect();
            let seed = if clean.is_empty() { id } else { &clean };
            let mut candidate = if clean.len() == 9 {
                clean.clone()
            } else {
                short_id(seed)
            };
            let mut attempt = 0;
            while !self.used.insert(candidate.clone()) {
                attempt += 1;
                candidate = short_id(&format!("{seed}:{attempt}"));
            }
            candidate
        })
    }
}

fn image(b: &Value) -> Value {
    let mime = b["mimeType"].as_str().unwrap_or_default();
    let data = b["data"].as_str().unwrap_or_default();
    json!({ "type": "image_url", "image_url": format!("data:{mime};base64,{data}") })
}

fn messages(req: &Request, ctx: &Context) -> Vec<Value> {
    let images = req.model["input"]
        .as_array()
        .is_some_and(|m| m.iter().any(|v| v == "image"));
    let mut messages = Vec::with_capacity(ctx.messages.len() + 1);
    if !ctx.system.is_empty() {
        messages.push(json!({ "role": "system", "content": ctx.system }));
    }
    let mut ids = CallIds::default();
    for msg in &ctx.messages {
        let blocks = msg["content"].as_array().into_iter().flatten();
        match msg["role"].as_str() {
            Some("user") => {
                if let Some(text) = msg["content"].as_str() {
                    messages.push(json!({ "role": "user", "content": text }));
                    continue;
                }
                let parts: Vec<_> = blocks
                    .clone()
                    .filter_map(|block| match block["type"].as_str() {
                        Some("text") => Some(json!({ "type": "text", "text": block["text"] })),
                        Some("image") if images => Some(image(block)),
                        _ => None,
                    })
                    .collect();
                if !parts.is_empty() {
                    let mut user = json!({ "role": "user" });
                    user["content"] = Value::Array(parts);
                    messages.push(user);
                } else if blocks.into_iter().any(|b| b["type"] == "image") {
                    messages.push(json!({
                        "role": "user",
                        "content": "(image omitted: model does not support images)"
                    }));
                }
            }
            Some("assistant") => {
                let same = msg["provider"] == req.model["provider"]
                    && msg["model"] == req.model["id"]
                    && msg["api"] == req.model["api"];
                let mut parts = Vec::new();
                let mut calls = Vec::new();
                for b in blocks {
                    let text = b["text"].as_str().unwrap_or_default();
                    let thought = b["thinking"].as_str().unwrap_or_default();
                    match b["type"].as_str() {
                        Some("text") if !text.trim().is_empty() => {
                            parts.push(json!({ "type": "text", "text": text }))
                        }
                        Some("thinking") if same && !thought.trim().is_empty() => {
                            parts.push(json!({
                                "type": "thinking",
                                "thinking": [{ "type": "text", "text": thought }]
                            }))
                        }
                        Some("toolCall") => {
                            let original = b["id"].as_str().unwrap_or_default();
                            let id = if same {
                                original
                            } else {
                                ids.convert(original)
                            };
                            let args = if b["arguments"].is_null() {
                                "{}".into()
                            } else {
                                b["arguments"].to_string()
                            };
                            calls.push(json!({
                                "id": id,
                                "index": 0,
                                "type": "function",
                                "function": { "name": b["name"], "arguments": args }
                            }));
                        }
                        _ => {}
                    }
                }
                if parts.is_empty() && calls.is_empty() {
                    continue;
                }
                let mut assistant = json!({ "role": "assistant", "prefix": false });
                if !parts.is_empty() {
                    assistant["content"] = Value::Array(parts);
                }
                if !calls.is_empty() {
                    assistant["tool_calls"] = Value::Array(calls);
                }
                messages.push(assistant);
            }
            Some("toolResult") => {
                let result = blocks
                    .clone()
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let had_images = blocks.clone().any(|b| b["type"] == "image");
                let mut text = if msg["isError"] == true {
                    String::from("[tool error] ")
                } else {
                    String::new()
                };
                if !result.trim().is_empty() {
                    text.push_str(result.trim());
                    if had_images && !images {
                        text.push_str("\n[tool image omitted: model does not support images]");
                    }
                } else {
                    text.push_str(match (had_images, images) {
                        (true, true) => "(see attached image)",
                        (true, false) => "(image omitted: model does not support images)",
                        _ => "(no tool output)",
                    });
                }
                let mut parts = vec![json!({ "type": "text", "text": text })];
                if images {
                    parts.extend(blocks.filter(|b| b["type"] == "image").map(image));
                }
                let id = msg["toolCallId"].as_str().unwrap_or_default();
                let mut tool = json!({
                    "role": "tool",
                    "name": msg["toolName"],
                    "tool_call_id": ids.mapped.get(id).map_or(id, String::as_str)
                });
                tool["content"] = Value::Array(parts);
                messages.push(tool);
            }
            _ => {}
        }
    }
    messages
}

pub(crate) fn request(req: &Request, ctx: &Context) -> Result<HttpRequest, String> {
    let options = &req.options;
    let base = req.model["baseUrl"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("https://api.mistral.ai")
        .trim_end_matches('/');
    let mut body = json!({ "model": req.model["id"], "stream": true });
    body["messages"] = Value::Array(messages(req, ctx));
    if !ctx.tools.is_empty() {
        let supports = req.model["compat"]["supportsStrictMode"]
            .as_bool()
            .unwrap_or(false);
        let mut declarations = Vec::with_capacity(ctx.tools.len());
        for tool in &ctx.tools {
            let (params, strict) = tool_parameters(tool, supports)?;
            let mut decl = json!({
                "type": "function",
                "function": {
                    "name": tool["name"],
                    "description": tool["description"],
                    "strict": strict
                }
            });
            decl["function"]["parameters"] = params;
            declarations.push(decl);
        }
        body["tools"] = Value::Array(declarations);
    }
    if req.model["reasoning"] == true {
        let level = reasoning(req);
        let map = &req.model["thinkingLevelMap"];
        if map.is_object() {
            if let Some(effort) = map[level.unwrap_or("off")]
                .as_str()
                .or(level.map(|_| "high"))
            {
                body["reasoning_effort"] = effort.into();
            }
        } else if level.is_some() {
            body["prompt_mode"] = "reasoning".into();
        }
    }
    for (from, to) in [
        ("temperature", "temperature"),
        ("maxTokens", "max_tokens"),
        ("topP", "top_p"),
        ("randomSeed", "random_seed"),
        ("presencePenalty", "presence_penalty"),
        ("frequencyPenalty", "frequency_penalty"),
        ("parallelToolCalls", "parallel_tool_calls"),
        ("safePrompt", "safe_prompt"),
        ("promptMode", "prompt_mode"),
        ("reasoningEffort", "reasoning_effort"),
        ("toolChoice", "tool_choice"),
    ] {
        if let Some(value) = options.get(from).filter(|v| !v.is_null()) {
            body[to] = value.clone();
        }
    }
    if let Some(format) = options.get("responseFormat").filter(|v| v.is_object()) {
        let mut wire = format.clone();
        if let Some(mut schema) = wire
            .as_object_mut()
            .and_then(|map| map.shift_remove("jsonSchema"))
        {
            if let Some(value) = schema
                .as_object_mut()
                .and_then(|map| map.shift_remove("schemaDefinition"))
            {
                schema["schema"] = value;
            }
            wire["json_schema"] = schema;
        }
        body["response_format"] = wire;
    }
    let path = if base.ends_with("/v1") {
        "chat/completions"
    } else {
        "v1/chat/completions"
    };
    let mut http = HttpRequest::new(format!("{base}/{path}"), body);
    http.headers
        .insert("accept".into(), "text/event-stream".into());
    if let Some(key) = api_key(req) {
        http.headers
            .insert("authorization".into(), format!("Bearer {key}"));
    }
    if let Some(session) = options["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty() && options["cacheRetention"] != "none")
    {
        http.body["prompt_cache_key"] = session.into();
        http.headers.insert("x-affinity".into(), session.into());
    }
    Ok(http)
}

#[derive(Deserialize)]
struct Chunk {
    id: Option<String>,
    choices: Vec<Choice>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Choice {
    finish_reason: Option<String>,
    delta: Option<Delta>,
}

#[derive(Deserialize)]
struct Delta {
    content: Option<Content>,
    tool_calls: Option<Vec<Call>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Content {
    Text(String),
    Items(Vec<Item>),
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Item {
    Text(String),
    Part(Part),
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Part {
    Text {
        text: Option<String>,
    },
    Thinking {
        thinking: Vec<Thought>,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct Thought {
    text: Option<String>,
}

#[derive(Deserialize)]
struct Call {
    id: Option<String>,
    index: Option<usize>,
    function: Function,
}

#[derive(Deserialize)]
struct Function {
    name: Option<String>,
    arguments: Option<Value>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Usage {
    prompt_tokens: u64,
    completion_tokens: u64,
    total_tokens: u64,
    #[serde(
        alias = "promptTokensDetails",
        alias = "prompt_token_details",
        alias = "promptTokenDetails"
    )]
    prompt_tokens_details: Option<PromptDetails>,
    #[serde(alias = "numCachedTokens")]
    num_cached_tokens: u64,
}

#[derive(Deserialize)]
struct PromptDetails {
    #[serde(alias = "cachedTokens")]
    cached_tokens: Option<u64>,
}

#[derive(Hash, Eq, PartialEq)]
enum Key {
    Index(usize),
    Id(String),
}

struct Pending {
    content_index: usize,
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
pub(crate) struct Decoder {
    blocks: Parts,
    response_id_seen: bool,
    finish_reason: Option<String>,
    // Dense insertion order for toolcall_end, independent of sparse wire indexes.
    positions: HashMap<Key, usize>,
    pending: Vec<Pending>,
}

impl Decoder {
    pub(crate) fn new(_req: &Request) -> Self {
        Self::default()
    }

    fn content(&mut self, content: Content, out: &mut Output) {
        // Empty strings interspersed with thoughts must not split one thought
        // into several blocks; Mistral rejects that history on replay.
        let mut emit = |kind, text: String| {
            if !text.is_empty() {
                self.blocks.delta(out, kind, text, None)
            }
        };
        match content {
            Content::Text(text) => emit(Kind::Text, text),
            Content::Items(items) => {
                for item in items {
                    match item {
                        Item::Text(s) | Item::Part(Part::Text { text: Some(s) }) => {
                            emit(Kind::Text, s)
                        }
                        Item::Part(Part::Thinking { thinking }) => emit(
                            Kind::Thinking,
                            thinking.into_iter().filter_map(|t| t.text).collect(),
                        ),
                        _ => {}
                    }
                }
            }
        }
    }

    fn call(&mut self, chunk: Call, out: &mut Output) -> Result<(), String> {
        self.blocks.close(out);
        let id = chunk.id.filter(|id| !id.is_empty() && id != "null");
        let key = match (chunk.index, id.as_ref()) {
            (Some(index), _) => Key::Index(index),
            (None, Some(id)) => Key::Id(id.clone()),
            _ => Key::Index(0),
        };
        let position = *self.positions.entry(key).or_insert_with(|| {
            let content_index = self.blocks.tool(out);
            let id = id.unwrap_or_else(|| {
                short_id(&format!("toolcall{}", chunk.index.unwrap_or_default()))
            });
            let name = chunk.function.name.unwrap_or_default();
            out.emit(Event::ToolCallStart {
                content_index,
                id: id.clone(),
                tool_name: name.clone(),
            });
            let position = self.pending.len();
            self.pending.push(Pending {
                content_index,
                id,
                name,
                arguments: String::new(),
            });
            position
        });
        let pending = &mut self.pending[position];
        let delta = match chunk.function.arguments {
            Some(Value::String(s)) => s,
            Some(v) if v.is_object() => v.to_string(),
            Some(_) => return Err("Invalid Mistral tool arguments".into()),
            None => return Ok(()),
        };
        pending.arguments.push_str(&delta);
        out.emit(Event::ToolCallDelta {
            content_index: pending.content_index,
            delta,
        });
        Ok(())
    }

    pub(crate) fn push(&mut self, data: &str, out: &mut Output) -> Result<(), String> {
        if data.trim() == "[DONE]" {
            return self.eof(out);
        }
        let chunk: Chunk = serde_json::from_str(data)
            .map_err(|e| format!("Invalid Mistral streaming event: {e}"))?;
        if !self.response_id_seen
            && let Some(id) = chunk.id.filter(|s| !s.is_empty())
        {
            out.meta("responseId", id);
            self.response_id_seen = true;
        }
        if let Some(u) = chunk.usage {
            let cached = u
                .prompt_tokens_details
                .and_then(|d| d.cached_tokens)
                .unwrap_or(u.num_cached_tokens)
                .min(u.prompt_tokens);
            out.usage(u.prompt_tokens - cached, u.completion_tokens, cached, 0);
            if u.total_tokens > 0 {
                out.total(u.total_tokens);
            }
        }
        if let Some(choice) = chunk.choices.into_iter().next() {
            if let Some(reason) = choice.finish_reason.filter(|s| !s.is_empty()) {
                out.meta("rawStopReason", reason.as_str());
                self.finish_reason = Some(reason);
            }
            if let Some(delta) = choice.delta {
                if let Some(content) = delta.content {
                    self.content(content, out);
                }
                for call in delta.tool_calls.into_iter().flatten() {
                    self.call(call, out)?;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn eof(&mut self, out: &mut Output) -> Result<(), String> {
        self.blocks.close(out);
        for pending in self.pending.drain(..) {
            if pending.name.is_empty() {
                return Err("Missing Mistral function name".into());
            }
            let mut tool_call = json!({
                "type": "toolCall",
                "id": pending.id,
                "name": pending.name
            });
            tool_call["arguments"] = match tool_arguments(&pending.arguments) {
                Ok(value) => value,
                Err(error) => {
                    tool_call["argumentsError"] =
                        format!("{error}\n\nReceived arguments:\n{}", pending.arguments).into();
                    json!({})
                }
            };
            out.emit(Event::ToolCallEnd {
                content_index: pending.content_index,
                tool_call,
            });
        }
        let reason = match self.finish_reason.as_deref() {
            Some("stop") => StopReason::Stop,
            Some("length" | "model_length") => StopReason::Length,
            Some("tool_calls") => StopReason::ToolUse,
            Some(other) => return Err(format!("Provider stopped with: {other}")),
            None => return Err("Mistral stream ended without a finish reason".into()),
        };
        out.finish(reason);
        Ok(())
    }
}
