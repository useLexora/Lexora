use crate::{Context, HttpRequest, Request, api_key, reasoning, schema::tool_parameters};
use serde_json::{Value, json};
use std::collections::HashMap;

struct Compat<'a> {
    config: &'a Value,
    provider: &'a str,
    openai: bool,
    router: bool,
    deepseek: bool,
    legacy_tokens: bool,
    standard: bool,
}

impl<'a> Compat<'a> {
    fn new(model: &'a Value, base: &str) -> Self {
        let provider = model["provider"].as_str().unwrap_or_default();
        let router = provider == "openrouter" || base.contains("openrouter.ai");
        let deepseek = provider == "deepseek" || base.contains("deepseek.com");
        let openai = provider == "openai" || base.contains("api.openai.com");
        let legacy_tokens = deepseek
            || matches!(
                provider,
                "zai"
                    | "zai-coding-cn"
                    | "moonshotai"
                    | "moonshotai-cn"
                    | "cloudflare-ai-gateway"
                    | "together"
                    | "nvidia"
                    | "ant-ling"
            )
            || [
                "chutes.ai",
                "api.moonshot.",
                "api.z.ai",
                "gateway.ai.cloudflare.com",
                "api.together.",
                "open.bigmodel.cn",
                "integrate.api.nvidia.com",
            ]
            .iter()
            .any(|s| base.contains(s));
        let standard = !legacy_tokens
            && !matches!(
                provider,
                "cerebras" | "xai" | "opencode" | "cloudflare-workers-ai"
            )
            && !base.contains("api.x.ai");
        Self {
            config: &model["compat"],
            provider,
            openai,
            router,
            deepseek,
            legacy_tokens,
            standard,
        }
    }

    fn enabled(&self, key: &str, default: bool) -> bool {
        self.config[key].as_bool().unwrap_or(default)
    }

    fn non_null(&self) -> bool {
        self.enabled("requiresNonNullAssistantContent", false)
            || self.enabled("requiresAssistantAfterToolResult", false)
    }
}

fn image(block: &Value) -> Value {
    let url = format!(
        "data:{};base64,{}",
        block["mimeType"].as_str().unwrap_or_default(),
        block["data"].as_str().unwrap_or_default()
    );
    let mut part = json!({ "type": "image_url", "image_url": {} });
    part["image_url"]["url"] = Value::String(url);
    part
}

fn assistant(
    m: &Value,
    req: &Request,
    compat: &Compat,
    ids: &mut HashMap<String, String>,
) -> Option<Value> {
    let mut text = String::new();
    let mut thinking = Vec::new();
    let mut calls = vec![];
    let mut field = None;
    let mut details = vec![];
    let mut opaque = None;
    for block in m["content"].as_array().into_iter().flatten() {
        match block["type"].as_str() {
            Some("text") => {
                if let Some(t) = block["text"].as_str().filter(|s| !s.trim().is_empty()) {
                    text.push_str(t);
                }
            }
            Some("thinking") => {
                if let Some(s) = block["thinking"].as_str().filter(|s| !s.trim().is_empty()) {
                    thinking.push(s);
                }
                match block["thinkingSignature"].as_str().unwrap_or_default() {
                    k @ ("reasoning_content" | "reasoning" | "reasoning_text") => {
                        field = Some(k.to_owned())
                    }
                    s if s.starts_with('[') || s.starts_with('{') => {
                        if let Ok(v) = serde_json::from_str::<Value>(s) {
                            if let Value::Array(parts) = v {
                                details.extend(parts);
                            } else if v["reasoning_opaque"].is_string() {
                                opaque = Some(v["reasoning_opaque"].clone());
                                field = v["field"]
                                    .as_str()
                                    .filter(|k| {
                                        matches!(
                                            *k,
                                            "reasoning_content" | "reasoning" | "reasoning_text"
                                        )
                                    })
                                    .map(String::from);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Some("toolCall") => {
                let raw = block["id"].as_str().unwrap_or_default();
                let id = if raw.contains('|') {
                    let filtered = raw
                        .chars()
                        .map(|c| {
                            if c.is_ascii_alphanumeric() || c == '-' {
                                c
                            } else {
                                '_'
                            }
                        })
                        .collect::<String>();
                    if filtered.len() > 40 {
                        let prefix = &filtered[..31];
                        let mut index = ids.len();
                        loop {
                            let id = format!("{prefix}_{index:08x}");
                            if !ids.values().any(|v| *v == id) {
                                break id;
                            }
                            index += 1;
                        }
                    } else {
                        filtered
                    }
                } else if compat.openai {
                    raw.chars().take(40).collect()
                } else {
                    raw.to_string()
                };
                ids.insert(raw.into(), id.clone());
                calls.push(json!({
                    "type": "function",
                    "id": id,
                    "function": {
                        "name": block["name"],
                        "arguments": block["arguments"].to_string()
                    }
                }));
                if let Some(sig) = block["thoughtSignature"].as_str()
                    && let Ok(d) = serde_json::from_str::<Value>(sig)
                    && d["type"] == "reasoning.encrypted"
                    && d["data"].is_string()
                {
                    details.push(d);
                }
            }
            _ => {}
        }
    }
    if text.is_empty()
        && calls.is_empty()
        && thinking.is_empty()
        && details.is_empty()
        && opaque.is_none()
    {
        return None;
    }
    let mut result = json!({ "role": "assistant" });
    result["content"] = if text.is_empty() && !compat.non_null() {
        Value::Null
    } else {
        Value::String(text)
    };
    if !details.is_empty() {
        result["reasoning_details"] = Value::Array(details);
    } else {
        if let Some(v) = opaque {
            result["reasoning_opaque"] = v;
        }
        if !thinking.is_empty() {
            if compat.enabled("requiresThinkingAsText", false) {
                let mut parts = vec![json!({ "type": "text", "text": thinking.join("\n\n") })];
                if let Some(text) = result["content"].as_str().filter(|s| !s.is_empty()) {
                    parts.push(json!({ "type": "text", "text": text }));
                }
                result["content"] = Value::Array(parts);
            } else if let Some(k) = field {
                let key = if compat.provider == "opencode-go" && k == "reasoning" {
                    "reasoning_content"
                } else {
                    &k
                };
                result[key] = thinking.join("\n").into();
            }
        }
    }
    if compat.enabled(
        "requiresReasoningContentOnAssistantMessages",
        compat.deepseek,
    ) && req.model["reasoning"] == true
        && result["reasoning_content"].is_null()
    {
        result["reasoning_content"] = "".into();
    }
    if !calls.is_empty() {
        result["tool_calls"] = Value::Array(calls);
    }
    Some(result)
}

// Move the assembled content into the request. Passing a completed Value
// through json! would recursively copy every text block and base64 image.
fn user_message(content: Value) -> Value {
    let mut message = json!({ "role": "user" });
    message["content"] = content;
    message
}

fn messages(req: &Request, ctx: &Context, compat: &Compat) -> Vec<Value> {
    let mut result = Vec::with_capacity(ctx.messages.len() + 1);
    let mut ids = HashMap::new();
    if !ctx.system.is_empty() {
        let role = if req.model["reasoning"] == true
            && compat.enabled("supportsDeveloperRole", compat.openai)
        {
            "developer"
        } else {
            "system"
        };
        result.push(json!({ "role": role, "content": ctx.system }));
    }
    let mut iter = ctx.messages.iter().peekable();
    while let Some(m) = iter.next() {
        match m["role"].as_str() {
            Some("user") => {
                let content = if let Some(blocks) = m["content"].as_array() {
                    let parts = blocks
                        .iter()
                        .filter_map(|b| match b["type"].as_str() {
                            Some("text") if b["text"].as_str().is_some_and(|s| !s.is_empty()) => {
                                Some(json!({ "type": "text", "text": b["text"] }))
                            }
                            Some("image") => Some(image(b)),
                            _ => None,
                        })
                        .collect::<Vec<_>>();
                    if parts.is_empty() {
                        continue;
                    }
                    Value::Array(parts)
                } else {
                    m["content"].clone()
                };
                result.push(user_message(content));
            }
            Some("assistant") => result.extend(assistant(m, req, compat, &mut ids)),
            Some("toolResult") => {
                let mut images = Vec::new();
                let mut item = m;
                loop {
                    let before = images.len();
                    let mut texts = Vec::new();
                    for b in item["content"].as_array().into_iter().flatten() {
                        match b["type"].as_str() {
                            Some("text") => texts.extend(b["text"].as_str()),
                            Some("image") => images.push(image(b)),
                            _ => {}
                        }
                    }
                    let mut content = texts.join("\n");
                    if content.trim().is_empty() {
                        content = if images.len() > before {
                            "(see attached image)"
                        } else {
                            "(no tool output)"
                        }
                        .to_owned();
                    }
                    let id = item["toolCallId"].as_str().unwrap_or_default();
                    let mut wire = json!({
                        "role": "tool",
                        "content": null,
                        "tool_call_id": ids.get(id).map_or(id, String::as_str)
                    });
                    wire["content"] = Value::String(content);
                    if compat.enabled("requiresToolResultName", false) {
                        wire["name"] = item["toolName"].clone();
                    }
                    result.push(wire);
                    if let Some(next) = iter.next_if(|n| n["role"] == "toolResult") {
                        item = next;
                    } else {
                        break;
                    }
                }
                if compat.enabled("requiresAssistantAfterToolResult", false)
                    && (!images.is_empty() || iter.peek().is_some_and(|m| m["role"] == "user"))
                {
                    result.push(json!({
                        "role": "assistant",
                        "content": "I have processed the tool results."
                    }));
                }
                if !images.is_empty() {
                    images.insert(
                        0,
                        json!({ "type": "text", "text": "Attached image(s) from tool result:" }),
                    );
                    result.push(user_message(Value::Array(images)));
                }
            }
            _ => {}
        }
    }
    result
}

fn mark_text(content: &mut Value, marker: &Value) -> bool {
    match content {
        Value::String(s) if !s.is_empty() => {
            *content = json!([
                { "type": "text", "text": std::mem::take(s), "cache_control": marker }
            ]);
            true
        }
        Value::Array(parts) => {
            if let Some(last) = parts.iter_mut().rev().find(|p| p["type"] == "text") {
                last["cache_control"] = marker.clone();
                true
            } else {
                false
            }
        }
        _ => false,
    }
}

// Pi marks three breakpoints for Anthropic-compatible gateways, skipping
// image-only messages and null assistant content when looking for the last text.
fn mark_cache(body: &mut Value, long: bool) {
    let mut marker = json!({ "type": "ephemeral" });
    if long {
        marker["ttl"] = "1h".into();
    }
    if let Some(t) = body
        .get_mut("tools")
        .and_then(Value::as_array_mut)
        .and_then(|a| a.last_mut())
    {
        t["cache_control"] = marker.clone();
    }
    if let Some(messages) = body["messages"].as_array_mut() {
        if let Some(first) = messages
            .iter_mut()
            .find(|m| matches!(m["role"].as_str(), Some("system" | "developer")))
        {
            mark_text(&mut first["content"], &marker);
        }
        for m in messages.iter_mut().rev() {
            if matches!(m["role"].as_str(), Some("user" | "assistant" | "tool"))
                && mark_text(&mut m["content"], &marker)
            {
                break;
            }
        }
    }
}

fn thinking_budget(req: &Request, level: &str) -> Option<u64> {
    let level = match level {
        "xhigh" | "max" => "high",
        l => l,
    };
    let value = req.options["thinkingBudgets"][level]
        .as_u64()
        .unwrap_or(match level {
            "minimal" => 1024,
            "low" => 2048,
            "medium" => 8192,
            _ => 16384,
        });
    let ceiling = req.options["maxTokens"]
        .as_u64()
        .or(req.model["maxTokens"].as_u64())
        .unwrap_or(u64::MAX);
    let budget = value.min(ceiling.saturating_sub(1024));
    (budget > 0).then_some(budget)
}

fn apply_reasoning(req: &Request, c: &Compat, body: &mut Value) {
    if req.model["reasoning"] != true {
        return;
    }
    let level = reasoning(req);
    let enabled = level.is_some();
    let mapped = req.model["thinkingLevelMap"][level.unwrap_or("off")]
        .as_str()
        .or(level);
    let budget = level.and_then(|l| thinking_budget(req, l));
    let fmt = c.config["thinkingFormat"].as_str().unwrap_or_else(|| {
        if c.router {
            "openrouter"
        } else if c.deepseek || c.provider == "ant-ling" {
            "deepseek"
        } else if c.provider.starts_with("zai") {
            "zai"
        } else if c.provider == "together" {
            "together"
        } else {
            "openai"
        }
    });
    match fmt {
        "openrouter" => body["reasoning"] = json!({ "effort": mapped.unwrap_or("none") }),
        "qwen" => body["enable_thinking"] = enabled.into(),
        "qwen-chat-template" => {
            body["chat_template_kwargs"] =
                json!({ "enable_thinking": enabled, "preserve_thinking": true })
        }
        "chat-template" | "baseten" => {
            let (src, dst) = if fmt == "baseten" {
                ("chatTemplateArgs", "chat_template_args")
            } else {
                ("chatTemplateKwargs", "chat_template_kwargs")
            };
            let mut params = serde_json::Map::new();
            for (k, v) in c.config[src].as_object().into_iter().flatten() {
                if !enabled && v["omitWhenOff"] == true {
                    continue;
                }
                let resolved = match v["$var"].as_str() {
                    Some("thinking.enabled") => Some(enabled.into()),
                    Some("thinking.budget") => budget.map(Value::from),
                    Some("thinking.effort") => mapped.map(Value::from),
                    _ => Some(v.clone()),
                };
                if let Some(value) = resolved {
                    params.insert(k.clone(), value);
                }
            }
            if !params.is_empty() {
                body[dst] = Value::Object(params);
            }
        }
        "zai" => {
            body["thinking"] = if enabled {
                json!({ "type": "enabled", "clear_thinking": false })
            } else {
                json!({ "type": "disabled" })
            }
        }
        "deepseek" | "ant-ling" => {
            body["thinking"] = json!({ "type": if enabled { "enabled" } else { "disabled" } })
        }
        "together" => body["reasoning"] = json!({ "enabled": enabled }),
        "string-thinking" => body["thinking"] = mapped.unwrap_or("none").into(),
        _ => {}
    }
    if c.enabled(
        "supportsReasoningEffort",
        !matches!(
            c.provider,
            "xai"
                | "zai"
                | "zai-coding-cn"
                | "moonshotai"
                | "moonshotai-cn"
                | "together"
                | "nvidia"
                | "cloudflare-ai-gateway"
                | "ant-ling"
        ),
    ) && !matches!(
        fmt,
        "openrouter" | "qwen-chat-template" | "string-thinking" | "chat-template"
    ) && (enabled || matches!(fmt, "openai" | "baseten"))
        && let Some(effort) = mapped
    {
        body["reasoning_effort"] = effort.into();
    }
    let key = c.config["thinkingTokenBudgetField"]
        .as_str()
        .filter(|s| {
            matches!(
                *s,
                "thinking_budget"
                    | "thinking_budget_tokens"
                    | "thinking_token_budget"
                    | "max_thinking_tokens"
            )
        })
        .or_else(|| {
            c.enabled("supportsThinkingTokenBudget", false)
                .then_some("thinking_token_budget")
        });
    if let (Some(key), Some(value)) = (key, budget) {
        body[key] = value.into();
    }
}

pub(crate) fn request(req: &Request, ctx: &Context) -> Result<HttpRequest, String> {
    let base = req.model["baseUrl"]
        .as_str()
        .unwrap_or("https://api.openai.com/v1")
        .trim_end_matches('/');
    let c = Compat::new(&req.model, base);
    let mut http = HttpRequest::new(
        format!("{base}/chat/completions"),
        json!({ "model": req.model["id"], "stream": true }),
    );
    if let Some(key) = api_key(req) {
        http.headers
            .insert("authorization".into(), format!("Bearer {key}"));
    }
    let opts = &req.options;
    let body = &mut http.body;
    body["messages"] = Value::Array(messages(req, ctx, &c));
    if c.enabled("supportsUsageInStreaming", true) {
        body["stream_options"] = json!({ "include_usage": true });
    }
    if c.enabled("supportsStore", c.standard) {
        body["store"] = false.into();
    }
    if let Some(n) = opts["maxTokens"]
        .as_u64()
        .or(req.model["maxTokens"].as_u64())
    {
        let legacy = c.config["maxTokensField"]
            .as_str()
            .map_or(c.legacy_tokens, |v| v == "max_tokens");
        body[if legacy {
            "max_tokens"
        } else {
            "max_completion_tokens"
        }] = n.into();
    }
    for (src, dst) in [
        ("temperature", "temperature"),
        ("toolChoice", "tool_choice"),
        ("serviceTier", "service_tier"),
    ] {
        if let Some(v) = opts.get(src) {
            body[dst] = v.clone();
        }
    }
    if let Some(v) = c.config.get("vllmPriority") {
        body["priority"] = v.clone();
    }
    let retention = opts["cacheRetention"]
        .as_str()
        .or_else(|| opts["env"]["PI_CACHE_RETENTION"].as_str())
        .unwrap_or("short");
    let cache = retention != "none";
    let long = retention == "long"
        && c.enabled(
            "supportsLongCacheRetention",
            !matches!(
                c.provider,
                "together"
                    | "nvidia"
                    | "ant-ling"
                    | "cloudflare-workers-ai"
                    | "cloudflare-ai-gateway"
            ),
        );
    if cache && let Some(s) = opts["sessionId"].as_str().filter(|s| !s.is_empty()) {
        if c.enabled("sendSessionAffinityHeaders", c.router) {
            let fmt = c.config["sessionAffinityFormat"]
                .as_str()
                .unwrap_or(if c.router { "openrouter" } else { "openai" });
            if fmt == "openrouter" {
                http.headers.insert("x-session-id".into(), s.into());
            } else {
                if fmt == "openai" {
                    http.headers.insert("session_id".into(), s.into());
                }
                http.headers.insert("x-client-request-id".into(), s.into());
                http.headers.insert("x-session-affinity".into(), s.into());
            }
        }
        let mode = &c.config["promptCacheKeyMode"];
        if mode != "disabled"
            && (mode == "enabled"
                || c.enabled(
                    "supportsPromptCacheKey",
                    base.contains("api.openai.com") || long,
                ))
        {
            body["prompt_cache_key"] = s.chars().take(64).collect::<String>().into();
        }
    }
    if long {
        body["prompt_cache_retention"] = "24h".into();
    }
    if !ctx.tools.is_empty() {
        let supports = c.enabled("supportsStrictMode", false);
        let mut tools = Vec::with_capacity(ctx.tools.len());
        for t in &ctx.tools {
            let (params, strict) = tool_parameters(t, supports)?;
            let mut tool = json!({
                "type": "function",
                "function": {
                    "name": t["name"],
                    "description": t["description"],
                    "parameters": params
                }
            });
            if supports {
                tool["function"]["strict"] = strict.into();
            }
            tools.push(tool);
        }
        body["tools"] = Value::Array(tools);
        if c.enabled("zaiToolStream", false) {
            body["tool_stream"] = true.into();
        }
    } else if c.enabled("requiresToolsWithToolHistory", false)
        && ctx.messages.iter().any(|m| m["role"] == "toolResult")
    {
        body["tools"] = json!([]);
    }
    let anthropic = c.config["cacheControlFormat"].as_str().map_or_else(
        || {
            c.provider == "openrouter"
                && req.model["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("anthropic/"))
        },
        |format| format == "anthropic",
    );
    if cache && anthropic {
        mark_cache(body, long);
    }
    apply_reasoning(req, &c, body);
    if let Some(v) = c.config.get("openRouterRouting") {
        body["provider"] = v.clone();
    }
    for source in [
        &req.model["samplingParams"],
        &req.model["thinkingLevelSamplingParams"][reasoning(req).unwrap_or("off")],
        &opts["samplingParams"],
    ] {
        if let Some(params) = source.as_object() {
            for (key, value) in params {
                if !matches!(key.as_str(), "messages" | "stream" | "model" | "tools") {
                    body[key] = value.clone();
                }
            }
        }
    }
    Ok(http)
}
