//! Anthropic Messages, including the block protocol also used by ConverseStream.
use crate::{Context, HttpRequest, Output, api_key, reasoning, schema::tool_parameters};
use base64::{Engine, engine::general_purpose::STANDARD};
use lexora_agent_core::{ProviderEvent as Event, Request, StopReason};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(crate) fn call_id(id: &Value) -> String {
    id.as_str()
        .unwrap_or_default()
        .chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub(crate) fn budget(req: &Request, level: &str) -> (u64, u64) {
    let level = match level {
        "xhigh" | "max" => "high",
        other => other,
    };
    let budget = req.options["thinkingBudgets"][level]
        .as_u64()
        .unwrap_or(match level {
            "minimal" => 1024,
            "low" => 2048,
            "medium" => 8192,
            _ => 16384,
        });
    let limit = req.model["maxTokens"].as_u64().unwrap_or(8192);
    let max = req.options["maxTokens"]
        .as_u64()
        .unwrap_or(limit)
        .saturating_add(budget)
        .min(limit);
    (max, budget.min(max.saturating_sub(1024)))
}

pub(crate) fn effort<'a>(req: &'a Request, level: &str) -> &'a str {
    req.model["thinkingLevelMap"][level]
        .as_str()
        .unwrap_or(match level {
            "minimal" | "low" => "low",
            "medium" => "medium",
            _ => "high",
        })
}

fn content(block: &Value) -> Option<Value> {
    match block["type"].as_str()? {
        "text" => block["text"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(|s| json!({ "type": "text", "text": s })),
        "image" => Some(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": block["mimeType"],
                "data": block["data"]
            }
        })),
        "document" => Some(json!({
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": block["mimeType"],
                "data": block["data"]
            }
        })),
        _ => None,
    }
}

pub(crate) fn error_caption(m: &Value) -> String {
    format!(
        "Images from the error result of tool call {} ({}):",
        m["toolCallId"].as_str().unwrap_or_default(),
        m["toolName"].as_str().unwrap_or_default()
    )
}

pub(crate) const ATTACHED: &str = "(image attached after the tool results)";

fn tool_result(m: &Value, after: &mut Vec<Value>) -> Value {
    let error = m["isError"] == true;
    let mut blocks = Vec::new();
    let mut images = false;
    for block in m["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(content)
    {
        if block["type"] == "image" {
            if error {
                if !images {
                    after.push(json!({ "type": "text", "text": error_caption(m) }));
                }
                after.push(block);
                images = true;
                if blocks.last().is_none_or(|b: &Value| b["text"] != ATTACHED) {
                    blocks.push(json!({ "type": "text", "text": ATTACHED }));
                }
                continue;
            }
            images = true;
        }
        blocks.push(block);
    }
    let value = if !error && images {
        if !blocks.iter().any(|b| b["type"] == "text") {
            blocks.insert(0, json!({ "type": "text", "text": "(see attached image)" }));
        }
        Value::Array(blocks)
    } else {
        Value::String(
            blocks
                .iter()
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
        )
    };
    json!({
        "type": "tool_result",
        "tool_use_id": call_id(&m["toolCallId"]),
        "is_error": error,
        "content": value
    })
}

fn messages(req: &Request, ctx: &Context, cache: Option<&Value>, managed: bool) -> Vec<Value> {
    let mut result = Vec::with_capacity(ctx.messages.len());
    let mut iter = ctx.messages.iter().peekable();
    while let Some(m) = iter.next() {
        let mut blocks = Vec::new();
        let role = match m["role"].as_str() {
            Some("user") => {
                if let Some(text) = m["content"].as_str().filter(|s| !s.trim().is_empty()) {
                    result.push(json!({ "role": "user", "content": text }));
                    continue;
                }
                blocks.extend(
                    m["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(content),
                );
                "user"
            }
            Some("assistant") => {
                for b in m["content"].as_array().into_iter().flatten() {
                    let v = match b["type"].as_str() {
                        Some("text") => match content(b) {
                            Some(v) => v,
                            None => continue,
                        },
                        Some("toolCall") => {
                            json!({
                                "type": "tool_use",
                                "id": call_id(&b["id"]),
                                "name": b["name"],
                                "input": b["arguments"]
                            })
                        }
                        Some("thinking") => {
                            let sig = b["thinkingSignature"].as_str().unwrap_or_default();
                            let text = b["thinking"].as_str().unwrap_or_default();
                            if b["redacted"] == true {
                                if sig.is_empty() {
                                    continue;
                                }
                                json!({ "type": "redacted_thinking", "data": sig })
                            } else if sig.trim().is_empty() && text.trim().is_empty() {
                                continue;
                            } else if sig.trim().is_empty()
                                && req.model["compat"]["allowEmptySignature"] != true
                            {
                                json!({ "type": "text", "text": text })
                            } else {
                                json!({ "type": "thinking", "thinking": text, "signature": sig })
                            }
                        }
                        _ => continue,
                    };
                    blocks.push(v);
                }
                if managed
                    && !blocks.is_empty()
                    && m["api"] == "anthropic-messages"
                    && m["provider"] == req.model["provider"]
                    && let Some(level @ ("low" | "medium" | "high" | "xhigh" | "max")) =
                        m["providerThinkingLevel"].as_str()
                {
                    result.push(json!({
                        "role": "system",
                        "content": [],
                        "output_config": { "effort": level }
                    }));
                }
                "assistant"
            }
            Some("toolResult") => {
                let mut after = Vec::new();
                blocks.push(tool_result(m, &mut after));
                while let Some(next) = iter.next_if(|v| v["role"] == "toolResult") {
                    blocks.push(tool_result(next, &mut after));
                }
                blocks.append(&mut after);
                "user"
            }
            _ => continue,
        };
        if !blocks.is_empty() {
            let mut message = json!({ "role": role });
            message["content"] = blocks.into();
            result.push(message);
        }
    }
    if let Some(cache) = cache
        && let Some(last) = result.last_mut().filter(|m| m["role"] == "user")
    {
        if let Value::String(text) = &last["content"] {
            last["content"] = json!([{ "type": "text", "text": text }]);
        }
        if let Some(block) = last["content"].as_array_mut().and_then(|b| b.last_mut()) {
            block["cache_control"] = cache.clone();
        }
    }
    if managed {
        result.push(json!({
            "role": "system",
            "content": [],
            "output_config": { "effort": effort(req, reasoning(req).unwrap_or("high")) }
        }));
    }
    result
}

fn strict_supported(schema: &Value) -> bool {
    let Some(obj) = schema.as_object() else {
        return true;
    };
    for (k, v) in obj {
        match k.as_str() {
            "minimum" | "maximum" | "exclusiveMinimum" | "exclusiveMaximum" | "multipleOf"
            | "maxItems" | "uniqueItems" | "minContains" | "maxContains" | "minProperties"
            | "maxProperties" => return false,
            "minItems" if v != 0 && v != 1 => return false,
            "format"
                if !matches!(
                    v.as_str(),
                    Some(
                        "date-time"
                            | "time"
                            | "date"
                            | "duration"
                            | "email"
                            | "hostname"
                            | "uri"
                            | "ipv4"
                            | "ipv6"
                            | "uuid"
                    )
                ) =>
            {
                return false;
            }
            "properties"
                if v.as_object()
                    .is_some_and(|p| !p.values().all(strict_supported)) =>
            {
                return false;
            }
            "items" if !strict_supported(v) => return false,
            "anyOf"
                if v.as_array()
                    .is_some_and(|a| !a.iter().all(strict_supported)) =>
            {
                return false;
            }
            _ => {}
        }
    }
    true
}

pub(crate) fn request(req: &Request, ctx: &Context) -> Result<HttpRequest, String> {
    let opt = &req.options;
    let compat = &req.model["compat"];
    let base = req.model["baseUrl"]
        .as_str()
        .unwrap_or("https://api.anthropic.com")
        .trim_end_matches('/');
    let path = if base.ends_with("/v1") {
        "/messages"
    } else {
        "/v1/messages"
    };
    let mut http = HttpRequest::new(
        format!("{base}{path}?beta=true"),
        json!({
            "model": req.model["id"],
            "stream": true,
            "max_tokens": opt["maxTokens"].as_u64()
                .or_else(|| req.model["maxTokens"].as_u64())
                .unwrap_or(8192),
        }),
    );
    http.headers
        .insert("anthropic-version".into(), "2023-06-01".into());
    if let Some(key) = api_key(req) {
        if key.starts_with("sk-ant-oat") || req.model["provider"] == "github-copilot" {
            http.headers
                .insert("authorization".into(), format!("Bearer {key}"));
        } else {
            http.headers.insert("x-api-key".into(), key.into());
        }
    }
    // Buddy's withProviderRequestContext adds this header even when prompt
    // caching is disabled. Model and explicit request headers take precedence.
    if let Some(session) = opt["sessionId"].as_str().filter(|s| !s.is_empty())
        && compat["sendSessionAffinityHeaders"] != false
    {
        http.headers
            .insert("x-session-affinity".into(), session.into());
        if opt["cacheRetention"] != "none"
            && (compat["sessionAffinityFormat"] == "openrouter"
                || req.model["provider"] == "openrouter"
                || base.contains("openrouter.ai"))
        {
            http.headers.insert("x-session-id".into(), session.into());
        }
    }
    let mut betas = Vec::new();
    if api_key(req).is_some_and(|s| s.starts_with("sk-ant-oat")) {
        betas.push("oauth-2025-04-20");
    }
    let cache = match opt["cacheRetention"].as_str() {
        Some("none") => None,
        Some("long") if compat["supportsLongCacheRetention"] != false => {
            Some(json!({ "type": "ephemeral", "ttl": "1h" }))
        }
        _ => Some(json!({ "type": "ephemeral" })),
    };
    let body = &mut http.body;
    if !ctx.system.is_empty() {
        body["system"] = json!([{ "type": "text", "text": ctx.system }]);
        if let Some(c) = &cache {
            body["system"][0]["cache_control"] = c.clone();
        }
    }
    if !ctx.tools.is_empty() {
        let eager = compat["supportsEagerToolInputStreaming"] != false;
        if !eager {
            betas.push("fine-grained-tool-streaming-2025-05-14");
        }
        let mut tools = Vec::with_capacity(ctx.tools.len());
        for tool in &ctx.tools {
            let (params, strict) = tool_parameters(
                tool,
                compat["supportsStrictTools"] == true && strict_supported(&tool["parameters"]),
            )?;
            let mut schema = if strict {
                params
            } else {
                let mut schema = json!({ "type": "object", "properties": {}, "required": [] });
                for k in [
                    "properties",
                    "required",
                    "additionalProperties",
                    "$schema",
                    "$defs",
                    "definitions",
                ] {
                    if let Some(v) = params.get(k) {
                        schema[k] = v.clone();
                    }
                }
                schema
            };
            if schema["properties"].is_null() {
                schema["properties"] = json!({});
            }
            if schema["required"].is_null() {
                schema["required"] = json!([]);
            }
            let mut definition = json!({
                "name": tool["name"],
                "description": tool["description"]
            });
            definition["input_schema"] = schema;
            if strict {
                definition["strict"] = true.into();
            }
            if eager {
                definition["eager_input_streaming"] = true.into();
            }
            tools.push(definition);
        }
        if compat["supportsCacheControlOnTools"] != false
            && let Some(c) = &cache
            && let Some(last) = tools.last_mut()
        {
            last["cache_control"] = c.clone();
        }
        body["tools"] = tools.into();
    }
    if let Some(choice) = opt.get("toolChoice") {
        body["tool_choice"] = if choice.is_string() {
            json!({ "type": choice })
        } else {
            choice.clone()
        };
    }
    let level = reasoning(req).filter(|_| req.model["reasoning"] == true);
    let disabled = req.model["reasoning"] == true
        && level.is_none()
        && req.model["thinkingLevelMap"].get("off") != Some(&Value::Null);
    let managed = compat["supportsMidConvoEffort"] == true && !disabled;
    body["messages"] = messages(req, ctx, cache.as_ref(), managed).into();
    if disabled {
        body["thinking"] = json!({ "type": "disabled" });
    } else if managed {
        body["thinking"] = json!({
            "type": "adaptive",
            "display": "summarized",
            "block_binding": { "prefix_mismatch_behavior": "drop_block" }
        });
        body["output_config"] = json!({ "effort": "low" });
        betas.extend([
            "mid-conversation-output-config-2026-07-01",
            "thinking-binding-controls-2026-08-01",
        ]);
    } else if let Some(level) = level {
        if compat["forceAdaptiveThinking"] == true {
            body["thinking"] = json!({ "type": "adaptive", "display": "summarized" });
            body["output_config"] = json!({ "effort": effort(req, level) });
        } else {
            let (max, thinking) = budget(req, level);
            body["max_tokens"] = max.into();
            if thinking == 0 {
                return Err("Anthropic thinking leaves no room for an answer".into());
            }
            body["thinking"] =
                json!({ "type": "enabled", "display": "summarized", "budget_tokens": thinking });
            if opt["interleavedThinking"] != false {
                betas.push("interleaved-thinking-2025-05-14");
            }
        }
    }
    if level.is_none()
        && compat["supportsTemperature"] != false
        && compat["supportsMidConvoEffort"] != true
        && let Some(temp) = opt.get("temperature")
    {
        body["temperature"] = temp.clone();
    }
    if let Some(user) = opt["metadata"]["user_id"].as_str() {
        body["metadata"] = json!({ "user_id": user });
    }
    if let Some(fallbacks) = compat["allowedFallbackModels"]
        .as_array()
        .filter(|f| !f.is_empty())
    {
        body["fallbacks"] = Value::Array(
            fallbacks
                .iter()
                .map(|f| json!({ "model": f["model"] }))
                .collect(),
        );
        betas.push("server-side-fallback-2026-07-01");
    }
    if !betas.is_empty() {
        http.headers
            .insert("anthropic-beta".into(), betas.join(","));
    }
    Ok(http)
}

// Wire indices can be sparse, interleaved, and reused after a block closes.
// Keep parser state off the transcript. Tool JSON is parsed once at block stop.
enum Open {
    Text,
    Thinking {
        signature: String,
        encrypted: Option<Vec<u8>>,
    },
    Tool {
        raw: String,
        initial: Value,
        id: String,
        name: String,
    },
}

#[derive(Default)]
pub(crate) struct Blocks {
    next: usize,
    open: BTreeMap<u32, (usize, Open)>,
}

impl Blocks {
    pub(crate) fn contains(&self, index: u32) -> bool {
        self.open.contains_key(&index)
    }

    fn begin(&mut self, index: u32, state: Open) -> Result<usize, String> {
        if self.contains(index) || self.next >= 65_536 {
            return Err(format!("Unexpected content block start: {index}"));
        }
        let i = self.next;
        self.next += 1;
        self.open.insert(index, (i, state));
        Ok(i)
    }

    pub(crate) fn text(&mut self, index: u32, out: &mut Output) -> Result<(), String> {
        let content_index = self.begin(index, Open::Text)?;
        out.emit(Event::TextStart { content_index });
        Ok(())
    }

    pub(crate) fn thinking(
        &mut self,
        index: u32,
        signature: String,
        out: &mut Output,
    ) -> Result<(), String> {
        let content_index = self.begin(
            index,
            Open::Thinking {
                signature,
                encrypted: None,
            },
        )?;
        out.emit(Event::ThinkingStart { content_index });
        Ok(())
    }

    pub(crate) fn tool(
        &mut self,
        index: u32,
        id: String,
        tool_name: String,
        input: Value,
        out: &mut Output,
    ) -> Result<(), String> {
        if !input.is_null() && !input.is_object() {
            return Err("Tool call input must be an object".into());
        }
        if id.trim().is_empty() || tool_name.trim().is_empty() {
            return Err("Incomplete tool call identity".into());
        }
        let content_index = self.begin(
            index,
            Open::Tool {
                raw: String::new(),
                initial: input,
                id: id.clone(),
                name: tool_name.clone(),
            },
        )?;
        out.emit(Event::ToolCallStart {
            content_index,
            id,
            tool_name,
        });
        Ok(())
    }

    pub(crate) fn delta(
        &mut self,
        index: u32,
        delta: Delta,
        out: &mut Output,
    ) -> Result<(), String> {
        if matches!(delta, Delta::Other) {
            return Ok(());
        }
        let (i, open) = self
            .open
            .get_mut(&index)
            .ok_or_else(|| format!("Delta for missing block {index}"))?;
        let content_index = *i;
        match (open, delta) {
            (Open::Text, Delta::Text { text }) => out.emit(Event::TextDelta {
                content_index,
                delta: text,
            }),
            (Open::Thinking { .. }, Delta::Thinking { thinking }) => {
                out.emit(Event::ThinkingDelta {
                    content_index,
                    delta: thinking,
                })
            }
            (
                Open::Thinking {
                    signature,
                    encrypted,
                },
                Delta::Signature { signature: piece },
            ) => {
                if encrypted.is_none() {
                    signature.push_str(&piece);
                }
            }
            (Open::Tool { raw, .. }, Delta::InputJson { partial_json }) => {
                raw.push_str(&partial_json);
                out.emit(Event::ToolCallDelta {
                    content_index,
                    delta: partial_json,
                });
            }
            _ => return Err(format!("Unexpected delta for block {index}")),
        }
        Ok(())
    }

    // Bedrock sends independently base64-encoded chunks. Anthropic supplies one
    // opaque signature, which must not be decoded and re-encoded.
    pub(crate) fn redact(
        &mut self,
        index: u32,
        bytes: Option<Vec<u8>>,
        out: &mut Output,
    ) -> Result<(), String> {
        let Some((i, Open::Thinking { encrypted, .. })) = self.open.get_mut(&index) else {
            return Err(format!("Redaction for non-thinking block {index}"));
        };
        let content_index = *i;
        if encrypted.is_none() {
            out.emit(Event::BlockMeta {
                content_index,
                key: "redacted".into(),
                value: true.into(),
            });
            out.emit(Event::ThinkingDelta {
                content_index,
                delta: "[Reasoning redacted]".into(),
            });
        }
        if let Some(bytes) = bytes {
            encrypted.get_or_insert_default().extend(bytes);
        }
        Ok(())
    }

    pub(crate) fn close(&mut self, index: u32, out: &mut Output) -> Result<(), String> {
        let Some((content_index, block)) = self.open.remove(&index) else {
            return Err(format!("Unexpected stop for block {index}"));
        };
        let event = match block {
            Open::Text => Event::TextEnd {
                content_index,
                content_signature: None,
            },
            Open::Thinking {
                signature,
                encrypted,
            } => {
                let signature = encrypted
                    .map(|bytes| STANDARD.encode(bytes))
                    .unwrap_or(signature);
                Event::ThinkingEnd {
                    content_index,
                    content_signature: Some(signature.into()),
                }
            }
            Open::Tool {
                raw,
                initial,
                id,
                name,
            } => {
                let args = if raw.is_empty() && initial.is_object() {
                    Ok(initial)
                } else {
                    crate::tool_arguments(&raw)
                };
                let mut tool_call = json!({ "type": "toolCall" });
                tool_call["id"] = id.into();
                tool_call["name"] = name.into();
                match args {
                    Ok(v) => tool_call["arguments"] = v,
                    Err(e) => {
                        tool_call["arguments"] = json!({});
                        tool_call["argumentsError"] = e.into();
                    }
                }
                Event::ToolCallEnd {
                    content_index,
                    tool_call,
                }
            }
        };
        out.emit(event);
        Ok(())
    }

    pub(crate) fn check_end(&mut self, reason: StopReason, out: &mut Output) -> Result<(), String> {
        // Some Bedrock responses omit contentBlockStop for redacted reasoning.
        // Never implicitly accept a still-open tool call.
        let redacted: Vec<_> = self
            .open
            .iter()
            .filter_map(|(&i, (_, b))| {
                matches!(
                    b,
                    Open::Thinking {
                        encrypted: Some(_),
                        ..
                    }
                )
                .then_some(i)
            })
            .collect();
        for index in redacted {
            self.close(index, out)?;
        }
        if !self.open.is_empty() && !matches!(reason, StopReason::Length | StopReason::Error) {
            return Err("Incomplete content block".into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Frame {
    MessageStart {
        message: MessageInfo,
    },
    ContentBlockStart {
        index: u32,
        content_block: Block,
    },
    ContentBlockDelta {
        index: u32,
        delta: Delta,
    },
    ContentBlockStop {
        index: u32,
    },
    MessageDelta {
        delta: Stop,
        usage: Option<Usage>,
        input_transformations: Option<Vec<Transformation>>,
    },
    MessageStop,
    Error {
        error: ApiError,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct MessageInfo {
    id: Option<String>,
    model: Option<String>,
    usage: Option<Usage>,
    input_transformations: Option<Vec<Transformation>>,
}

#[derive(Deserialize)]
struct Transformation {
    #[serde(rename = "type")]
    kind: Option<String>,
    path: Option<Value>,
    reason: Option<String>,
}

#[derive(Deserialize)]
struct ApiError {
    message: String,
}

#[derive(Deserialize)]
struct Stop {
    stop_reason: Option<String>,
    stop_details: Option<Details>,
}

#[derive(Deserialize)]
struct Details {
    explanation: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Block {
    Text {
        #[serde(default)]
        text: String,
    },
    Thinking {
        #[serde(default)]
        thinking: String,
        #[serde(default)]
        signature: String,
    },
    RedactedThinking {
        data: String,
    },
    ToolUse {
        id: String,
        name: String,
        #[serde(default)]
        input: Value,
    },
    Fallback,
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum Delta {
    #[serde(rename = "text_delta")]
    Text { text: String },
    #[serde(rename = "thinking_delta")]
    Thinking { thinking: String },
    #[serde(rename = "signature_delta")]
    Signature { signature: String },
    #[serde(rename = "input_json_delta")]
    InputJson { partial_json: String },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct Usage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_creation: Option<CacheCreation>,
    output_tokens_details: Option<OutputDetails>,
    cost: Option<f64>,
    is_byok: Option<bool>,
    cost_details: Option<CostDetails>,
}

#[derive(Deserialize)]
struct CacheCreation {
    ephemeral_1h_input_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct OutputDetails {
    thinking_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct CostDetails {
    upstream_inference_cost: Option<f64>,
    upstream_inference_prompt_cost: Option<f64>,
    upstream_inference_completions_cost: Option<f64>,
}

impl Usage {
    fn billed(&self) -> Option<f64> {
        let cost = self.cost.filter(|v| *v >= 0.0)?;
        if !self.is_byok? {
            return Some(cost);
        }
        let d = self.cost_details.as_ref()?;
        let upstream = match d.upstream_inference_cost {
            Some(v) if v >= 0.0 => v,
            None => {
                d.upstream_inference_prompt_cost.filter(|v| *v >= 0.0)?
                    + d.upstream_inference_completions_cost
                        .filter(|v| *v >= 0.0)?
            }
            _ => return None,
        };
        let total = cost + upstream;
        total.is_finite().then_some(total)
    }
}

pub(crate) struct Decoder {
    started: bool,
    blocks: Blocks,
    ignored: std::collections::BTreeSet<u32>,
    stop: Option<Stop>,
    totals: [u64; 4],
    id: String,
    openrouter: bool,
    fallbacks: BTreeMap<String, Value>,
    effort: Option<String>,
    transformations: Vec<Transformation>,
}

impl Decoder {
    pub(crate) fn new(req: &Request) -> Self {
        let compat = &req.model["compat"];
        let fallbacks = compat["allowedFallbackModels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| m["provider"] == req.model["provider"] && m["cost"].is_object())
            .filter_map(|m| Some((m["model"].as_str()?.to_owned(), m["cost"].clone())))
            .collect();
        let managed = compat["supportsMidConvoEffort"] == true
            && (reasoning(req).is_some()
                || req.model["thinkingLevelMap"].get("off") == Some(&Value::Null));
        Self {
            started: false,
            blocks: Blocks::default(),
            ignored: Default::default(),
            stop: None,
            totals: [0; 4],
            id: req.model["id"].as_str().unwrap_or_default().to_owned(),
            openrouter: req.model["provider"] == "openrouter"
                || req.model["baseUrl"]
                    .as_str()
                    .is_some_and(|s| s.contains("openrouter.ai")),
            fallbacks,
            effort: managed.then(|| effort(req, reasoning(req).unwrap_or("high")).to_owned()),
            transformations: Vec::new(),
        }
    }

    fn usage(&mut self, u: Usage, out: &mut Output) {
        let fields = [
            u.input_tokens,
            u.output_tokens,
            u.cache_read_input_tokens,
            u.cache_creation_input_tokens,
        ];
        for (dst, field) in self.totals.iter_mut().zip(fields) {
            if let Some(v) = field {
                *dst = v;
            }
        }
        let [input, output, read, write] = self.totals;
        out.usage(input, output, read, write);
        if let Some(n) = u
            .cache_creation
            .as_ref()
            .and_then(|d| d.ephemeral_1h_input_tokens)
        {
            out.cache_write_1h(n);
        }
        if let Some(n) = u
            .output_tokens_details
            .as_ref()
            .and_then(|d| d.thinking_tokens)
        {
            out.reasoning(n);
        }
        if self.openrouter
            && let Some(cost) = u.billed()
        {
            out.reported_cost(cost);
        }
    }

    fn begin(&mut self, index: u32, block: Block, out: &mut Output) -> Result<(), String> {
        if self.ignored.contains(&index) || self.blocks.contains(index) {
            return Err("Repeated Anthropic block index".into());
        }
        match block {
            Block::Text { text } => {
                self.blocks.text(index, out)?;
                if !text.is_empty() {
                    self.blocks.delta(index, Delta::Text { text }, out)?;
                }
            }
            Block::Thinking {
                thinking,
                signature,
            } => {
                self.blocks.thinking(index, signature, out)?;
                if !thinking.is_empty() {
                    self.blocks
                        .delta(index, Delta::Thinking { thinking }, out)?;
                }
            }
            Block::RedactedThinking { data } => {
                self.blocks.thinking(index, data, out)?;
                self.blocks.redact(index, None, out)?;
            }
            Block::ToolUse { id, name, input } => self.blocks.tool(index, id, name, input, out)?,
            Block::Fallback if self.blocks.next != 0 => {
                return Err("Anthropic performed an unsupported mid-output model fallback".into());
            }
            Block::Fallback | Block::Other => {
                if self.ignored.len() >= 65_536 {
                    return Err("Too many ignored blocks".into());
                }
                self.ignored.insert(index);
            }
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Output) -> Result<(), String> {
        let Stop {
            stop_reason,
            stop_details,
        } = self
            .stop
            .take()
            .ok_or("Anthropic stream ended without a stop reason")?;
        let raw = stop_reason.ok_or("Anthropic stream ended without a stop reason")?;
        let reason = match raw.as_str() {
            "end_turn" | "pause_turn" | "stop_sequence" => StopReason::Stop,
            "max_tokens" => StopReason::Length,
            "tool_use" => StopReason::ToolUse,
            "refusal" => {
                return Err(stop_details
                    .and_then(|d| d.explanation)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "The model refused to complete the request".into()));
            }
            "sensitive" => return Err("Provider stopped with: sensitive".into()),
            _ => return Err(format!("Unhandled stop reason: {raw}")),
        };
        self.blocks.check_end(reason, out)?;
        if !self.transformations.is_empty() {
            let changes: Vec<_> = self
                .transformations
                .drain(..)
                .map(|t| {
                    let mut change = json!({});
                    if let Some(s) = t.kind {
                        change["type"] = s.into();
                    }
                    if let Some(path) = t.path {
                        change["path"] = path;
                    }
                    if let Some(s) = t.reason {
                        change["reason"] = s.into();
                    }
                    change
                })
                .collect();
            out.meta(
                "diagnostics",
                json!([{
                    "type": "anthropic_input_transformations",
                    "timestamp": lexora_agent_core::now_ms(),
                    "details": { "transformations": changes }
                }]),
            );
        }
        out.finish(reason);
        Ok(())
    }

    pub(crate) fn push(&mut self, data: &str, out: &mut Output) -> Result<(), String> {
        let frame = serde_json::from_str::<Frame>(data)
            .map_err(|e| format!("Invalid Anthropic event: {e}"))?;
        match frame {
            Frame::Error { error } => return Err(error.message),
            Frame::Other => {}
            Frame::MessageStart { message } => {
                if self.started {
                    return Err("Duplicate message_start".into());
                }
                self.started = true;
                // Pi materializes zero here even if the provider omits a
                // breakdown. Later message_delta frames may add one.
                out.cache_write_1h(0);
                if let Some(id) = message.id {
                    out.meta("responseId", id);
                }
                if let Some(level) = self.effort.take() {
                    out.meta("providerThinkingLevel", level);
                }
                if let Some(name) = message.model.filter(|v| v != &self.id) {
                    if let Some(cost) = self.fallbacks.get(&name) {
                        out.pricing(cost);
                    }
                    out.meta("responseModel", name);
                }
                if let Some(t) = message.input_transformations {
                    self.transformations = t;
                }
                if let Some(u) = message.usage {
                    self.usage(u, out);
                }
            }
            _ if !self.started => return Err("Anthropic event before message_start".into()),
            Frame::ContentBlockStart { .. }
            | Frame::ContentBlockDelta { .. }
            | Frame::ContentBlockStop { .. }
                if self.stop.is_some() =>
            {
                return Err("Content after Anthropic stop reason".into());
            }
            Frame::ContentBlockStart {
                index,
                content_block,
            } => self.begin(index, content_block, out)?,
            Frame::ContentBlockDelta { index, delta } => {
                if !self.ignored.contains(&index) {
                    self.blocks.delta(index, delta, out)?;
                }
            }
            Frame::ContentBlockStop { index } => {
                if !self.ignored.remove(&index) {
                    self.blocks.close(index, out)?;
                }
            }
            Frame::MessageDelta {
                delta,
                usage,
                input_transformations,
            } => {
                if let Some(t) = input_transformations {
                    self.transformations = t;
                }
                if let Some(u) = usage {
                    self.usage(u, out);
                }
                if let Some(s) = &delta.stop_reason {
                    if self.stop.is_some() {
                        return Err("Duplicate Anthropic stop reason".into());
                    }
                    out.meta("rawStopReason", s.as_str());
                    self.stop = Some(delta);
                }
            }
            Frame::MessageStop => self.finish(out)?,
        }
        Ok(())
    }

    pub(crate) fn eof(&mut self, _: &mut Output) -> Result<(), String> {
        Err("Anthropic stream ended before message_stop".into())
    }
}
