//! Process-wide immutable builtin data, plus a separate chat index per service.
//! Neither the registry nor the embedded source holds account credentials.
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use std::{collections::HashMap, sync::LazyLock};
use url::Url;

#[derive(Deserialize)]
struct Builtin<'a> {
    descriptor: Value,
    #[serde(borrow)]
    models: &'a RawValue,
}

static BUILTINS: LazyLock<Vec<Builtin<'static>>> = LazyLock::new(|| {
    // Keep model rows as borrowed slices. Construct JavaScript objects only
    // for providers the user configures, even for multiple service instances.
    serde_json::from_str(include_str!("../data/providers.json")).expect("validated builtin catalog")
});

pub fn manifest() -> String {
    let descriptors: Vec<_> = BUILTINS.iter().map(|p| &p.descriptor).collect();
    serde_json::to_string(&descriptors).expect("serializable JSON values")
}

pub fn builtin_models(id: &str) -> Option<&'static str> {
    BUILTINS
        .iter()
        .find(|p| p.descriptor["id"] == id)
        .map(|p| p.models.get())
}

/// Positions index the immutable model view currently held by the host.
/// Construct the replacement before publishing, including on refresh.
#[derive(Default)]
pub struct Registry {
    by_provider: HashMap<String, HashMap<String, u32>>,
}

impl Registry {
    pub fn register(&mut self, provider: String, ids: Vec<String>) -> Result<(), &'static str> {
        if provider.trim().is_empty() {
            return Err("Missing provider identifier");
        }
        let mut rows = HashMap::with_capacity(ids.len());
        for (index, id) in ids.into_iter().enumerate() {
            if id.trim().is_empty()
                || rows
                    .insert(
                        id,
                        u32::try_from(index).map_err(|_| "Too many provider models")?,
                    )
                    .is_some()
            {
                return Err("Invalid or duplicate provider model");
            }
        }
        self.by_provider.insert(provider, rows);
        Ok(())
    }

    pub fn remove(&mut self, id: &str) {
        self.by_provider.remove(id);
    }

    pub fn resolve(&self, provider: &str, id: &str) -> Option<u32> {
        self.by_provider.get(provider)?.get(id).copied()
    }
}

/// Select a credential type without sending secrets or environment variables
/// across the host boundary. Do not silently downgrade an OAuth account.
pub fn auth_route(
    kind: &str,
    api_key: bool,
    oauth: bool,
    expires: f64,
    now: f64,
    minimum: f64,
) -> &'static str {
    match kind {
        "oauth" if oauth => {
            if expires.is_finite() && expires > now + minimum.max(300_000.0) {
                "oauth"
            } else {
                "refresh"
            }
        }
        "api_key" | "" if api_key => "api_key",
        _ => "unavailable",
    }
}

/// Expand only recognized Azure endpoints. Custom proxies keep their paths.
pub fn azure_url(value: &str) -> Result<String, &'static str> {
    let mut url = Url::parse(value.trim().trim_end_matches('/'))
        .map_err(|_| "Invalid Azure OpenAI base URL")?;
    let host = url.host_str().ok_or("Missing Azure OpenAI host")?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Invalid Azure OpenAI base URL");
    }
    if [
        ".openai.azure.com",
        ".cognitiveservices.azure.com",
        ".ai.azure.com",
    ]
    .iter()
    .any(|suffix| host.ends_with(suffix))
        && matches!(
            url.path().trim_end_matches('/'),
            "" | "/openai" | "/openai/v1/responses"
        )
    {
        url.set_path("/openai/v1");
        url.set_query(None);
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

/// Merge defaults into the decoded request, once, without serializing the
/// model or transcript again. Request overrides, including explicit nulls,
/// always win over model and service defaults.
pub fn prepare_headers(request: &mut crate::Request) {
    let options = &mut request.options;
    let Some(runtime) = options.get_mut("runtime").map(Value::take) else {
        return;
    };
    let identity = options
        .get_mut("identity")
        .map(Value::take)
        .unwrap_or_default();
    let mut headers = serde_json::Map::new();
    let mut put = |k: &str, value: Value| {
        headers.insert(k.to_owned(), value);
    };
    let version = identity["version"].as_str().unwrap_or("1.10.0");
    let ua = &identity["userAgent"];
    let ua = if ua == "short" {
        Value::from("pi")
    } else if let Some(custom) = ua.get("custom") {
        custom.clone()
    } else {
        Value::from(format!(
            "pi/{version} ({})",
            runtime.as_str().unwrap_or("browser")
        ))
    };
    put("User-Agent", ua);
    let provider = request.model["provider"].as_str().unwrap_or_default();
    let url = request.model["baseUrl"].as_str().unwrap_or_default();
    let host = || {
        Url::parse(url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
    };
    let opencode = matches!(provider, "opencode" | "opencode-go")
        || (url.contains("opencode.ai") && host().as_deref() == Some("opencode.ai"));
    let attribution = &identity["attribution"];
    if let Some(name) = attribution["name"].as_str() {
        if provider == "openrouter" || url.contains("openrouter.ai") {
            put("HTTP-Referer", attribution["url"].clone());
            put("X-OpenRouter-Title", name.into());
            if let Some(categories) = attribution["categories"]
                .as_array()
                .filter(|c| !c.is_empty())
            {
                put(
                    "X-OpenRouter-Categories",
                    categories
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",")
                        .into(),
                );
            }
        } else if provider == "nvidia"
            || (url.contains("nvidia.com") && host().as_deref() == Some("integrate.api.nvidia.com"))
        {
            let mut chars = name.chars();
            let cap = chars
                .next()
                .map(|first| first.to_uppercase().collect::<String>())
                .unwrap_or_default();
            put("X-BILLING-INVOKE-ORIGIN", (cap + chars.as_str()).into());
        } else if opencode {
            put("x-opencode-client", name.into());
        }
    }
    if opencode && let Some(id) = options["sessionId"].as_str().filter(|s| !s.is_empty()) {
        put("x-opencode-session", id.into());
    }
    if let Some(source) = request.model["headers"].as_object() {
        headers.extend(source.clone());
    }
    if provider == "github-copilot" {
        let rows = request.messages.typed();
        let agent = rows.last().is_some_and(|m| m.as_value()["role"] != "user");
        headers.insert(
            "X-Initiator".into(),
            if agent { "agent" } else { "user" }.into(),
        );
        headers.insert("Openai-Intent".into(), "conversation-edits".into());
        if rows.iter().any(|m| {
            let row = m.as_value();
            matches!(row["role"].as_str(), Some("user" | "toolResult"))
                && row["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|p| p["type"] == "image"))
        }) {
            headers.insert("Copilot-Vision-Request".into(), "true".into());
        }
    }
    if let Value::Object(overrides) = options["headers"].take() {
        headers.extend(overrides);
    }
    options["headers"] = headers.into();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn public_models_round_trip_by_provider_and_operation() {
        let mut ids = HashSet::new();
        let mut registry = Registry::default();
        let list: Vec<Value> = serde_json::from_str(&manifest()).unwrap();
        assert_eq!(list.len(), 43);
        for entry in &list {
            let id = entry["id"].as_str().unwrap();
            assert!(ids.insert(id));
            let rows: Vec<Value> = serde_json::from_str(builtin_models(id).unwrap()).unwrap();
            let mut chat = Vec::new();
            for row in rows {
                assert_eq!(row["provider"], id);
                assert!(row.get("apiKey").is_none() && row.get("credentials").is_none());
                if row["type"].is_null() || row["type"] == "chat" {
                    chat.push(row["id"].as_str().unwrap().to_owned());
                }
            }
            assert_eq!(entry["chat"], !chat.is_empty());
            registry.register(id.into(), chat).unwrap();
        }
        assert!(builtin_models("unknown").is_none());
    }

    #[test]
    fn invalid_registration_leaves_the_published_index_unchanged() {
        let mut registry = Registry::default();
        registry
            .register("a".into(), vec!["same".into(), "one".into()])
            .unwrap();
        registry.register("b".into(), vec!["same".into()]).unwrap();
        assert!(
            registry
                .register("a".into(), vec!["x".into(), "x".into()])
                .is_err()
        );
        assert_eq!(registry.resolve("a", "one"), Some(1));
        registry.register("a".into(), vec!["one".into()]).unwrap();
        assert_eq!(registry.resolve("a", "one"), Some(0));
        registry.remove("a");
        assert_eq!(registry.resolve("a", "one"), None);
        assert_eq!(registry.resolve("b", "same"), Some(0));
    }

    #[test]
    fn oauth_does_not_fall_back_to_an_api_key_or_skip_renewal() {
        assert_eq!(auth_route("oauth", true, false, 1e8, 0., 0.), "unavailable");
        assert_eq!(auth_route("oauth", true, true, 300_000., 0., 0.), "refresh");
        assert_eq!(auth_route("oauth", true, true, 300_001., 0., 0.), "oauth");
        assert_eq!(
            auth_route("oauth", false, true, 301_000., 0., 302_000.),
            "refresh"
        );
        assert_eq!(auth_route("api_key", true, false, 0., 0., 0.), "api_key");
        assert_eq!(auth_route("", false, true, 0., 0., 0.), "unavailable");
    }

    #[test]
    fn azure_proxies_keep_their_paths_and_credentials_are_rejected() {
        assert_eq!(
            azure_url(" https://x.openai.azure.com/openai/?v=3 ").unwrap(),
            "https://x.openai.azure.com/openai/v1"
        );
        assert_eq!(
            azure_url("https://my-proxy.test/custom/").unwrap(),
            "https://my-proxy.test/custom"
        );
        assert!(azure_url("https://token@x.openai.azure.com").is_err());
    }
}
