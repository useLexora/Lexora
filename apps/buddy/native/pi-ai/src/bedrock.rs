//! Bedrock ConverseStream uses the binary Amazon EventStream protocol.
//! See <https://smithy.io/2.0/aws/amazon-eventstream.html> for the wire format.
use crate::anthropic::{ATTACHED, Blocks, Delta, budget, call_id, effort, error_caption};
use crate::{Context, HttpRequest, Output, api_key, reasoning, schema::tool_parameters};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::BytesMut;
use lexora_agent_core::{Request, StopReason};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

struct ModelFeatures {
    claude: bool,
    cache: bool,
    adaptive: bool,
    binding: bool,
    gov: bool,
    gpt: bool,
    oss: bool,
}

impl ModelFeatures {
    fn new(req: &Request, region: &str) -> Self {
        // Application inference profile ARNs often lack the underlying model ID.
        let id = req.model["id"].as_str().unwrap_or_default();
        let name = req.model["name"].as_str().unwrap_or_default();
        let key = format!("{id} {name}")
            .to_ascii_lowercase()
            .replace([' ', '.', '_', ':'], "-");
        let has = |tags: &[&str]| tags.iter().any(|tag| key.contains(tag));
        let claude = key.contains("claude");
        let modern = has(&["fable-5", "opus-5", "haiku-5", "sonnet-5"]);
        let binding = modern || has(&["opus-4-7", "opus-4-8"]);
        Self {
            claude,
            binding,
            adaptive: binding || has(&["opus-4-6", "sonnet-4-6"]),
            cache: req.options["env"]["AWS_BEDROCK_FORCE_CACHE"] == "1"
                || (claude && (modern || has(&["-4-", "claude-3-7-sonnet", "claude-3-5-haiku"]))),
            gov: id.contains("us-gov-")
                || region.starts_with("us-gov-")
                || req.model["baseUrl"]
                    .as_str()
                    .is_some_and(|s| s.contains("us-gov-")),
            gpt: key.contains("gpt-"),
            oss: key.contains("gpt-oss"),
        }
    }

    fn reasoning_fields(&self, req: &Request, body: &mut Value) {
        if req.model["reasoning"] != true {
            return;
        }
        let level = reasoning(req);
        let mapped = req.model["thinkingLevelMap"][level.unwrap_or("off")].as_str();
        if !self.claude && !self.gpt {
            if let Some(effort) = mapped {
                body["additionalModelRequestFields"] = json!({ "reasoning_effort": effort });
            }
            return;
        }
        let Some(level) = level else {
            return;
        };
        let fields = if self.claude {
            let mut fields = if self.adaptive {
                let effort = if self.binding && level == "xhigh" {
                    "xhigh"
                } else {
                    effort(req, level)
                };
                let mut adaptive = json!({
                    "thinking": { "type": "adaptive" },
                    "output_config": { "effort": effort }
                });
                if self.binding && !self.gov {
                    adaptive["thinking"]["block_binding"] =
                        json!({ "prefix_mismatch_behavior": "drop_block" });
                    adaptive["anthropic_beta"] = json!(["thinking-binding-controls-2026-08-01"]);
                }
                adaptive
            } else {
                let (max, tokens) = budget(req, level);
                body["inferenceConfig"]["maxTokens"] = max.into();
                let mut fixed = json!({
                    "thinking": { "type": "enabled", "budget_tokens": tokens }
                });
                if req.options["interleavedThinking"] != false {
                    fixed["anthropic_beta"] = json!(["interleaved-thinking-2025-05-14"]);
                }
                fixed
            };
            if !self.gov {
                fields["thinking"]["display"] = req.options["thinkingDisplay"]
                    .as_str()
                    .unwrap_or("summarized")
                    .into();
            }
            fields
        } else if self.oss {
            let effort = match level {
                "low" | "minimal" => "low",
                "medium" => "medium",
                _ => "high",
            };
            json!({ "reasoning_effort": effort })
        } else {
            let effort = mapped.unwrap_or(if level == "minimal" { "low" } else { level });
            json!({ "reasoning": { "effort": effort } })
        };
        body["additionalModelRequestFields"] = fields;
    }
}

fn image(v: &Value) -> Result<Value, String> {
    let format = match v["mimeType"].as_str() {
        Some("image/jpeg" | "image/jpg") => "jpeg",
        Some("image/png") => "png",
        Some("image/gif") => "gif",
        Some("image/webp") => "webp",
        _ => return Err("Unsupported Bedrock image format".into()),
    };
    Ok(json!({ "image": { "format": format, "source": { "bytes": v["data"] } } }))
}

fn content(m: &Value, mut after: Option<&mut Vec<Value>>) -> Result<Vec<Value>, String> {
    let mut blocks = Vec::new();
    let mut caption = false;
    if let Some(text) = m["content"].as_str().filter(|s| !s.trim().is_empty()) {
        blocks.push(json!({ "text": text }));
    }
    for b in m["content"].as_array().into_iter().flatten() {
        match b["type"].as_str() {
            Some("text") if b["text"].as_str().is_some_and(|s| !s.trim().is_empty()) => {
                blocks.push(json!({ "text": b["text"] }))
            }
            Some("image") => {
                if let Some(tail) = after.as_deref_mut() {
                    if !caption {
                        tail.push(json!({ "text": error_caption(m) }));
                        caption = true;
                    }
                    tail.push(image(b)?);
                    if blocks.last().is_none_or(|v| v["text"] != ATTACHED) {
                        blocks.push(json!({ "text": ATTACHED }));
                    }
                } else {
                    blocks.push(image(b)?);
                }
            }
            _ => {}
        }
    }
    if blocks.is_empty() {
        blocks.push(json!({ "text": "<empty>" }));
    }
    Ok(blocks)
}

// Bedrock rejects empty property names even in nested tool input. Only
// sanitize the outgoing copy, preserving the actual call for tool execution.
fn sanitize(v: &mut Value) {
    match v {
        Value::Object(obj) => {
            obj.shift_remove("");
            obj.values_mut().for_each(sanitize);
        }
        Value::Array(list) => list.iter_mut().for_each(sanitize),
        _ => {}
    }
}

fn assistant(m: &Value, features: &ModelFeatures, replay: bool) -> Vec<Value> {
    let mut blocks = Vec::new();
    for b in m["content"].as_array().into_iter().flatten() {
        match b["type"].as_str() {
            Some("text") if b["text"].as_str().is_some_and(|s| !s.trim().is_empty()) => {
                blocks.push(json!({ "text": b["text"] }))
            }
            Some("toolCall") => {
                let mut input = b["arguments"].clone();
                sanitize(&mut input);
                let mut block = json!({
                    "toolUse": { "toolUseId": call_id(&b["id"]), "name": b["name"] }
                });
                block["toolUse"]["input"] = input;
                blocks.push(block);
            }
            Some("thinking") if replay => {
                let sig = b["thinkingSignature"].as_str().unwrap_or_default();
                let text = b["thinking"].as_str().unwrap_or_default();
                if b["redacted"] == true {
                    if !sig.is_empty() && STANDARD.decode(sig).is_ok() {
                        blocks.push(json!({ "reasoningContent": { "redactedContent": sig } }));
                    }
                } else if !text.trim().is_empty() {
                    if features.claude && sig.trim().is_empty() {
                        blocks.push(json!({ "text": text }));
                    } else {
                        let mut r = json!({
                            "reasoningContent": { "reasoningText": { "text": text } }
                        });
                        if features.claude {
                            r["reasoningContent"]["reasoningText"]["signature"] = sig.into();
                        }
                        blocks.push(r);
                    }
                }
            }
            _ => {}
        }
    }
    blocks
}

fn messages(ctx: &Context, features: &ModelFeatures, replay: bool) -> Result<Vec<Value>, String> {
    let mut messages = Vec::with_capacity(ctx.messages.len());
    let mut iter = ctx.messages.iter().peekable();
    while let Some(m) = iter.next() {
        let (role, blocks) = match m["role"].as_str() {
            Some("user") => ("user", content(m, None)?),
            Some("assistant") => ("assistant", assistant(m, features, replay)),
            Some("toolResult") => {
                let mut results = Vec::new();
                let mut tail = Vec::new();
                let mut msg = m;
                loop {
                    let error = msg["isError"] == true;
                    let parts = content(msg, (features.claude && error).then_some(&mut tail))?;
                    let mut r = json!({
                        "toolResult": {
                            "toolUseId": call_id(&msg["toolCallId"]),
                            "status": if error { "error" } else { "success" }
                        }
                    });
                    r["toolResult"]["content"] = parts.into();
                    results.push(r);
                    let Some(next) = iter.next_if(|v| v["role"] == "toolResult") else {
                        break;
                    };
                    msg = next;
                }
                results.append(&mut tail);
                ("user", results)
            }
            _ => continue,
        };
        if !blocks.is_empty() {
            let mut message = json!({ "role": role });
            message["content"] = blocks.into();
            messages.push(message);
        }
    }
    Ok(messages)
}

pub(crate) fn request(req: &Request, ctx: &Context) -> Result<HttpRequest, String> {
    let opt = &req.options;
    let id = req.model["id"].as_str().ok_or("Missing Bedrock model ID")?;
    let region = id
        .strip_prefix("arn:")
        .and_then(|arn| arn.split(':').nth(2))
        .filter(|s| !s.is_empty())
        .or_else(|| opt["region"].as_str())
        .or_else(|| opt["env"]["AWS_REGION"].as_str())
        .or_else(|| opt["env"]["AWS_DEFAULT_REGION"].as_str())
        .unwrap_or("us-east-1");
    if !region
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("Invalid Bedrock region".into());
    }
    let features = ModelFeatures::new(req, region);
    let mut messages = messages(
        ctx,
        &features,
        req.model["compat"]["supportsReasoningReplay"] != false,
    )?;
    let mut body = json!({ "inferenceConfig": {} });
    let cache = (features.cache && opt["cacheRetention"] != "none").then(|| {
        let mut point = json!({ "cachePoint": { "type": "default" } });
        if opt["cacheRetention"] == "long" {
            point["cachePoint"]["ttl"] = "1h".into();
        }
        point
    });
    if !ctx.system.is_empty() {
        let mut system = vec![json!({ "text": ctx.system })];
        system.extend(cache.clone());
        body["system"] = system.into();
    }
    if let Some(last) = messages.last_mut().filter(|m| m["role"] == "user")
        && let Some(blocks) = last["content"].as_array_mut()
    {
        blocks.extend(cache);
    }
    body["messages"] = messages.into();
    if let Some(max) = opt.get("maxTokens").or_else(|| req.model.get("maxTokens")) {
        body["inferenceConfig"]["maxTokens"] = max.clone();
    }
    if let Some(temp) = opt.get("temperature") {
        body["inferenceConfig"]["temperature"] = temp.clone();
    }
    if let Some(metadata) = opt.get("requestMetadata") {
        body["requestMetadata"] = metadata.clone();
    }
    if !ctx.tools.is_empty() && opt["toolChoice"] != "none" {
        let mut tools = Vec::with_capacity(ctx.tools.len());
        for t in &ctx.tools {
            let (schema, strict) =
                tool_parameters(t, req.model["compat"]["supportsStrictMode"] == true)?;
            let mut tool = json!({
                "toolSpec": {
                    "name": t["name"],
                    "description": t["description"],
                    "inputSchema": {}
                }
            });
            tool["toolSpec"]["inputSchema"]["json"] = schema;
            if strict {
                tool["toolSpec"]["strict"] = true.into();
            }
            tools.push(tool);
        }
        body["toolConfig"] = json!({});
        body["toolConfig"]["tools"] = tools.into();
        let choice = &opt["toolChoice"];
        if let Some(s @ ("auto" | "any")) = choice.as_str() {
            body["toolConfig"]["toolChoice"] = json!({ (s): {} });
        } else if choice["type"] == "tool" {
            body["toolConfig"]["toolChoice"] = json!({ "tool": { "name": choice["name"] } });
        }
    }
    features.reasoning_fields(req, &mut body);
    let endpoint = format!("https://bedrock-runtime.{region}.amazonaws.com");
    let base = req.model["baseUrl"]
        .as_str()
        .unwrap_or(&endpoint)
        .trim_end_matches('/');
    let model = utf8_percent_encode(id, SEGMENT);
    let mut http = HttpRequest::new(format!("{base}/model/{model}/converse-stream"), body);
    http.headers
        .insert("accept".into(), "application/vnd.amazon.eventstream".into());
    // SigV4 signing uses the host's AWS credential provider when no bearer is present.
    if let Some(token) = opt["bearerToken"].as_str().or_else(|| api_key(req)) {
        http.headers
            .insert("authorization".into(), format!("Bearer {token}"));
    }
    Ok(http)
}

// A transport chunk can end in the prelude, headers, payload, or trailing CRC.
// Slice each CRC-checked frame off the buffer without moving its tail.
const MAX_FRAME: usize = 32 * 1024 * 1024;

fn uint(bytes: &[u8]) -> u32 {
    u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn take<'a>(cursor: &mut &'a [u8], n: usize) -> Result<&'a [u8], String> {
    let (slice, rest) = cursor
        .split_at_checked(n)
        .ok_or("Truncated EventStream header")?;
    *cursor = rest;
    Ok(slice)
}

fn headers(mut cursor: &[u8]) -> Result<&str, String> {
    let mut event = None;
    let mut kind = None;
    let mut exception = None;
    let mut error = None;
    while !cursor.is_empty() {
        let name_len = take(&mut cursor, 1)?[0] as usize;
        if name_len == 0 {
            return Err("Missing EventStream header name".into());
        }
        let key = take(&mut cursor, name_len)?;
        let ty = take(&mut cursor, 1)?[0];
        let size = match ty {
            0 | 1 => 0,
            2 => 1,
            3 => 2,
            4 => 4,
            5 | 8 => 8,
            9 => 16,
            6 | 7 => {
                let len = take(&mut cursor, 2)?;
                u16::from_be_bytes([len[0], len[1]]) as usize
            }
            _ => return Err("Invalid EventStream header type".into()),
        };
        let value = take(&mut cursor, size)?;
        let slot = match key {
            b":event-type" => &mut event,
            b":message-type" => &mut kind,
            b":exception-type" => &mut exception,
            b":error-message" => &mut error,
            _ => continue,
        };
        if ty != 7 || slot.is_some() {
            return Err("Invalid EventStream routing header".into());
        }
        *slot =
            Some(std::str::from_utf8(value).map_err(|_| "Invalid EventStream header encoding")?);
    }
    match kind {
        Some("event") => event.ok_or_else(|| "Missing EventStream event type".into()),
        Some("exception") => exception
            .filter(|name| name.ends_with("Exception"))
            .ok_or_else(|| "Invalid EventStream exception type".into()),
        Some("error") => Err(error.unwrap_or("Bedrock EventStream error").into()),
        _ => Err("Invalid EventStream message type".into()),
    }
}

#[derive(Deserialize)]
struct Start {
    role: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartPayload {
    content_block_index: u32,
    start: StartData,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartData {
    tool_use: Option<ToolUse>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolUse {
    tool_use_id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Changes {
    content_block_index: u32,
    delta: Change,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Change {
    Text(String),
    ToolUse {
        input: String,
    },
    #[serde(rename_all = "camelCase")]
    ReasoningContent {
        text: Option<String>,
        signature: Option<String>,
        redacted_content: Option<String>,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct End {
    content_block_index: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stop {
    stop_reason: String,
}

#[derive(Deserialize)]
struct Metadata {
    usage: Option<Usage>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Usage {
    input_tokens: u64,
    output_tokens: u64,
    cache_read_input_tokens: u64,
    cache_write_input_tokens: u64,
    total_tokens: Option<u64>,
    cache_details: Option<Vec<CacheDetail>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheDetail {
    ttl: String,
    input_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct Exception {
    message: Option<String>,
}

fn parse<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, String> {
    serde_json::from_slice(bytes).map_err(|e| format!("Invalid Bedrock payload: {e}"))
}

#[derive(Default)]
pub(crate) struct Decoder {
    buffer: BytesMut,
    blocks: Blocks,
    started: bool,
    stop: Option<String>,
}

impl Decoder {
    pub(crate) fn new(_req: &Request) -> Self {
        Self::default()
    }

    pub(crate) fn push(&mut self, data: &[u8], out: &mut Output) -> Result<(), String> {
        self.buffer.extend_from_slice(data);
        while self.buffer.len() >= 12 {
            let b = &self.buffer;
            if crc32fast::hash(&b[..8]) != uint(&b[8..]) {
                return Err("Invalid Bedrock prelude CRC32".into());
            }
            let len = uint(b) as usize;
            let header_len = uint(&b[4..]) as usize;
            if !(16..=MAX_FRAME).contains(&len) || header_len > len - 16 {
                return Err("Invalid Bedrock EventStream lengths".into());
            }
            if b.len() < len {
                break;
            }
            let frame = self.buffer.split_to(len);
            if crc32fast::hash(&frame[..len - 4]) != uint(&frame[len - 4..]) {
                return Err("Invalid Bedrock message CRC32".into());
            }
            let kind = headers(&frame[12..12 + header_len])?;
            let bytes = &frame[12 + header_len..len - 4];
            if out.wants_raw() {
                let mut item = json!({});
                item[kind] = parse(bytes)?;
                out.raw(item);
            }
            self.event(kind, bytes, out)?;
        }
        Ok(())
    }

    fn event(&mut self, kind: &str, bytes: &[u8], out: &mut Output) -> Result<(), String> {
        match kind {
            k if k.ends_with("Exception") => {
                let error = parse::<Exception>(bytes)?;
                let prefix = match kind {
                    "internalServerException" => "Internal server error",
                    "modelStreamErrorException" => "Model stream error",
                    "validationException" => "Validation error",
                    "throttlingException" => "Throttling error",
                    "serviceUnavailableException" => "Service unavailable",
                    _ => kind,
                };
                return Err(format!("{prefix}: {}", error.message.unwrap_or_default()));
            }
            "messageStart" => {
                if self.started || parse::<Start>(bytes)?.role != "assistant" {
                    return Err("Unexpected Bedrock messageStart".into());
                }
                self.started = true;
            }
            _ if !self.started => return Err("Bedrock event before messageStart".into()),
            "metadata" => {
                if let Some(u) = parse::<Metadata>(bytes)?.usage {
                    out.usage(
                        u.input_tokens,
                        u.output_tokens,
                        u.cache_read_input_tokens,
                        u.cache_write_input_tokens,
                    );
                    out.total(
                        u.total_tokens
                            .filter(|n| *n > 0)
                            .unwrap_or_else(|| u.input_tokens.saturating_add(u.output_tokens)),
                    );
                    if let Some(details) = u.cache_details {
                        let long = details
                            .iter()
                            .filter(|d| matches!(d.ttl.as_str(), "1h" | "ONE_HOUR"))
                            .filter_map(|d| d.input_tokens)
                            .fold(0_u64, u64::saturating_add);
                        out.cache_write_1h(long);
                    }
                }
            }
            _ if self.stop.is_some() => return Err("Bedrock event after messageStop".into()),
            "contentBlockStart" => {
                let event = parse::<StartPayload>(bytes)?;
                if let Some(tool) = event.start.tool_use {
                    self.blocks.tool(
                        event.content_block_index,
                        tool.tool_use_id,
                        tool.name,
                        json!({}),
                        out,
                    )?;
                }
            }
            "contentBlockDelta" => {
                let event = parse::<Changes>(bytes)?;
                let index = event.content_block_index;
                match event.delta {
                    Change::Text(text) => {
                        if !self.blocks.contains(index) {
                            self.blocks.text(index, out)?;
                        }
                        self.blocks.delta(index, Delta::Text { text }, out)?;
                    }
                    Change::ToolUse { input } => self.blocks.delta(
                        index,
                        Delta::InputJson {
                            partial_json: input,
                        },
                        out,
                    )?,
                    Change::ReasoningContent {
                        text,
                        signature,
                        redacted_content,
                    } => {
                        if !self.blocks.contains(index) {
                            self.blocks.thinking(index, String::new(), out)?;
                        }
                        if let Some(thinking) = text.filter(|s| !s.is_empty()) {
                            self.blocks
                                .delta(index, Delta::Thinking { thinking }, out)?;
                        }
                        if let Some(signature) = signature {
                            self.blocks
                                .delta(index, Delta::Signature { signature }, out)?;
                        }
                        if let Some(encoded) = redacted_content.filter(|s| !s.is_empty()) {
                            let bytes = STANDARD
                                .decode(encoded)
                                .map_err(|_| "Invalid encrypted reasoning payload")?;
                            self.blocks.redact(index, Some(bytes), out)?;
                        }
                    }
                    Change::Other => {}
                }
            }
            "contentBlockStop" => {
                let index = parse::<End>(bytes)?.content_block_index;
                if self.blocks.contains(index) {
                    self.blocks.close(index, out)?;
                }
            }
            "messageStop" => {
                let reason = parse::<Stop>(bytes)?.stop_reason;
                out.meta("rawStopReason", reason.as_str());
                self.stop = Some(reason);
            }
            _ => {}
        }
        Ok(())
    }

    // messageStop precedes metadata. Wait for clean EOF to include final usage
    // and to reject a trailing exception or damaged frame before running tools.
    pub(crate) fn eof(&mut self, out: &mut Output) -> Result<(), String> {
        if !self.buffer.is_empty() {
            return Err("Truncated Bedrock EventStream frame".into());
        }
        let raw = self
            .stop
            .as_deref()
            .ok_or("Bedrock stream ended without a stop reason")?;
        let reason = match raw {
            "end_turn" | "stop_sequence" => StopReason::Stop,
            "max_tokens" | "model_context_window_exceeded" => StopReason::Length,
            "tool_use" => StopReason::ToolUse,
            _ => return Err(format!("Provider stopped with: {raw}")),
        };
        self.blocks.check_end(reason, out)?;
        out.finish(reason);
        Ok(())
    }
}
