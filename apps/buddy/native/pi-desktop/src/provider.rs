//! Desktop provider boundary. The Rust client owns the pooled HTTP connection and
//! decoder. Only explicitly supplied host fetch functions need a transport bridge.
use crate::{Peer, flow};
use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures::{StreamExt, stream};
use lexora_agent_core::{History, callback, collect_provider_message};
use lexora_pi_ai::{HttpRequest, HttpResponse, Request, Transport};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    model: Value,
    #[serde(default)]
    messages: Vec<Value>,
    window: Option<flow::Window>,
    additions: Option<crate::session::Additions>,
    limits: Option<crate::limits::Limits>,
    options: Value,
    fetch: bool,
    sign: bool,
    payload: bool,
    response: bool,
    #[serde(default)]
    observe: bool,
    raw: bool,
    diagnostics: bool,
}

#[derive(Deserialize)]
struct Head {
    status: u16,
    headers: BTreeMap<String, String>,
}

struct HostTransport {
    limits: Option<crate::limits::Limits>,
    peer: Peer,
    fetch: bool,
    sign: bool,
}

#[async_trait]
impl Transport for HostTransport {
    async fn post(
        &self,
        mut request: HttpRequest,
        signal: CancellationToken,
    ) -> Result<HttpResponse, String> {
        if let Some(limits) = self.limits {
            return self
                .peer
                .http
                .post_checked(request, signal, move |body, bytes| {
                    limits.check(body, bytes)
                })
                .await;
        }
        let mut params = json!({ "url": request.url, "headers": request.headers });
        // Sign the exact UTF-8 body used by reqwest. AWS credentials stay in
        // the host, and retries get a fresh signature on every attempt.
        params["body"] = request.body.to_string().into();
        if !self.fetch {
            let signatures = self.peer.call("sign", params).await?;
            request.headers = serde_json::from_value(signatures).map_err(|e| e.to_string())?;
            return self.peer.http.post(request, signal).await;
        }
        if self.sign {
            params["headers"] = self.peer.call("sign", params.clone()).await?;
        }
        let value = self.peer.call("fetch", params).await?;
        let Head { status, headers } = serde_json::from_value(value).map_err(|e| e.to_string())?;
        // Pull one chunk at a time. A UTF-8 code point may straddle any two reads.
        let body = stream::try_unfold(self.peer.clone(), |peer| async move {
            let chunk = peer.call("read", Value::Null).await?;
            match chunk {
                Value::Null => Ok(None),
                Value::String(s) => {
                    let bytes = STANDARD
                        .decode(s)
                        .map_err(|_| "Invalid provider body chunk")?;
                    Ok(Some((bytes.into(), peer)))
                }
                _ => Err("Expected a base64 body chunk or null".to_owned()),
            }
        });
        Ok(HttpResponse {
            status,
            headers,
            body: body.boxed(),
        })
    }
}

pub async fn run(peer: Peer, input: Value) -> Result<Value, String> {
    run_with_history(peer, input, None).await
}

pub async fn run_with_history(
    peer: Peer,
    input: Value,
    history: Option<History>,
) -> Result<Value, String> {
    let input: Input = serde_json::from_value(input).map_err(|e| e.to_string())?;
    let messages = {
        let mut records = peer.records.lock().unwrap();
        if let Some(additions) = input.additions {
            records.extend(additions);
        }
        match history {
            Some(messages) => messages,
            None => records.history(input.messages)?,
        }
    };
    let mut req = Request {
        model: input.model,
        messages,
        options: input.options,
        signal: peer.signal.clone(),
        on_payload: None,
        on_response: None,
        on_provider_stream_event: None,
    };
    crate::providers::prepare_headers(&mut req);
    if input.payload {
        let peer = peer.clone();
        req.on_payload = Some(callback(move |(body, _)| {
            let peer = peer.clone();
            async move { peer.call("payload", body).await }
        }));
    }
    if input.response {
        let peer = peer.clone();
        req.on_response = Some(callback(move |(response, _)| {
            let peer = peer.clone();
            async move {
                if input.observe {
                    peer.notify("response", response)
                } else {
                    peer.call("response", response).await.map(drop)
                }
            }
        }));
    }
    if input.raw || input.diagnostics {
        let peer = peer.clone();
        req.options["streamDiagnosticsOnly"] = (!input.raw).into();
        req.on_provider_stream_event = Some(callback(move |(event, _)| {
            let peer = peer.clone();
            async move {
                if input.raw {
                    peer.call("raw", event).await.map(drop)
                } else {
                    peer.notify("diagnostic", event)
                }
            }
        }));
    }
    let model = req.model.clone();
    let events = if input.fetch || input.sign || input.limits.is_some() {
        let transport = HostTransport {
            peer: peer.clone(),
            limits: input.limits,
            fetch: input.fetch,
            sign: input.sign,
        };
        lexora_pi_ai::stream(&transport, req).await?
    } else {
        lexora_pi_ai::stream(&*peer.http, req).await?
    };
    let signal = peer.signal.clone();
    let updates = flow::forward(events, peer, input.window, input.raw);
    collect_provider_message(updates, &model, &signal).await
}
