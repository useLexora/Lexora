//! Model lifecycle from Pi model-runtime-modify-models-compat.test.ts and
//! per-instance isolation from Buddy BuiltinProviderInstances.spec.ts.
use async_trait::async_trait;
use futures::{StreamExt, stream};
use lexora_agent_core::{Config, DeltaStreamFn, Request, callback};
use lexora_pi_ai::{Api, HttpRequest, HttpResponse, Transport};
use lexora_pi_coding_agent::{AgentSession, SessionManager, SessionOptions, runtime::*};
use serde_json::{Map, Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokio_util::sync::CancellationToken;

const URL: &str = "https://a.test/v1";

fn catalog(provider: &str, url: &str) -> Map<String, Value> {
    Map::from_iter([(
        "x".into(),
        json!({
            "id": "x",
            "api": "openai-completions",
            "provider": provider,
            "baseUrl": url,
            "contextWindow": 128000,
            "maxTokens": 8192
        }),
    )])
}

fn anonymous() -> CredentialResolver {
    callback(|_| async { Ok(RequestCredentials::default()) })
}

fn disabled() -> DeltaStreamFn {
    callback(|_| async { panic!("unexpected provider call") })
}

fn request(config: &Config) -> Request {
    Request {
        model: config.model.clone(),
        options: config.options.clone(),
        messages: Default::default(),
        signal: Default::default(),
        on_payload: None,
        on_response: None,
        on_provider_stream_event: None,
    }
}

async fn dispatch(config: &Config, request: Request) -> Result<(), String> {
    (config.delta_stream.as_ref().unwrap())(request)
        .await
        .map(drop)
}

#[test]
fn registers_filters_and_unregisters_by_instance() {
    let runtime = ModelRuntime::with_stream(disabled(), anonymous());
    let mut models = catalog("a", URL);
    models.insert(
        "img".into(),
        json!({"type": "image", "api": "images", "provider": "a", "id": "img"}),
    );
    runtime.register_provider("a", models).unwrap();
    runtime.register_provider("b", catalog("b", URL)).unwrap();
    assert_eq!(runtime.providers(), ["a", "b"]);
    assert_eq!(runtime.models(None).len(), 2);
    assert_eq!(runtime.models(Some("a")).len(), 1);
    assert!(runtime.get_model("a", "img").is_none());
    runtime.unregister_provider("a");
    assert!(runtime.config("a", "x").is_err());
    assert_eq!(runtime.get_model("b", "x").unwrap()["provider"], "b");
}

#[test]
fn provider_replacement_is_atomic_and_redacts_snapshot_secrets() {
    let runtime = ModelRuntime::with_stream(disabled(), anonymous());
    let mut models = catalog("a", URL);
    models["x"]["apiKey"] = "stored".into();
    models["x"]["headers"] = json!({"Authorization": "stored", "User-Agent": "lexora"});
    runtime.register_provider("a", models).unwrap();
    assert!(
        runtime
            .register_provider("a", catalog("wrong", URL))
            .is_err()
    );
    assert!(
        runtime
            .register_provider("a", catalog("a", "https://a.test?secret"))
            .is_err()
    );
    let config = runtime.config("a", "x").unwrap();
    assert_eq!(config.model["headers"], json!({"User-Agent": "lexora"}));
    assert!(!config.model.to_string().contains("stored"));
    assert!(config.get_api_key.is_none());
    assert!(config.options.get("apiKey").is_none());
}

#[tokio::test]
async fn old_configuration_cannot_use_removed_or_replaced_model() {
    let runtime = ModelRuntime::with_stream(
        disabled(),
        callback(|_| async { panic!("stale credentials requested") }),
    );
    runtime.register_provider("a", catalog("a", URL)).unwrap();
    let config = runtime.config("a", "x").unwrap();
    let mut forged = request(&config);
    forged.model["baseUrl"] = "https://other.test".into();
    assert!(dispatch(&config, forged).await.is_err());
    runtime
        .register_provider("a", catalog("a", "https://b.test"))
        .unwrap();
    assert!(dispatch(&config, request(&config)).await.is_err());
    runtime.unregister_provider("a");
    assert!(dispatch(&config, request(&config)).await.is_err());
}

#[tokio::test]
async fn provider_removed_while_loading_credentials_cannot_send() {
    let waiting = Arc::new(tokio::sync::Notify::new());
    let release = waiting.clone();
    let runtime = ModelRuntime::with_stream(
        disabled(),
        callback(move |_| {
            let gate = waiting.clone();
            async move {
                gate.notified().await;
                Ok(RequestCredentials::default())
            }
        }),
    );
    runtime.register_provider("a", catalog("a", URL)).unwrap();
    let config = runtime.config("a", "x").unwrap();
    let (result, ()) = tokio::join!(
        biased;
        dispatch(&config, request(&config)),
        async {
            runtime.unregister_provider("a");
            release.notify_one();
        }
    );
    assert!(result.unwrap_err().contains("registration"));
}

#[tokio::test]
async fn aborted_credential_request_is_dropped() {
    let runtime = ModelRuntime::with_stream(disabled(), callback(|_| std::future::pending()));
    runtime.register_provider("a", catalog("a", URL)).unwrap();
    let config = runtime.config("a", "x").unwrap();
    let req = request(&config);
    let cancel = req.signal.clone();
    let (result, ()) = tokio::join!(
        biased;
        dispatch(&config, req),
        async { cancel.cancel() }
    );
    assert_eq!(result.unwrap_err(), "Operation aborted");
}

#[tokio::test]
async fn anonymous_model_discarding_stale_authorization_preserves_sampling() {
    let stream = callback(|r: Request| async move {
        assert_eq!(
            r.options,
            json!({"temperature": 0.7, "sessionId": "thread"})
        );
        Ok(stream::empty().boxed())
    });
    let runtime = ModelRuntime::with_stream(stream, anonymous());
    runtime.register_provider("a", catalog("a", URL)).unwrap();
    let config = runtime.config("a", "x").unwrap();
    let mut req = request(&config);
    req.options = json!({
        "temperature": 0.7,
        "sessionId": "thread",
        "apiKey": "old",
        "headers": {"X-Private": "old"},
        "accessToken": "old",
        "bearerToken": "old",
        "accountId": "old",
        "env": {"AZURE_OPENAI_BASE_URL": "old"},
        "azureBaseUrl": "old",
        "azureResourceName": "old",
        "azureDeploymentName": "old"
    });
    dispatch(&config, req).await.unwrap();
}

#[tokio::test]
async fn key_rotation_is_visible_to_existing_configuration() {
    let count = Arc::new(AtomicUsize::new(0));
    let keys = count.clone();
    let credentials = callback(move |scope: CredentialScope| {
        assert_eq!(scope.api, Api::OpenaiCompletions);
        let n = keys.fetch_add(1, Ordering::Relaxed);
        async move {
            Ok(RequestCredentials {
                api_key: Some(format!("key-{n}")),
                ..Default::default()
            })
        }
    });
    let stream = callback(|r: Request| async move {
        assert_eq!(r.options["apiKey"], r.options["expected"]);
        Ok(stream::empty().boxed())
    });
    let runtime = ModelRuntime::with_stream(stream, credentials);
    runtime.register_provider("a", catalog("a", URL)).unwrap();
    let config = runtime.config("a", "x").unwrap();
    for n in 0..2 {
        let mut req = request(&config);
        req.options["expected"] = format!("key-{n}").into();
        dispatch(&config, req).await.unwrap();
    }
    assert_eq!(count.load(Ordering::Relaxed), 2);
}

#[derive(Default)]
struct Server(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl Transport for Server {
    async fn post(&self, req: HttpRequest, _: CancellationToken) -> Result<HttpResponse, String> {
        self.0.lock().unwrap().push(req);
        let sse = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        Ok(HttpResponse {
            status: 200,
            headers: Default::default(),
            body: stream::iter([Ok(sse.into())]).boxed(),
        })
    }
}

#[tokio::test]
async fn live_session_uses_provider_instance_and_endpoint_for_each_turn() {
    let server = Arc::new(Server::default());
    let runtime = ModelRuntime::new(
        server.clone(),
        callback(|scope: CredentialScope| async move {
            let instance = match (scope.provider.as_str(), scope.base_url.as_str()) {
                ("a", URL) => "one",
                ("b", URL) => "two",
                ("b", "https://b.test/v1") => "three",
                _ => return Err("Unapproved endpoint".into()),
            };
            let mut auth = RequestCredentials {
                api_key: Some(instance.to_owned()),
                ..Default::default()
            };
            auth.headers.insert("x-account".into(), instance.to_owned());
            Ok(auth)
        }),
    );
    for p in ["a", "b"] {
        runtime.register_provider(p, catalog(p, URL)).unwrap();
    }
    let opts = SessionOptions {
        config: runtime.config("a", "x").unwrap(),
        ..Default::default()
    };
    let mut session = AgentSession::new(SessionManager::in_memory("/buddy"), opts).unwrap();
    for (i, provider) in ["a", "b", "b"].into_iter().enumerate() {
        if i == 2 {
            runtime
                .register_provider("b", catalog("b", "https://b.test/v1"))
                .unwrap();
        }
        session
            .set_model(runtime.get_model(provider, "x").unwrap(), "off")
            .unwrap();
        let response = session.prompt("test").await.unwrap();
        assert_eq!(response.last().unwrap()["content"][0]["text"], "hello");
    }
    let requests = server.0.lock().unwrap();
    assert_eq!(requests.len(), 3);
    for (req, name) in requests.iter().zip(["one", "two", "three"]) {
        assert_eq!(req.headers["authorization"], format!("Bearer {name}"));
        assert_eq!(req.headers["x-account"], name);
    }
    assert_eq!(requests[2].url, "https://b.test/v1/chat/completions");
}
