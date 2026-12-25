//! Host-selected chat models and OpenAI-compatible model discovery.
//! [Catalog::from_json] selects models from a caller-provided snapshot without network access.

use crate::Api;
use serde::Serialize;
use serde::de::{self, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fmt;
use url::Url;

/// The original Pi model is directly usable as Request.model.
#[derive(Debug)]
pub struct CatalogModel {
    pub api: Api,
    pub model: Value,
}

#[derive(Default, Debug)]
pub struct Catalog {
    providers: BTreeMap<String, BTreeMap<String, CatalogModel>>,
}

impl Catalog {
    /// Read only selected providers. An empty selection loads nothing.
    /// Unselected entries are skipped by the JSON decoder, without allocating their models.
    pub fn from_json(snapshot: &[u8], selected: &[&str]) -> Result<Self, String> {
        let mut decoder = serde_json::Deserializer::from_slice(snapshot);
        let catalog = decoder
            .deserialize_map(Selection(selected))
            .map_err(|e| e.to_string())?;
        decoder.end().map_err(|e| e.to_string())?;
        Ok(catalog)
    }

    /// Replace the provider atomically. A valid snapshot containing only unsupported
    /// model types or APIs removes stale entries and never reroutes them to a different API.
    pub fn set_provider(
        &mut self,
        provider: &str,
        models: Map<String, Value>,
    ) -> Result<(), String> {
        if provider.trim().is_empty() {
            return Err("Missing catalog provider id".into());
        }
        let mut entries = BTreeMap::new();
        for (id, mut model) in models {
            if model.get("type").is_some_and(|t| t != "chat") {
                continue;
            }
            if id.trim().is_empty() || model["provider"] != provider || model["id"] != id {
                return Err("Catalog model identity does not match its key".into());
            }
            let name = model["api"].as_str().ok_or("Missing model API")?;
            let Ok(api) = name.parse::<Api>() else {
                continue;
            };
            if model["baseUrl"]
                .as_str()
                .is_some_and(|url| url.contains(['@', '?', '#']))
            {
                return Err(
                    "Catalog endpoints cannot contain credentials, queries or fragments".into(),
                );
            }
            public_fields(&mut model);
            entries.insert(id, CatalogModel { api, model });
        }
        if entries.is_empty() {
            self.remove_provider(provider);
        } else {
            self.providers.insert(provider.to_owned(), entries);
        }
        Ok(())
    }

    pub fn remove_provider(&mut self, provider: &str) {
        self.providers.remove(provider);
    }

    pub fn clear(&mut self) {
        self.providers.clear();
    }

    pub fn providers(&self) -> impl ExactSizeIterator<Item = &str> {
        self.providers.keys().map(String::as_str)
    }

    pub fn get(&self, provider: &str, id: &str) -> Option<&CatalogModel> {
        self.providers.get(provider)?.get(id)
    }

    pub fn models(&self, provider: &str) -> impl Iterator<Item = &CatalogModel> {
        self.providers
            .get(provider)
            .into_iter()
            .flat_map(BTreeMap::values)
    }

    pub fn all_models(&self) -> impl Iterator<Item = &CatalogModel> {
        self.providers.values().flat_map(BTreeMap::values)
    }
}

struct Selection<'a>(&'a [&'a str]);

impl<'de> Visitor<'de> for Selection<'_> {
    type Value = Catalog;

    fn expecting(&self, fmt: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt.write_str("a provider-to-models map")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Catalog, M::Error> {
        let mut catalog = Catalog::default();
        let mut selected: HashSet<&str> = self.0.iter().copied().collect();
        while let Some(provider) = map.next_key::<String>()? {
            if selected.remove(provider.as_str()) {
                catalog
                    .set_provider(&provider, map.next_value()?)
                    .map_err(de::Error::custom)?;
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        if !selected.is_empty() {
            return Err(de::Error::custom("Selected provider missing from snapshot"));
        }
        Ok(catalog)
    }
}

// Credentials belong to a single request. Only the public static headers used by
// the pinned Pi catalog are allowed, including in nested compatibility settings.
fn public_fields(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(public_fields),
        Value::Object(object) => object.retain(|name, item| {
            if name.eq_ignore_ascii_case("headers") {
                let Some(headers) = item.as_object_mut() else {
                    return false;
                };
                headers.retain(|k, v| {
                    v.is_string()
                        && matches!(
                            k.to_ascii_lowercase().as_str(),
                            "user-agent"
                                | "editor-version"
                                | "editor-plugin-version"
                                | "copilot-integration-id"
                                | "nvcf-poll-seconds"
                        )
                });
                return !headers.is_empty();
            }
            if [
                "apiKey",
                "api_key",
                "api-key",
                "authorization",
                "credential",
                "password",
                "secret",
                "token",
                "accessToken",
                "access_token",
                "refreshToken",
                "refresh_token",
            ]
            .iter()
            .any(|key| name.eq_ignore_ascii_case(key))
            {
                return false;
            }
            public_fields(item);
            true
        }),
        _ => {}
    }
}

/// Resolve the GET endpoint without performing I/O. Only the two protocols used by
/// Lexora's OpenAiCompatibleModelDiscovery use this endpoint.
pub fn models_url(api: Api, base_url: &str) -> Result<Url, String> {
    if !matches!(api, Api::OpenaiCompletions | Api::OpenaiResponses) {
        return Err("This API does not support OpenAI model discovery".into());
    }
    let mut url = Url::parse(base_url).map_err(|_| "Invalid model discovery URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Expected an HTTP(S) base URL without credentials, query or fragment".into());
    }
    let path = url.path().trim_end_matches('/');
    url.set_path(&format!("{path}/models"));
    Ok(url)
}

#[derive(Debug, Serialize)]
pub struct Discovery {
    pub models: Vec<DiscoveredModel>,
    /// False for paginated or partial responses. A host must retain unobserved models.
    pub complete: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModel {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog_alias: Option<String>,
    /// Lexora's optional discoveredModelMetadataSchema fields, with unknown fields removed.
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
}

/// Parse a host-supplied /models response, including CLIProxyAPI's alternate shape.
pub fn parse_models(
    status: u16,
    headers: &BTreeMap<String, String>,
    body: &[u8],
) -> Result<Discovery, String> {
    if !(200..300).contains(&status) {
        return Err(format!("Model discovery returned HTTP {status}"));
    }
    let body: Value = serde_json::from_slice(body).map_err(|_| "Invalid model discovery JSON")?;
    let proxy = body["models"].is_array();
    let items = body[if proxy { "models" } else { "data" }]
        .as_array()
        .ok_or("Missing models array")?;
    let mut models = Vec::with_capacity(items.len());
    for item in items {
        models.push(definition(item, proxy)?);
    }
    let mut ids = HashSet::with_capacity(models.len());
    if models.iter().any(|m| !ids.insert(m.id.as_str())) {
        return Err("Duplicate model id".into());
    }
    let complete = status == 200
        && !headers
            .keys()
            .any(|h| h.eq_ignore_ascii_case("link") || h.eq_ignore_ascii_case("content-range"))
        && complete_list(&body, models.len());
    Ok(Discovery { models, complete })
}

fn complete_list(body: &Value, count: usize) -> bool {
    body["pagination"].is_null()
        && ["has_more", "hasMore", "partial", "truncated"]
            .iter()
            .all(|key| body.get(key).is_none_or(|v| v == false))
        && [
            "next",
            "next_page",
            "next_cursor",
            "next_page_token",
            "nextPageToken",
        ]
        .iter()
        .all(|key| body[key].is_null() || body[key] == "")
        && (body["links"].is_null()
            || (body["links"].is_object()
                && body["links"]["next"].is_null()
                && body["links"]["prev"].is_null()))
        && ["total", "total_count"]
            .iter()
            .all(|key| body.get(key).is_none_or(|n| n == count))
        && (body["offset"].is_null() || body["offset"] == 0)
        && (body["page"].is_null() || body["page"] == 1)
}

fn definition(item: &Value, proxy: bool) -> Result<DiscoveredModel, String> {
    let (id_key, name_key) = if proxy {
        ("slug", "display_name")
    } else {
        ("id", "name")
    };
    let id = item[id_key]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or("Invalid model id")?;
    let name = item[name_key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut metadata = Map::new();
    if proxy {
        if id.encode_utf16().count() > 200
            || (item.get(name_key).is_some() && name.is_none_or(|s| s.encode_utf16().count() > 200))
        {
            return Err("Invalid CLIProxyAPI model slug or display name".into());
        }
        if let Some(name) = name {
            metadata.insert("name".into(), name.into());
        }
    } else if let Some(kind @ ("chat" | "transcription" | "speech" | "image-generation")) =
        item["type"].as_str()
    {
        metadata.insert("type".into(), kind.into());
    }
    for (wire, field) in [
        ("context_window", "contextWindow"),
        ("max_tokens", "maxTokens"),
    ] {
        if let Some(value) = item.get(wire) {
            let n = value
                .as_u64()
                .filter(|n| (1..=9_007_199_254_740_991).contains(n))
                .ok_or("Expected a positive safe integer token limit")?;
            metadata.insert(field.into(), n.into());
        }
    }
    if let (Some(window), Some(max)) =
        (item["context_window"].as_u64(), item["max_tokens"].as_u64())
        && max > window
    {
        return Err("Model output exceeds context window".into());
    }
    if let Some(value) = item.get("tool_call") {
        metadata.insert(
            "toolCall".into(),
            value.as_bool().ok_or("Invalid tool_call")?.into(),
        );
    }
    if let Some(value) = item.get("input_modalities") {
        let list = value
            .as_array()
            .filter(|inputs| !inputs.is_empty())
            .ok_or("Invalid model inputs")?;
        let mut input = Vec::new();
        for value in list {
            if !matches!(
                value.as_str(),
                Some("text" | "image" | "audio" | "video" | "pdf")
            ) {
                return Err("Unknown input modality".into());
            }
            if !input.contains(value) {
                input.push(value.clone());
            }
        }
        metadata.insert("input".into(), Value::Array(input));
    }
    if let Some(value) = item.get("supported_reasoning_levels") {
        let mut levels = Vec::new();
        let mut seen = HashSet::new();
        for level in value.as_array().ok_or("Invalid reasoning levels")? {
            let effort = level["effort"]
                .as_str()
                .filter(|s| {
                    (1..=32).contains(&s.len())
                        && s.bytes().all(|b| {
                            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_')
                        })
                })
                .ok_or("Invalid reasoning effort")?;
            let effort = if effort == "none" { "off" } else { effort };
            if seen.insert(effort) {
                levels.push(effort.into());
            }
        }
        metadata.insert("reasoningOptions".into(), Value::Array(levels));
    }
    let alias = !proxy && item["owned_by"] == "antigravity" && id == "gemini-3.8-flash-tiered";
    Ok(DiscoveredModel {
        id: id.into(),
        name: name.map(str::to_owned),
        catalog_alias: alias.then(|| "gemini-3.8-flash".to_owned()),
        metadata,
    })
}

/// Optional built-in GET. Pass None explicitly for an unauthenticated local service.
/// The host can instead call [models_url] and [parse_models] around its own HTTP client.
#[cfg(feature = "http")]
pub async fn discover(
    api: Api,
    base_url: &str,
    api_key: Option<&str>,
    headers: &Value,
    signal: &tokio_util::sync::CancellationToken,
) -> Result<Discovery, String> {
    use std::time::Duration;
    let url = models_url(api, base_url)?;
    let mut request = crate::HttpRequest::new(url.as_str(), Value::Null);
    request.headers.clear();
    if let Some(key) = api_key {
        if key.trim().is_empty() {
            return Err("Empty model discovery credential".into());
        }
        request
            .headers
            .insert("authorization".into(), format!("Bearer {key}"));
    }
    request.merge_headers(headers)?;
    request.validate()?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "Failed to initialize discovery client")?;
    let mut get = client.get(url);
    for (key, value) in request.headers {
        get = get.header(key, value);
    }
    let fetch = async {
        let mut response = get
            .send()
            .await
            .map_err(|_| "Model discovery request failed")?;
        let status = response.status().as_u16();
        if !response.status().is_success() {
            return Err(format!("Model discovery returned HTTP {status}"));
        }
        let headers = response
            .headers()
            .keys()
            .map(|name| (name.to_string(), String::new()))
            .collect();
        let mut body = Vec::new();
        while let Some(bytes) = response
            .chunk()
            .await
            .map_err(|_| "Failed to read model list")?
        {
            if body.len().saturating_add(bytes.len()) > 16 * 1024 * 1024 {
                return Err("Model list exceeds 16 MiB".into());
            }
            body.extend_from_slice(&bytes);
        }
        parse_models(status, &headers, &body)
    };
    tokio::select! {
        biased;
        _ = signal.cancelled() => Err("Model discovery aborted".into()),
        result = fetch => result,
    }
}
