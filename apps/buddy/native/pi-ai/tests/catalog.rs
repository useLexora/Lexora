use lexora_pi_ai::Api;
use lexora_pi_ai::catalog::{Catalog, Discovery, models_url, parse_models};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

fn records(provider: &str, ids: &[&str]) -> Map<String, Value> {
    ids.iter()
        .map(|id| {
            (
                (*id).into(),
                json!({
                    "provider": provider,
                    "api": "openai-responses",
                    "id": id,
                    "type": "chat"
                }),
            )
        })
        .collect()
}

// Pi 1.10.0 packages/ai/test/models-runtime.test.ts, using static providers.
#[test]
fn registers_replaces_and_deletes_providers() {
    let mut catalog = Catalog::default();
    catalog.set_provider("p1", records("p1", &["a"])).unwrap();
    catalog.set_provider("p2", records("p2", &["b"])).unwrap();
    assert_eq!(catalog.providers().collect::<Vec<_>>(), ["p1", "p2"]);
    catalog.set_provider("p1", records("p1", &["c"])).unwrap();
    assert!(catalog.get("p1", "a").is_none());
    assert!(catalog.get("p1", "c").is_some());
    assert_eq!(catalog.providers().len(), 2);
    catalog.remove_provider("p1");
    assert_eq!(catalog.models("p1").count(), 0);
    catalog.clear();
    assert_eq!(catalog.providers().len(), 0);
}

#[test]
fn lists_and_finds_models_per_provider() {
    let bytes = serde_json::to_vec(&json!({
        "p1": records("p1", &["m1", "m2"]),
        "p2": records("p2", &["m3"])
    }))
    .unwrap();
    let catalog = Catalog::from_json(&bytes, &["p1", "p2"]).unwrap();
    assert_eq!(
        catalog
            .all_models()
            .map(|m| &m.model["id"])
            .collect::<Vec<_>>(),
        ["m1", "m2", "m3"]
    );
    assert_eq!(
        catalog
            .models("p1")
            .map(|m| &m.model["id"])
            .collect::<Vec<_>>(),
        ["m1", "m2"]
    );
    assert_eq!(catalog.models("nope").count(), 0);
    let model = catalog.get("p2", "m3").unwrap();
    assert_eq!(model.model["id"], "m3");
    assert_ne!(model.api, Api::OpenaiCompletions);
    assert_eq!(model.api, Api::OpenaiResponses);
    assert!(catalog.get("p2", "missing").is_none());
}

#[test]
fn keeps_chat_reads_independent_from_the_all_model_catalog() {
    let bytes = serde_json::to_vec(&json!({
        "chat-only": records("chat-only", &["model-a"]),
        "unavailable": false
    }))
    .unwrap();
    let catalog = Catalog::from_json(&bytes, &["chat-only"]).unwrap();
    assert_eq!(catalog.models("chat-only").count(), 1);
    assert_eq!(
        catalog.get("chat-only", "model-a").unwrap().model["id"],
        "model-a"
    );
    assert_eq!(catalog.providers().len(), 1);
}

// Additional snapshot invariants.
#[test]
fn empty_selection_never_loads_the_whole_catalog() {
    let bytes = br#"{"ignored":"wrong schema"}"#;
    assert_eq!(Catalog::from_json(bytes, &[]).unwrap().providers().len(), 0);
    assert!(Catalog::from_json(bytes, &["missing"]).is_err());
    assert!(Catalog::from_json(bytes, &["ignored"]).is_err());
}

#[test]
fn excludes_google_interactions_and_non_chat_models_without_fallback() {
    let snapshot = json!({
        "google-ai-ultra": {
            "gemini-4-neon": {
                "provider": "google-ai-ultra",
                "id": "gemini-4-neon",
                "api": "google-interactions"
            }
        },
        "google": {
            "x": {
                "provider": "google",
                "id": "x",
                "api": "google-generative-ai",
                "type": "image"
            },
            "y": { "provider": "google", "id": "y", "api": "google-generative-ai" }
        }
    });
    let catalog = Catalog::from_json(
        &serde_json::to_vec(&snapshot).unwrap(),
        &["google-ai-ultra", "google"],
    )
    .unwrap();
    assert_eq!(catalog.providers().collect::<Vec<_>>(), ["google"]);
    assert_eq!(catalog.all_models().count(), 1);
    assert_eq!(
        catalog.get("google", "y").unwrap().api,
        Api::GoogleGenerativeAi
    );
}

#[test]
fn strips_secrets_and_keeps_public_compatibility_headers() {
    let mut models = records("p", &["x"]);
    models["x"]["apiKey"] = json!("secret");
    models["x"]["compat"] = json!({
        "api_key": "secret",
        "maxTokensField": "max_completion_tokens"
    });
    models["x"]["headers"] =
        json!({ "Authorization": "secret", "x-api-key": "secret", "User-Agent": "Pi" });
    let mut catalog = Catalog::default();
    catalog.set_provider("p", models).unwrap();
    let model = &catalog.get("p", "x").unwrap().model;
    assert_eq!(model["headers"], json!({ "User-Agent": "Pi" }));
    assert_eq!(
        model["compat"],
        json!({ "maxTokensField": "max_completion_tokens" })
    );
    assert!(!format!("{catalog:?}").contains("secret"));
}

#[test]
fn failed_replacement_preserves_previous_snapshot() {
    let mut catalog = Catalog::default();
    catalog.set_provider("p", records("p", &["x"])).unwrap();
    assert!(catalog.set_provider("p", records("other", &["x"])).is_err());
    let mut models = records("p", &["y"]);
    models["y"]["baseUrl"] = json!("https://host/v1?key=secret");
    assert!(catalog.set_provider("p", models).is_err());
    assert!(catalog.get("p", "x").is_some());
}

// Lexora ProviderModelDiscovery.ts and shared/providers/providerDiscovery.ts.
fn parse(body: Value) -> Result<Discovery, String> {
    parse_models(200, &BTreeMap::new(), &serde_json::to_vec(&body).unwrap())
}

#[test]
fn discovery_only_targets_openai_chat_and_responses_base_paths() {
    for api in [Api::OpenaiCompletions, Api::OpenaiResponses] {
        for base in ["https://example.org/v1", "https://example.org/v1///"] {
            assert_eq!(
                models_url(api, base).unwrap().as_str(),
                "https://example.org/v1/models"
            );
        }
    }
    assert!(models_url(Api::OpenaiCodexResponses, "https://example.org").is_err());
    for base in [
        "file:///tmp",
        "https://a:b@host",
        "https://host?key=x",
        "https://host#frag",
    ] {
        assert!(models_url(Api::OpenaiResponses, base).is_err());
    }
}

#[test]
fn service_metadata_deduplicates_modalities_and_maps_reasoning_none_to_off() {
    let result = parse(json!({
        "data": [
            {
                "id": " gemini-3.8-flash-tiered ",
                "owned_by": "antigravity",
                "name": " Gemini ",
                "context_window": 4096,
                "max_tokens": 2048,
                "input_modalities": ["text", "image", "text", "audio", "pdf", "video"],
                "tool_call": false,
                "type": "chat",
                "apiKey": "secret",
                "supported_reasoning_levels": [
                    { "effort": "none" },
                    { "effort": "off" },
                    { "effort": "extra_high" }
                ]
            },
            { "id": "x", "type": "unknown" }
        ]
    }))
    .unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "complete": true,
            "models": [
                {
                    "id": "gemini-3.8-flash-tiered",
                    "catalogAlias": "gemini-3.8-flash",
                    "name": "Gemini",
                    "metadata": {
                        "contextWindow": 4096,
                        "maxTokens": 2048,
                        "input": ["text", "image", "audio", "pdf", "video"],
                        "type": "chat",
                        "toolCall": false,
                        "reasoningOptions": ["off", "extra_high"]
                    }
                },
                { "id": "x" }
            ]
        })
    );
}

#[test]
fn cli_proxy_models_use_trimmed_slug_and_display_name() {
    let result = parse(json!({
        "models": [{ "slug": " abc ", "display_name": " Demo ", "max_tokens": 8 }]
    }))
    .unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "complete": true,
            "models": [
                { "id": "abc", "name": "Demo", "metadata": { "name": "Demo", "maxTokens": 8 } }
            ]
        })
    );
}

#[test]
fn duplicate_or_invalid_discovery_entries_fail_the_whole_response() {
    for body in [
        json!({}),
        json!({ "data": [{ "id": " a " }, { "id": "a" }] }),
        json!({ "data": [{ "id": " " }] }),
        json!({ "data": [{ "id": "a", "context_window": 32, "max_tokens": 33 }] }),
        json!({ "data": [{ "id": "a", "max_tokens": 0 }] }),
        json!({ "data": [{ "id": "a", "input_modalities": [] }] }),
        json!({ "data": [{ "id": "a", "input_modalities": ["zip"] }] }),
        json!({ "data": [{ "id": "a", "supported_reasoning_levels": [{ "effort": "HIGH" }] }] }),
        json!({ "models": [{ "slug": "x", "display_name": " " }] }),
        json!({ "models": [{ "slug": "😀".repeat(101) }] }),
    ] {
        assert!(parse(body).is_err());
    }
    assert!(
        parse_models(401, &BTreeMap::new(), b"secret")
            .unwrap_err()
            .contains("401")
    );
    assert!(parse_models(200, &BTreeMap::new(), b"secret").is_err());
}

#[test]
fn partial_pages_never_mark_absent_models_unavailable() {
    for (key, value) in [
        ("pagination", json!({})),
        ("has_more", json!(true)),
        ("hasMore", Value::Null),
        ("partial", json!(true)),
        ("truncated", json!(true)),
        ("next", json!(1)),
        ("next_page", json!("1")),
        ("next_cursor", json!("x")),
        ("next_page_token", json!("y")),
        ("nextPageToken", json!("z")),
        ("links", json!({ "prev": "" })),
        ("links", json!([])),
        ("total", json!(1)),
        ("total_count", json!(2)),
        ("offset", json!(1)),
        ("page", json!(2)),
    ] {
        assert!(
            !parse(json!({ "data": [], (key): value })).unwrap().complete,
            "{key}"
        );
    }
    assert!(
        parse(json!({
            "data": [],
            "total": 0,
            "offset": 0,
            "page": 1,
            "next": "",
            "has_more": false
        }))
        .unwrap()
        .complete
    );
    let body = br#"{"data":[]}"#;
    assert!(!parse_models(206, &BTreeMap::new(), body).unwrap().complete);
    for key in ["Link", "content-RANGE"] {
        assert!(
            !parse_models(200, &BTreeMap::from([(key.into(), String::new())]), body)
                .unwrap()
                .complete
        );
    }
}

#[cfg(feature = "http")]
#[tokio::test]
async fn discovers_with_explicit_auth_and_can_be_cancelled_before_sending() {
    use lexora_pi_ai::catalog::discover;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let lines = BufReader::new(&socket)
            .lines()
            .map(Result::unwrap)
            .take_while(|line| !line.is_empty())
            .collect::<Vec<_>>();
        assert_eq!(lines[0], "GET /v1/models HTTP/1.1");
        assert!(
            lines
                .iter()
                .any(|line| line.eq_ignore_ascii_case("authorization: Bearer local"))
        );
        let body = r#"{"data":[{"id":"local"}]}"#;
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
        .unwrap();
    });
    let signal = tokio_util::sync::CancellationToken::new();
    let result = discover(
        Api::OpenaiResponses,
        &url,
        Some("local"),
        &json!({}),
        &signal,
    )
    .await
    .unwrap();
    assert_eq!(result.models[0].id, "local");
    server.join().unwrap();
    signal.cancel();
    assert_eq!(
        discover(Api::OpenaiResponses, &url, None, &Value::Null, &signal)
            .await
            .unwrap_err(),
        "Model discovery aborted"
    );
}
