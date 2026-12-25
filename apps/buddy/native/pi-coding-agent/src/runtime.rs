//! Buddy's per-service model registry. Discovery, account storage and sign-in
//! stay with the host. The SDK only receives credentials for the current POST.
use lexora_agent_core::{Callback, Config, DeltaStreamFn, Request, callback};
use lexora_pi_ai::{Api, Transport, catalog::Catalog};
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, RwLock, RwLockReadGuard},
};

/// The provider is a Buddy instance ID, not a vendor name. The resolver must
/// check the exact registered endpoint before returning any secret.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CredentialScope {
    pub provider: String,
    pub base_url: String,
    pub api: Api,
}

/// Return an empty value only for intentionally unauthenticated requests.
/// Credentials deliberately have no Debug, Clone or Serialize implementation.
#[derive(Default)]
pub struct RequestCredentials {
    pub api_key: Option<String>,
    pub access_token: Option<String>,
    pub headers: BTreeMap<String, String>,
}

pub type CredentialResolver = Callback<CredentialScope, RequestCredentials>;

impl RequestCredentials {
    fn apply(self, options: &mut Value) {
        if !options.is_object() {
            *options = json!({});
        }
        let map = options
            .as_object_mut()
            .expect("initialized request options");
        // Ambient options may originate from a different model, including an
        // Azure route that would override the registered URL in pi-ai.
        for key in [
            "apiKey",
            "accessToken",
            "bearerToken",
            "accountId",
            "headers",
            "env",
            "azureBaseUrl",
            "azureResourceName",
            "azureDeploymentName",
        ] {
            map.remove(key);
        }
        if let Some(key) = self.api_key {
            map.insert("apiKey".into(), Value::String(key));
        }
        if let Some(token) = self.access_token {
            map.insert("accessToken".into(), Value::String(token));
        }
        if !self.headers.is_empty() {
            map.insert(
                "headers".into(),
                Value::Object(
                    self.headers
                        .into_iter()
                        .map(|(k, v)| (k, Value::String(v)))
                        .collect(),
                ),
            );
        }
    }
}

#[derive(Clone)]
pub struct ModelRuntime {
    catalog: Arc<RwLock<Catalog>>,
    credentials: CredentialResolver,
    stream: DeltaStreamFn,
}

impl ModelRuntime {
    /// Reuse the host's connection pool and pi-ai's typed protocol decoders.
    pub fn new(transport: Arc<dyn Transport>, credentials: CredentialResolver) -> Self {
        Self::with_stream(lexora_pi_ai::provider(transport), credentials)
    }

    pub fn with_stream(stream: DeltaStreamFn, credentials: CredentialResolver) -> Self {
        Self {
            catalog: Arc::default(),
            credentials,
            stream,
        }
    }

    fn catalog(&self) -> RwLockReadGuard<'_, Catalog> {
        self.catalog.read().unwrap_or_else(|e| e.into_inner())
    }

    /// Atomically replace a provider using the same model map as Pi MODELS.
    pub fn register_provider(
        &self,
        provider: &str,
        models: Map<String, Value>,
    ) -> Result<(), String> {
        self.catalog
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .set_provider(provider, models)
    }

    pub fn unregister_provider(&self, provider: &str) {
        self.catalog
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove_provider(provider);
    }

    pub fn providers(&self) -> Vec<String> {
        self.catalog().providers().map(str::to_owned).collect()
    }

    pub fn models(&self, provider: Option<&str>) -> Vec<Value> {
        let catalog = self.catalog();
        match provider {
            Some(p) => catalog.models(p).map(|m| m.model.clone()).collect(),
            None => catalog.all_models().map(|m| m.model.clone()).collect(),
        }
    }

    pub fn get_model(&self, provider: &str, id: &str) -> Option<Value> {
        self.catalog().get(provider, id).map(|m| m.model.clone())
    }

    /// Return a fresh config. Bind credentials inside the native stream so
    /// set_model, compaction and cache warming all resolve the current target.
    pub fn config(&self, provider: &str, id: &str) -> Result<Config, String> {
        let model = self.get_model(provider, id).ok_or("Unknown model")?;
        let runtime = self.clone();
        let stream = callback(move |request: Request| {
            let runtime = runtime.clone();
            async move { runtime.dispatch(request).await }
        });
        Ok(Config {
            model,
            options: json!({}),
            delta_stream: Some(stream),
            ..Config::default()
        })
    }

    async fn dispatch(
        &self,
        mut request: Request,
    ) -> Result<futures::stream::BoxStream<'static, lexora_pi_ai::ProviderEvent>, String> {
        let provider = request.model["provider"]
            .as_str()
            .ok_or("Missing provider")?;
        let id = request.model["id"].as_str().ok_or("Missing model ID")?;
        let registered = || {
            self.catalog()
                .get(provider, id)
                .filter(|m| m.model == request.model)
                .map(|m| m.api)
                .ok_or("Model registration changed or was removed")
        };
        let api = registered()?;
        let endpoint = request.model["baseUrl"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && !s.contains("{location}"))
            .ok_or("Resolve the provider endpoint before requesting credentials")?;
        let scope = CredentialScope {
            provider: provider.into(),
            base_url: endpoint.into(),
            api,
        };
        let auth = tokio::select! {
            biased;
            _ = request.signal.cancelled() => return Err("Operation aborted".into()),
            auth = (self.credentials)(scope) => auth?,
        };
        // A registration can be replaced while the host awaits its key store.
        // Never hold a catalog lock across a host callback.
        registered()?;
        auth.apply(&mut request.options);
        (self.stream)(request).await
    }
}
