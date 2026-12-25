use lexora_buddy_agent::providers;
use napi::{Error, Result};
use napi_derive::napi;

#[napi]
#[derive(Default)]
pub struct NativeProviderCatalog(providers::Registry);

#[napi]
impl NativeProviderCatalog {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self(providers::Registry::default())
    }

    #[napi]
    pub fn register(&mut self, provider: String, ids: Vec<String>) -> Result<()> {
        self.0.register(provider, ids).map_err(Error::from_reason)
    }

    #[napi]
    pub fn remove(&mut self, provider: String) {
        self.0.remove(&provider);
    }

    #[napi]
    pub fn resolve(&self, provider: String, id: String) -> Option<u32> {
        self.0.resolve(&provider, &id)
    }
}

#[napi]
pub fn builtin_manifest() -> String {
    providers::manifest()
}

#[napi]
pub fn builtin_models(provider: String) -> Result<String> {
    providers::builtin_models(&provider)
        .map(str::to_string)
        .ok_or_else(|| Error::from_reason("Unknown builtin provider"))
}

#[napi]
pub fn credential_route(
    kind: String,
    api_key: bool,
    oauth: bool,
    expires: f64,
    now: f64,
    minimum: f64,
) -> &'static str {
    providers::auth_route(&kind, api_key, oauth, expires, now, minimum)
}

#[napi]
pub fn azure_url(value: String) -> Result<String> {
    providers::azure_url(&value).map_err(Error::from_reason)
}
