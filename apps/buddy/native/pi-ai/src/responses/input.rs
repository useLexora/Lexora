//! Request fields and headers vary across OpenAI, Codex SSE and Azure.
use super::{Api, history};
use crate::{Context, HttpRequest, api_key, reasoning};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use lexora_agent_core::Request;
use serde_json::{Value, json};
use url::Url;

fn is_subscription(req: &Request) -> bool {
    req.model["provider"] == "openai"
        && req.model["baseUrl"] == "https://api.openai.com/v1"
        && api_key(req).is_some_and(|key| !key.starts_with("sk-"))
}

fn effort(req: &Request) -> Option<&str> {
    let map = &req.model["thinkingLevelMap"];
    match req.options["reasoningEffort"]
        .as_str()
        .or_else(|| reasoning(req))
    {
        Some("off" | "none") | None
            if Api::of(req) == Api::Codex && req.model["reasoning"] == true =>
        {
            if map.get("off") == Some(&Value::Null) {
                None
            } else {
                Some(map["off"].as_str().unwrap_or("none"))
            }
        }
        Some("off" | "none") | None => None,
        Some(level) => Some(map[level].as_str().unwrap_or(level)),
    }
}

pub(super) fn update_effort(req: &Request) -> Option<&str> {
    if req.model["compat"]["supportsMidConvoEffort"] == true
        && Api::of(req) != Api::Azure
        && !is_subscription(req)
    {
        effort(req)
    } else {
        None
    }
}

pub(super) fn custom_keys(req: &Request) -> std::collections::HashMap<String, String> {
    let mut keys = std::collections::HashMap::new();
    if req.model["compat"]["supportsOpenAIGrammarTools"] == true {
        for msg in req.messages.iter().filter(|m| m["role"] == "system") {
            for tool in msg["toolsAdded"].as_array().into_iter().flatten() {
                if let Some(name) = tool["name"].as_str() {
                    if let Some(key) = grammar_key(tool) {
                        keys.insert(name.to_owned(), key.to_owned());
                    } else {
                        keys.remove(name);
                    }
                }
            }
        }
    }
    keys
}

fn grammar_key(tool: &Value) -> Option<&str> {
    if tool["constrainedSampling"]["type"] != "grammar" {
        return None;
    }
    let parameters = &tool["parameters"];
    let [key] = parameters["required"].as_array()?.as_slice() else {
        return None;
    };
    let key = key.as_str()?;
    (parameters["type"] == "object" && parameters["properties"][key]["type"] == "string")
        .then_some(key)
}

pub(super) fn tool_definition(tool: &Value, compat: &Value, api: Api) -> Result<Value, String> {
    let name = &tool["name"];
    let description = tool["description"].as_str().unwrap_or_default();
    if compat["supportsOpenAIGrammarTools"] == true
        && tool["constrainedSampling"]["type"] == "grammar"
    {
        grammar_key(tool).ok_or("Grammar tools need one required string parameter")?;
        let variants = &tool["constrainedSampling"]["variants"];
        let (syntax, definition) = [("lark", "openai_lark"), ("regex", "openai_regex")]
            .into_iter()
            .find_map(|(syntax, k)| {
                variants[k]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(|d| (syntax, d))
            })
            .ok_or("Missing OpenAI grammar variant")?;
        return Ok(json!({
            "type": "custom",
            "name": name,
            "description": description,
            "format": { "type": "grammar", "syntax": syntax, "definition": definition }
        }));
    }
    let supported = compat["supportsStrictMode"]
        .as_bool()
        .unwrap_or(api != Api::Public);
    let (params, strict) = crate::schema::tool_parameters(tool, supported)?;
    let mut def = json!({ "type": "function", "name": name, "description": description });
    def["parameters"] = params;
    if supported {
        def["strict"] = if api == Api::Codex && !strict {
            Value::Null
        } else {
            strict.into()
        };
    }
    Ok(def)
}

fn azure_option<'a>(req: &'a Request, name: &str, env: &str) -> Option<&'a str> {
    let opts = &req.options;
    opts[name]
        .as_str()
        .or_else(|| opts["env"][env].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn azure_deployment(req: &Request) -> &str {
    let model = req.model["id"].as_str().unwrap_or_default();
    let mappings = req.options["env"]["AZURE_OPENAI_DEPLOYMENT_NAME_MAP"]
        .as_str()
        .unwrap_or_default();
    req.options["azureDeploymentName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            mappings
                .split(',')
                .filter_map(|s| s.split_once('='))
                .find_map(|(k, v)| (k.trim() == model && !v.trim().is_empty()).then_some(v.trim()))
        })
        .unwrap_or(model)
}

fn endpoint(req: &Request, api: Api) -> Result<String, String> {
    let base = req.model["baseUrl"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let base = match api {
        Api::Public => base.unwrap_or("https://api.openai.com/v1").to_owned(),
        Api::Codex => base.unwrap_or("https://chatgpt.com/backend-api").to_owned(),
        Api::Azure => {
            if let Some(url) = azure_option(req, "azureBaseUrl", "AZURE_OPENAI_BASE_URL") {
                url.to_owned()
            } else if let Some(resource) =
                azure_option(req, "azureResourceName", "AZURE_OPENAI_RESOURCE_NAME")
            {
                if !resource
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return Err("Invalid Azure resource name".into());
                }
                format!("https://{resource}.openai.azure.com/openai/v1")
            } else {
                base.ok_or("Azure OpenAI base URL is required")?.to_owned()
            }
        }
    };
    let mut url = Url::parse(&base).map_err(|_| "Invalid Responses base URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid Responses base URL".into());
    }
    let path = url.path().trim_end_matches('/').to_owned();
    let path = match api {
        Api::Codex if path.ends_with("/codex/responses") => path,
        Api::Codex if path.ends_with("/codex") => format!("{path}/responses"),
        Api::Codex => format!("{path}/codex/responses"),
        Api::Azure
            if matches!(path.as_str(), "" | "/openai" | "/openai/v1/responses")
                && [
                    ".openai.azure.com",
                    ".cognitiveservices.azure.com",
                    ".ai.azure.com",
                ]
                .iter()
                .any(|suffix| url.host_str().is_some_and(|h| h.ends_with(suffix))) =>
        {
            url.set_query(None);
            "/openai/v1/responses".into()
        }
        _ if path.ends_with("/responses") => path,
        _ => format!("{path}/responses"),
    };
    url.set_path(&path);
    if api == Api::Azure && !url.query_pairs().any(|(key, _)| key == "api-version") {
        url.query_pairs_mut().append_pair(
            "api-version",
            azure_option(req, "azureApiVersion", "AZURE_OPENAI_API_VERSION").unwrap_or("v1"),
        );
    }
    Ok(url.into())
}

// The account claim is a routing hint, never an authorization decision.
// Authentication and token refresh remain the host's responsibility.
fn account_hint(key: &str) -> Option<String> {
    let mut parts = key.split('.');
    let payload = parts.nth(1)?;
    parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .or_else(|_| STANDARD.decode(payload))
        .ok()?;
    let claims: Value = serde_json::from_slice(&decoded).ok()?;
    claims["https://api.openai.com/auth"]["chatgpt_account_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn headers(
    req: &Request,
    api: Api,
    session: Option<&str>,
    http: &mut HttpRequest,
) -> Result<(), String> {
    if api == Api::Codex {
        // Codex accepts originator overrides but binds auth and SSE headers
        // to this request after applying user defaults.
        http.headers.insert("originator".into(), "pi".into());
        http.merge_headers(&req.model["headers"])?;
        http.merge_headers(&req.options["headers"])?;
    }
    let h = &mut http.headers;
    let key = api_key(req);
    match api {
        Api::Azure => {
            h.insert(
                "api-key".into(),
                key.ok_or("Missing Azure API key")?.to_owned(),
            );
        }
        Api::Codex => {
            let key = key.ok_or("Missing Codex access token")?;
            let account = req.options["accountId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| account_hint(key))
                .ok_or("Failed to extract accountId from token")?;
            h.insert("authorization".into(), format!("Bearer {key}"));
            h.insert("chatgpt-account-id".into(), account);
            h.insert("accept".into(), "text/event-stream".into());
            h.insert("content-type".into(), "application/json".into());
            h.insert("openai-beta".into(), "responses=experimental".into());
            if let Some(id) = session {
                h.insert("session-id".into(), id.into());
                h.insert("x-client-request-id".into(), id.into());
            }
        }
        Api::Public => {
            if let Some(key) = key {
                h.insert("authorization".into(), format!("Bearer {key}"));
            }
            if let Some(id) = session {
                let format = req.model["compat"]["sessionAffinityFormat"]
                    .as_str()
                    .unwrap_or_else(|| {
                        if req.model["provider"] == "openrouter"
                            || http.url.contains("openrouter.ai")
                        {
                            "openrouter"
                        } else {
                            "openai"
                        }
                    });
                if format == "openrouter" {
                    h.insert("x-session-id".into(), id.into());
                } else {
                    if format == "openai" {
                        h.insert("session-id".into(), id.into());
                    }
                    h.insert("x-client-request-id".into(), id.into());
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn request(req: &Request, ctx: &Context) -> Result<HttpRequest, String> {
    let api = Api::of(req);
    let opts = &req.options;
    let model = &req.model;
    let compat = &model["compat"];
    let subscription = is_subscription(req);
    let session = opts["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty() && opts["cacheRetention"] != "none");
    let cache_id = session.map(|id| id.chars().take(64).collect::<String>());
    let mut body = json!({ "model": model["id"], "store": false, "stream": true });
    if api == Api::Azure {
        body["model"] = azure_deployment(req).into();
    }
    let baseline = history::render(req, ctx, &mut body)?;
    if let Some(id) = cache_id.as_deref()
        && (api == Api::Codex || compat["promptCacheKeyMode"] != "disabled")
    {
        body["prompt_cache_key"] = id.into();
    }
    if api == Api::Public && !subscription {
        let long =
            opts["cacheRetention"] == "long" && compat["supportsLongCacheRetention"] != false;
        if compat["supportsExplicitPromptCacheMode"] == true {
            if opts["cacheRetention"] == "none" {
                body["prompt_cache_options"] = json!({ "mode": "explicit" });
            } else if long {
                body["prompt_cache_options"] = json!({ "ttl": "30m" });
            }
        } else if long {
            body["prompt_cache_retention"] = "24h".into();
        }
    }
    if api == Api::Codex {
        body["text"] = json!({ "verbosity": opts["textVerbosity"].as_str().unwrap_or("low") });
        body["include"] = json!(["reasoning.encrypted_content"]);
        body["tool_choice"] = "auto".into();
        body["parallel_tool_calls"] = true.into();
    }
    if !subscription {
        if let Some(n) = opts["maxTokens"]
            .as_u64()
            .or_else(|| model["maxTokens"].as_u64())
            .filter(|n| *n > 0)
            && compat["supportsMaxOutputTokens"] != false
        {
            body["max_output_tokens"] = n.max(16).into();
        }
        if let Some(t) = opts.get("temperature") {
            body["temperature"] = t.clone();
        }
    }
    if api != Api::Azure
        && let Some(t) = opts.get("serviceTier")
    {
        body["service_tier"] = t.clone();
    }
    if let Some(choice) = opts.get("toolChoice") {
        body["tool_choice"] = choice.clone();
    }
    if model["reasoning"] == true {
        let requested = effort(req).or_else(|| opts["reasoningSummary"].as_str().map(|_| "medium"));
        if let Some(requested) = requested {
            let level = match (api, update_effort(req)) {
                (Api::Public, Some(_)) => "medium",
                (Api::Codex, Some(_)) => baseline.as_deref().unwrap_or(requested),
                _ => requested,
            };
            body["reasoning"] = json!({
                "effort": level,
                "summary": opts["reasoningSummary"].as_str().unwrap_or("auto")
            });
            body["include"] = json!(["reasoning.encrypted_content"]);
        } else if model["provider"] != "github-copilot"
            && model["thinkingLevelMap"].get("off") != Some(&Value::Null)
        {
            body["reasoning"] =
                json!({ "effort": model["thinkingLevelMap"]["off"].as_str().unwrap_or("none") });
        }
        if model["provider"] == "xai" {
            body["include"] = json!(["reasoning.encrypted_content"]);
        }
    }
    if api != Api::Codex {
        let level = reasoning(req).unwrap_or("off");
        for params in [
            &model["samplingParams"],
            &model["samplingParamsByThinkingLevel"][level],
            &opts["samplingParams"],
        ] {
            if let Some(params) = params.as_object() {
                body.as_object_mut()
                    .expect("request object")
                    .extend(params.clone());
            }
        }
    }
    let mut http = HttpRequest::new(endpoint(req, api)?, body);
    headers(
        req,
        api,
        if api == Api::Codex {
            cache_id.as_deref()
        } else {
            session
        },
        &mut http,
    )?;
    Ok(http)
}
