//! Gemini Developer API and Vertex AI share the generateContent wire format.
//! Authentication and resource URLs differ. Credentials are supplied by the host.
use crate::{
    Context, HttpRequest, Output, api_key,
    parts::{Kind, Parts},
    reasoning,
    schema::tool_parameters,
};
use lexora_agent_core::{ProviderEvent as Event, Request, StopReason, now_ms};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::atomic::{AtomicU64, Ordering},
};

fn google_version(id: &str) -> Option<u32> {
    let (_, suffix) = id.split_once("gemini-")?;
    let version = suffix.strip_prefix("live-").unwrap_or(suffix);
    version
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()
}

fn wants_levels(id: &str) -> bool {
    let third = id.split_once("gemini-3").is_some_and(|(_, tail)| {
        let family = tail
            .strip_prefix('.')
            .map(|s| s.trim_start_matches(|c: char| c.is_ascii_digit()))
            .unwrap_or(tail);
        family.starts_with("-pro") || family.starts_with("-flash")
    });
    third
        || google_version(id).is_some_and(|v| v >= 4)
        || matches!(id, "gemini-flash-latest" | "gemini-flash-lite-latest")
        || id.contains("gemma-4")
        || id.contains("gemma4")
}

fn thinking(req: &Request, id: &str) -> Result<Value, String> {
    let preferred = &req.options["thinking"];
    let map = &req.model["thinkingLevelMap"];
    let discrete = wants_levels(id);
    if preferred["enabled"] == true {
        let mut config = json!({ "includeThoughts": true });
        if let Some(level) = preferred["level"].as_str() {
            config["thinkingLevel"] = level.to_ascii_uppercase().into();
        } else if let Some(tokens) = preferred.get("budgetTokens") {
            config["thinkingBudget"] = tokens.clone();
        }
        return Ok(config);
    }
    let level = reasoning(req).filter(|_| preferred["enabled"] != false);
    let disabled = level.is_none() || req.options["reasoning"].as_str().is_none_or(|r| r == "off");
    let level = if disabled {
        // Some Gemini 3+ models cannot disable reasoning; use the lowest valid
        // level, without asking for visible summaries.
        if !discrete || !map.get("off").is_some_and(Value::is_null) {
            return Ok(json!({ "thinkingBudget": 0 }));
        }
        ["minimal", "low", "medium", "high", "xhigh", "max"]
            .into_iter()
            .find(|key| {
                map.get(*key)
                    .map_or(!matches!(*key, "xhigh" | "max"), |v| !v.is_null())
            })
            .ok_or("No supported Gemini thinking level")?
    } else {
        level.unwrap_or("off")
    };
    let mapped = map[level].as_str().unwrap_or(level).to_ascii_lowercase();
    if !matches!(
        mapped.as_str(),
        "minimal" | "low" | "medium" | "high" | "xhigh"
    ) {
        return Err(format!(
            "Unsupported Google thinking level mapping for {}/{}: {level} -> {}",
            req.model["provider"].as_str().unwrap_or_default(),
            id,
            map[level].as_str().unwrap_or("undefined")
        ));
    }
    let mut config = json!({});
    if !disabled {
        config["includeThoughts"] = true.into();
    }
    if discrete {
        config["thinkingLevel"] = mapped.to_ascii_uppercase().into();
    } else {
        let tier = if mapped == "xhigh" {
            "high"
        } else {
            mapped.as_str()
        };
        let budget = req.options["thinkingBudgets"][tier]
            .as_i64()
            .unwrap_or_else(|| {
                if !id.contains("2.5-pro") && !id.contains("2.5-flash") {
                    return -1;
                }
                match tier {
                    "minimal" if id.contains("2.5-flash-lite") => 512,
                    "minimal" => 128,
                    "low" => 2048,
                    "medium" => 8192,
                    _ if id.contains("2.5-pro") => 32768,
                    _ => 24576,
                }
            });
        config["thinkingBudget"] = budget.into();
    }
    Ok(config)
}

// Only visit schema positions. In particular, a key named "const" in an
// example, a default value, or the properties map is user data.
fn rewrite_constants(schema: &mut Value) {
    if let Some(items) = schema.as_array_mut() {
        for item in items {
            rewrite_constants(item);
        }
        return;
    }
    let Some(fields) = schema.as_object_mut() else {
        return;
    };
    for (key, value) in fields.iter_mut() {
        match key.as_str() {
            "properties" | "patternProperties" | "$defs" | "definitions" | "dependentSchemas"
            | "dependencies" => {
                if let Some(map) = value.as_object_mut() {
                    for sub in map.values_mut() {
                        rewrite_constants(sub);
                    }
                }
            }
            "additionalProperties"
            | "unevaluatedProperties"
            | "propertyNames"
            | "items"
            | "prefixItems"
            | "additionalItems"
            | "unevaluatedItems"
            | "contains"
            | "allOf"
            | "anyOf"
            | "oneOf"
            | "not"
            | "if"
            | "then"
            | "else"
            | "contentSchema" => rewrite_constants(value),
            _ => {}
        }
    }
    if !fields.contains_key("enum")
        && fields
            .get("const")
            .is_some_and(|c| c.is_string() || c.is_number())
        && let Some(value) = fields.shift_remove("const")
    {
        fields.insert("enum".into(), Value::Array(vec![value]));
    }
}

fn attach_tools(req: &Request, ctx: &Context, id: &str, body: &mut Value) -> Result<(), String> {
    if ctx.tools.is_empty() {
        return Ok(());
    }
    let supports = req.model["compat"]["supportsStrictMode"]
        .as_bool()
        .unwrap_or_else(|| google_version(id).is_some_and(|v| v >= 3));
    let mut declarations = Vec::with_capacity(ctx.tools.len());
    let mut validated = false;
    for tool in &ctx.tools {
        let (mut params, strict) = tool_parameters(tool, supports)?;
        validated |= strict;
        rewrite_constants(&mut params);
        let mut decl = json!({ "name": tool["name"], "description": tool["description"] });
        decl["parametersJsonSchema"] = params;
        declarations.push(decl);
    }
    let mut tools = json!({});
    tools["functionDeclarations"] = Value::Array(declarations);
    body["tools"] = Value::Array(vec![tools]);
    let mode = match req.options["toolChoice"].as_str() {
        Some("none") => "NONE",
        Some("any") => "ANY",
        _ if validated => "VALIDATED",
        Some(_) => "AUTO",
        None => return Ok(()),
    };
    body["toolConfig"] = json!({ "functionCallingConfig": { "mode": mode } });
    Ok(())
}

fn signature(s: &Value) -> Option<&str> {
    let s = s.as_str()?;
    let raw = s.trim_end_matches('=');
    (!raw.is_empty()
        && s.len().is_multiple_of(4)
        && s.len() - raw.len() <= 2
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/_-".contains(&b)))
    .then_some(s)
}

fn inline(block: &Value) -> Value {
    json!({ "inlineData": { "mimeType": block["mimeType"], "data": block["data"] } })
}

fn call_id(id: &Value) -> String {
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

fn model_part(block: &Value, same: bool, include_id: bool) -> Option<Value> {
    let (mut part, sig) = match block["type"].as_str()? {
        "text" | "thinking" => {
            let thought = block["type"] == "thinking";
            if thought && !same {
                return None;
            }
            let text = block[if thought { "thinking" } else { "text" }]
                .as_str()
                .unwrap_or_default();
            let sig = signature(
                &block[if thought {
                    "thinkingSignature"
                } else {
                    "textSignature"
                }],
            )
            .filter(|_| same);
            if text.trim().is_empty() && sig.is_none() {
                return None;
            }
            let mut part = json!({ "text": text });
            if thought {
                part["thought"] = true.into();
            }
            (part, sig)
        }
        "toolCall" => {
            let mut call = json!({
                "functionCall": { "name": block["name"], "args": block["arguments"] }
            });
            if call["functionCall"]["args"].is_null() {
                call["functionCall"]["args"] = json!({});
            }
            if include_id {
                call["functionCall"]["id"] = if same {
                    block["id"].clone()
                } else {
                    call_id(&block["id"]).into()
                };
            }
            (call, signature(&block["thoughtSignature"]).filter(|_| same))
        }
        _ => return None,
    };
    if let Some(sig) = sig {
        part["thoughtSignature"] = sig.into();
    }
    Some(part)
}

fn push_turn(contents: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    let mut turn = json!({ "role": role });
    turn["parts"] = Value::Array(parts);
    contents.push(turn);
}

fn contents(model: &Value, id: &str, ctx: &Context) -> Vec<Value> {
    let major = google_version(id);
    let include_id =
        major.is_some_and(|v| v >= 3) || id.starts_with("claude-") || id.starts_with("gpt-oss-");
    let nested_images = major.is_none_or(|v| v >= 3);
    let images = model["input"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == "image"));
    let mut contents = Vec::with_capacity(ctx.messages.len());
    let mut native_ids = HashSet::new();
    for msg in &ctx.messages {
        let blocks = msg["content"].as_array().into_iter().flatten();
        match msg["role"].as_str() {
            Some("user") => {
                let parts = if let Some(text) = msg["content"].as_str() {
                    vec![json!({ "text": text })]
                } else {
                    blocks
                        .filter_map(|b| match b["type"].as_str() {
                            Some("text") => Some(json!({ "text": b["text"] })),
                            Some("image" | "document" | "media") => Some(inline(b)),
                            _ => None,
                        })
                        .collect()
                };
                push_turn(&mut contents, "user", parts);
            }
            Some("assistant") => {
                let same = msg["provider"] == model["provider"]
                    && msg["model"] == model["id"]
                    && msg["api"] == model["api"];
                let parts = blocks
                    .filter_map(|b| {
                        if same
                            && include_id
                            && b["type"] == "toolCall"
                            && let Some(s) = b["id"].as_str()
                        {
                            native_ids.insert(s);
                        }
                        model_part(b, same, include_id)
                    })
                    .collect();
                push_turn(&mut contents, "model", parts);
            }
            Some("toolResult") => {
                let text = blocks
                    .clone()
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let mut photos: Vec<_> = blocks
                    .filter(|b| images && b["type"] == "image")
                    .map(inline)
                    .collect();
                let text = if !text.trim().is_empty() {
                    &text
                } else if !photos.is_empty() {
                    "(see attached image)"
                } else {
                    ""
                };
                let key = if msg["isError"] == true {
                    "error"
                } else {
                    "output"
                };
                let mut part = json!({
                    "functionResponse": {
                        "name": msg["toolName"],
                        "response": { (key): text }
                    }
                });
                if include_id {
                    let id = &msg["toolCallId"];
                    part["functionResponse"]["id"] =
                        if id.as_str().is_some_and(|s| native_ids.contains(s)) {
                            id.clone()
                        } else {
                            call_id(id).into()
                        };
                }
                if nested_images && !photos.is_empty() {
                    part["functionResponse"]["parts"] = Value::Array(std::mem::take(&mut photos));
                }
                if let Some(previous) = contents.last_mut().filter(|m| m["role"] == "user")
                    && let Some(parts) = previous["parts"].as_array_mut()
                    && parts
                        .first()
                        .is_some_and(|p| p.get("functionResponse").is_some())
                {
                    parts.push(part);
                } else {
                    push_turn(&mut contents, "user", vec![part]);
                }
                if !photos.is_empty() {
                    photos.insert(0, json!({ "text": "Tool result image:" }));
                    push_turn(&mut contents, "user", photos);
                }
            }
            _ => {}
        }
    }
    contents
}

fn is_api_version(segment: &str) -> bool {
    let Some(digits) = segment.strip_prefix('v') else {
        return false;
    };
    if !digits.starts_with(|c: char| c.is_ascii_digit()) {
        return false;
    }
    let suffix = digits.trim_start_matches(|c: char| c.is_ascii_digit());
    suffix.is_empty()
        || suffix
            .strip_prefix("beta")
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit()))
}

fn vertex_url(req: &Request, base: &str, id: &str, has_key: bool) -> Result<String, String> {
    let path = if ["projects/", "publishers/", "models/"]
        .iter()
        .any(|p| id.starts_with(p))
    {
        id.to_owned()
    } else if let Some((publisher, model)) = id.split_once('/') {
        format!("publishers/{publisher}/models/{model}")
    } else {
        format!("publishers/google/models/{id}")
    };
    if !base.is_empty() && !base.contains("{location}") {
        let version = if base.split('/').skip(3).any(is_api_version) {
            ""
        } else {
            "/v1"
        };
        return Ok(format!("{base}{version}/{path}"));
    }
    if has_key {
        return Ok(format!("https://aiplatform.googleapis.com/v1/{path}"));
    }
    let options = &req.options;
    let env = &options["env"];
    let location = options["location"]
        .as_str()
        .or_else(|| env["GOOGLE_CLOUD_LOCATION"].as_str())
        .ok_or("Vertex AI requires a location")?;
    let project = options["project"]
        .as_str()
        .or_else(|| env["GOOGLE_CLOUD_PROJECT"].as_str())
        .or_else(|| env["GCLOUD_PROJECT"].as_str())
        .ok_or("Vertex AI requires a project ID")?;
    if ![location, project].iter().all(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    }) {
        return Err("Invalid Vertex project ID or location".into());
    }
    let host = match location {
        "global" => "aiplatform.googleapis.com".to_owned(),
        "us" | "eu" => format!("aiplatform.{location}.rep.googleapis.com"),
        _ => format!("{location}-aiplatform.googleapis.com"),
    };
    let scope = if path.starts_with("projects/") {
        String::new()
    } else {
        format!("projects/{project}/locations/{location}/")
    };
    Ok(format!("https://{host}/v1/{scope}{path}"))
}

pub(crate) fn request(req: &Request, ctx: &Context) -> Result<HttpRequest, String> {
    let vertex = req.model["api"] == "google-vertex";
    let id = req.model["id"]
        .as_str()
        .filter(|s| !s.is_empty() && !s.contains("..") && !s.contains(['?', '&', '#']))
        .ok_or("Invalid Google model ID")?;
    let base = req.model["baseUrl"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/');
    let key = api_key(req).map(str::trim).filter(|s| {
        !s.is_empty()
            && (!vertex
                || (*s != "gcp-vertex-credentials" && !(s.starts_with('<') && s.ends_with('>'))))
    });
    let url = if vertex {
        vertex_url(req, base, id, key.is_some())?
    } else {
        let base = if base.is_empty() {
            "https://generativelanguage.googleapis.com/v1beta"
        } else {
            base
        };
        let prefix = if id.starts_with("models/") || id.starts_with("tunedModels/") {
            ""
        } else {
            "models/"
        };
        format!("{base}/{prefix}{id}")
    };
    let id_lower = id.to_ascii_lowercase();
    let mut body = json!({ "generationConfig": {} });
    body["contents"] = Value::Array(contents(&req.model, &id_lower, ctx));
    if !ctx.system.is_empty() {
        body["systemInstruction"] = json!({ "role": "user", "parts": [{ "text": ctx.system }] });
    }
    for (from, to) in [
        ("temperature", "temperature"),
        ("maxTokens", "maxOutputTokens"),
        ("topP", "topP"),
        ("topK", "topK"),
    ] {
        if let Some(v) = req.options.get(from).filter(|v| !v.is_null()) {
            body["generationConfig"][to] = v.clone();
        }
    }
    if req.model["reasoning"] == true {
        body["generationConfig"]["thinkingConfig"] = thinking(req, &id_lower)?;
    }
    attach_tools(req, ctx, &id_lower, &mut body)?;
    let mut http = HttpRequest::new(format!("{url}:streamGenerateContent?alt=sse"), body);
    if let Some(key) = key {
        http.headers.insert("x-goog-api-key".into(), key.into());
    } else if vertex && let Some(token) = req.options["accessToken"].as_str() {
        http.headers
            .insert("authorization".into(), format!("Bearer {token}"));
    }
    Ok(http)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Chunk {
    response_id: Option<String>,
    candidates: Option<Vec<Candidate>>,
    usage_metadata: Option<Usage>,
    prompt_feedback: Option<Feedback>,
    error: Option<GoogleError>,
}

#[derive(Deserialize)]
struct GoogleError {
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    content: Option<Content>,
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct Content {
    parts: Option<Vec<Part>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    text: Option<String>,
    thought: Option<bool>,
    thought_signature: Option<String>,
    function_call: Option<Call>,
}

#[derive(Deserialize)]
struct Call {
    id: Option<String>,
    name: String,
    args: Option<Value>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Usage {
    prompt_token_count: u64,
    candidates_token_count: u64,
    cached_content_token_count: u64,
    thoughts_token_count: u64,
    total_token_count: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Feedback {
    block_reason: Option<String>,
    block_reason_message: Option<String>,
    safety_ratings: Option<Vec<Rating>>,
}

#[derive(Deserialize)]
struct Rating {
    category: Option<String>,
    probability: Option<String>,
}

impl Feedback {
    fn message(self, provider: &str) -> Option<String> {
        let reason = self.block_reason.filter(|r| !r.is_empty())?;
        let mut detail = format!("{provider} prompt blocked: {reason}");
        if let Some(msg) = self.block_reason_message.filter(|m| !m.is_empty()) {
            detail.push_str(". ");
            detail.push_str(&msg);
        }
        let ratings = self
            .safety_ratings
            .into_iter()
            .flatten()
            .filter_map(|r| {
                let category = r.category.filter(|s| !s.is_empty())?;
                Some(if let Some(p) = r.probability.filter(|s| !s.is_empty()) {
                    format!("{category} ({p})")
                } else {
                    category
                })
            })
            .collect::<Vec<_>>();
        if !ratings.is_empty() {
            detail.push_str(if ratings.len() == 1 {
                ". Safety rating: "
            } else {
                ". Safety ratings: "
            });
            detail.push_str(&ratings.join(", "));
        }
        Some(detail)
    }
}

pub(crate) struct Decoder {
    provider: &'static str,
    blocks: Parts,
    response_id_seen: bool,
    calls: HashSet<String>,
    finish_reason: Option<String>,
    blocked: Option<String>,
    chunks: usize,
}

impl Decoder {
    pub(crate) fn new(req: &Request) -> Self {
        Self {
            provider: if req.model["api"] == "google-vertex" {
                "Google Vertex"
            } else {
                "Google"
            },
            blocks: Parts::default(),
            response_id_seen: false,
            calls: HashSet::new(),
            finish_reason: None,
            blocked: None,
            chunks: 0,
        }
    }

    fn call(
        &mut self,
        call: Call,
        signature: Option<String>,
        out: &mut Output,
    ) -> Result<(), String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let args = call.args.unwrap_or_else(|| json!({}));
        if !args.is_object() || call.name.is_empty() {
            return Err("Invalid Google function call".into());
        }
        let mut id = call.id.unwrap_or_default();
        while id.is_empty() || !self.calls.insert(id.clone()) {
            id = format!(
                "{}_{}_{}",
                call.name,
                now_ms(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
        }
        let content_index = self.blocks.tool(out);
        let mut tool_call = json!({ "type": "toolCall", "id": id, "name": call.name });
        out.emit(Event::ToolCallStart {
            content_index,
            id,
            tool_name: call.name,
        });
        out.emit(Event::ToolCallDelta {
            content_index,
            delta: args.to_string(),
        });
        tool_call["arguments"] = args;
        if let Some(sig) = signature.filter(|s| !s.is_empty()) {
            tool_call["thoughtSignature"] = sig.into();
        }
        out.emit(Event::ToolCallEnd {
            content_index,
            tool_call,
        });
        Ok(())
    }

    pub(crate) fn push(&mut self, data: &str, out: &mut Output) -> Result<(), String> {
        if data.trim() == "[DONE]" {
            return self.eof(out);
        }
        let chunk: Chunk =
            serde_json::from_str(data).map_err(|e| format!("Invalid Google response: {e}"))?;
        if let Some(err) = chunk.error {
            return Err(err.message);
        }
        self.chunks += 1;
        if !self.response_id_seen
            && let Some(id) = chunk.response_id.filter(|s| !s.is_empty())
        {
            out.meta("responseId", id);
            self.response_id_seen = true;
        }
        if self.blocked.is_none()
            && let Some(feedback) = chunk.prompt_feedback
        {
            self.blocked = feedback.message(self.provider);
        }
        if let Some(candidate) = chunk.candidates.and_then(|c| c.into_iter().next()) {
            for mut part in candidate
                .content
                .and_then(|c| c.parts)
                .into_iter()
                .flatten()
            {
                if let Some(text) = part.text {
                    // A signature alone is not evidence of a thought.
                    let kind = if part.thought == Some(true) {
                        Kind::Thinking
                    } else {
                        Kind::Text
                    };
                    // Some compatible endpoints add a call to the same part.
                    let signature = if part.function_call.is_some() {
                        part.thought_signature.clone()
                    } else {
                        part.thought_signature.take()
                    };
                    self.blocks.delta(out, kind, text, signature);
                }
                if let Some(call) = part.function_call {
                    self.call(call, part.thought_signature, out)?;
                }
            }
            if let Some(reason) = candidate.finish_reason.filter(|s| !s.is_empty()) {
                out.meta("rawStopReason", reason.as_str());
                self.finish_reason = Some(reason);
            }
        }
        if let Some(u) = chunk.usage_metadata {
            let cache = u.cached_content_token_count;
            out.usage(
                u.prompt_token_count.saturating_sub(cache),
                u.candidates_token_count
                    .saturating_add(u.thoughts_token_count),
                cache,
                0,
            );
            out.reasoning(u.thoughts_token_count);
            if u.total_token_count > 0 {
                out.total(u.total_token_count);
            }
        }
        Ok(())
    }

    pub(crate) fn eof(&mut self, out: &mut Output) -> Result<(), String> {
        self.blocks.close(out);
        let reason = match self.finish_reason.as_deref() {
            Some("STOP") if !self.calls.is_empty() => StopReason::ToolUse,
            Some("STOP") => StopReason::Stop,
            Some("MAX_TOKENS" | "CONTINUATION") => StopReason::Length,
            Some(reason) => return Err(format!("Provider stopped with: {reason}")),
            None => {
                return Err(self.blocked.take().unwrap_or_else(|| {
                    format!(
                        "{} stream ended without a finish reason after receiving {} {}",
                        self.provider,
                        self.chunks,
                        if self.chunks == 1 { "chunk" } else { "chunks" }
                    )
                }));
            }
        };
        out.finish(reason);
        Ok(())
    }
}
