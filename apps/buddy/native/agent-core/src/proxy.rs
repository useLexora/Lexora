//! HTTP transport is supplied by the host so it can reuse its proxy, TLS and connection policy.

use crate::{
    DeltaStreamFn, ProviderEvent, Request, Response, StopReason, StreamFn, UpdateKind,
    arguments::Arguments, callback, deltas::ABORTED,
};
use async_trait::async_trait;
use futures::{
    StreamExt, TryStreamExt,
    stream::{self, BoxStream},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Default)]
pub struct ProxyStreamOptions {
    pub auth_token: String,
    pub proxy_url: String,
    pub signal: CancellationToken,
    pub options: Value,
}

#[derive(Clone)]
pub struct ProxyRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Value,
    pub body: Value,
}

pub struct ProxyResponse {
    pub status: u16,
    pub status_text: String,
    pub body: BoxStream<'static, Result<Vec<u8>, String>>,
}

#[async_trait]
pub trait ProxyTransport: Send + Sync {
    /// Return the response once headers arrive. Dropping the body must stop the read.
    async fn send(
        &self,
        request: ProxyRequest,
        signal: CancellationToken,
    ) -> Result<ProxyResponse, String>;
}

impl ProxyStreamOptions {
    pub fn request(&self, model: &Value, context: &Value) -> ProxyRequest {
        self.request_owned(model.clone(), context.clone())
    }

    // Move the already serialized transcript into the wire envelope. json! on
    // the whole request would serialize every message a second time.
    fn request_owned(&self, model: Value, context: Value) -> ProxyRequest {
        let mut options = json!({});
        for key in [
            "temperature",
            "samplingParams",
            "maxTokens",
            "reasoning",
            "cacheRetention",
            "sessionId",
            "disableContinuation",
            "headers",
            "metadata",
            "transport",
            "thinkingBudgets",
            "maxRetryDelayMs",
        ] {
            if let Some(value) = self.options.get(key) {
                options[key] = value.clone();
            }
        }
        let mut body = json!({});
        body["model"] = model;
        body["context"] = context;
        body["options"] = options;
        ProxyRequest {
            method: "POST",
            url: format!("{}/api/stream", self.proxy_url),
            headers: json!({
                "Authorization": format!("Bearer {}", self.auth_token),
                "Content-Type": "application/json",
            }),
            body,
        }
    }
}

/// The callback borrows the growing message. Only retain a copy when a snapshot is needed.
pub async fn stream_proxy(
    transport: &dyn ProxyTransport,
    model: &Value,
    context: &Value,
    options: &ProxyStreamOptions,
    mut on_event: impl FnMut(&Value) + Send,
) -> Value {
    let request = options.request(model, context);
    let mut session = Session::open(transport, request, options.signal.clone()).await;
    while let Some((field, mut event)) = session.next().await {
        event[field] = session.message.take();
        on_event(&event);
        session.message = event[field].take();
    }
    session.message
}

/// Adapt the proxy to the loop's owned event stream. Read only as fast as the consumer.
pub fn proxy_stream_fn(
    transport: Arc<dyn ProxyTransport>,
    auth_token: String,
    proxy_url: String,
) -> StreamFn {
    callback(move |req| {
        let session = connect(&transport, &auth_token, &proxy_url, req);
        async move {
            let session = session.await;
            let events = stream::unfold(session, |mut session| async move {
                let (field, mut event) = session.next().await?;
                event[field] = if session.finished {
                    session.message.take()
                } else {
                    // The public stream owns its events. An earlier partial must
                    // not change when a consumer polls for the next delta.
                    session.message.clone()
                };
                Some((event, session))
            })
            .boxed();
            Ok(Response {
                events,
                result: None,
            })
        }
    })
}

/// Decode proxy frames as deltas. The agent alone maintains the growing message.
/// The response body is polled only when the consumer asks for the next event.
pub fn proxy_delta_stream_fn(
    transport: Arc<dyn ProxyTransport>,
    auth_token: String,
    proxy_url: String,
) -> DeltaStreamFn {
    callback(move |req| {
        let session = connect(&transport, &auth_token, &proxy_url, req);
        async move {
            let events = stream::unfold(session.await, |mut session| async move {
                let event = session.next_delta().await?;
                Some((event, session))
            });
            Ok(events.boxed())
        }
    })
}

fn connect(
    transport: &Arc<dyn ProxyTransport>,
    auth_token: &str,
    proxy_url: &str,
    req: Request,
) -> impl Future<Output = Session> + Send + use<> {
    let transport = Arc::clone(transport);
    let options = ProxyStreamOptions {
        auth_token: auth_token.to_owned(),
        proxy_url: proxy_url.to_owned(),
        signal: req.signal,
        options: req.options,
    };
    async move {
        let context = json!({ "messages": req.messages });
        let request = options.request_owned(req.model, context);
        Session::open(transport.as_ref(), request, options.signal).await
    }
}

const TRUNCATED: &str = "Connection closed by proxy server before the response completed";

struct Session {
    signal: CancellationToken,
    lines: Lines,
    message: Value,
    arguments: HashMap<usize, Arguments>,
    finished: bool,
}

impl Session {
    async fn open(
        transport: &dyn ProxyTransport,
        request: ProxyRequest,
        signal: CancellationToken,
    ) -> Self {
        let message = crate::deltas::envelope(&request.body["model"]);
        let send = async {
            let response = transport.send(request, signal.clone()).await?;
            if (200..300).contains(&response.status) {
                return Ok(response.body);
            }
            let mut detail = format!("{} {}", response.status, response.status_text);
            if let Ok(body) = response.body.try_concat().await
                && let Ok(data) = serde_json::from_slice::<Value>(&body)
                && let Some(error) = data["error"].as_str().filter(|s| !s.is_empty())
            {
                detail = error.to_owned();
            }
            Err(format!("Proxy error: {detail}"))
        };
        let body = tokio::select! {
            biased;
            _ = signal.cancelled() => stream::empty().boxed(),
            result = send => result.unwrap_or_else(|err| stream::iter([Err(err)]).boxed()),
        };
        Self {
            signal,
            message,
            arguments: HashMap::new(),
            finished: false,
            lines: Lines {
                body: body.fuse(),
                chunk: vec![],
                offset: 0,
                buffer: vec![],
            },
        }
    }

    async fn read_frame<T: DeserializeOwned>(&mut self) -> Result<T, String> {
        tokio::select! {
            biased;
            _ = self.signal.cancelled() => Err(ABORTED.into()),
            data = self.lines.next() => data,
        }
    }

    async fn next(&mut self) -> Option<(&'static str, Value)> {
        if self.finished {
            return None;
        }
        let event = loop {
            let raw = self.read_frame().await;
            match raw.and_then(|raw| self.process(raw)) {
                Ok(None) => continue,
                Ok(Some(event)) => break event,
                Err(error) => {
                    let reason = if self.signal.is_cancelled() {
                        "aborted"
                    } else {
                        "error"
                    };
                    self.message["stopReason"] = reason.into();
                    self.message["errorMessage"] = error.into();
                    break json!({ "type": "error", "reason": reason });
                }
            }
        };
        let field = match event["type"].as_str() {
            Some("done") => "message",
            Some("error") => "error",
            _ => "partial",
        };
        self.finished = field != "partial";
        Some((field, event))
    }

    fn process(&mut self, mut raw: Value) -> Result<Option<Value>, String> {
        use UpdateKind::{
            TextDelta, TextEnd, TextStart, ThinkingDelta, ThinkingEnd, ThinkingStart,
            ToolCallDelta, ToolCallEnd, ToolCallStart,
        };

        let kind = raw["type"].as_str().unwrap_or_default();
        let update = match kind {
            "start" => return Ok(Some(json!({ "type": "start" }))),
            "done" | "error" => {
                let event = json!({ "type": kind, "reason": raw["reason"] });
                self.message["stopReason"] = raw["reason"].take();
                self.message["usage"] = raw["usage"].take();
                for key in ["providerThinkingLevel", "errorMessage"] {
                    if let Some(value) = raw.get_mut(key) {
                        self.message[key] = value.take();
                    }
                }
                return Ok(Some(event));
            }
            _ => match UpdateKind::parse(kind) {
                Some(update) => update,
                None => return Ok(None),
            },
        };
        let label = match update {
            TextStart | TextDelta | TextEnd => "text",
            ThinkingStart | ThinkingDelta | ThinkingEnd => "thinking",
            ToolCallStart | ToolCallDelta | ToolCallEnd => "toolCall",
        };
        // Bound gaps before allocating a sparse array for an untrusted content index.
        let index = raw["contentIndex"]
            .as_u64()
            .filter(|i| *i < 65_536)
            .ok_or("Invalid proxy content index")? as usize;
        let blocks = self.message["content"].as_array_mut().unwrap();
        if matches!(update, TextStart | ThinkingStart | ToolCallStart) {
            if index >= blocks.len() {
                blocks.resize(index + 1, Value::Null);
            }
            self.arguments.remove(&index);
            blocks[index] = if update == ToolCallStart {
                self.arguments.insert(index, Arguments::default());
                json!({
                    "type": "toolCall",
                    "id": raw["id"],
                    "name": raw["toolName"],
                    "arguments": {}
                })
            } else {
                json!({ "type": label, (label): "" })
            };
            return Ok(Some(json!({ "type": kind, "contentIndex": index })));
        }
        let invalid = || format!("Received {kind} for non-{label} content");
        let Some(block) = blocks.get_mut(index).filter(|b| b["type"] == label) else {
            return if update == ToolCallEnd {
                Ok(None)
            } else {
                Err(invalid())
            };
        };
        if matches!(update, TextDelta | ThinkingDelta | ToolCallDelta) {
            let delta = raw["delta"].as_str().ok_or("Invalid proxy delta")?;
            if update == ToolCallDelta {
                self.arguments
                    .get_mut(&index)
                    .ok_or_else(invalid)?
                    .append(&mut block["arguments"], delta);
            } else if let Value::String(text) = &mut block[label] {
                text.push_str(delta);
            }
            // The three required fields already have their public event shape.
            // Keep the allocation and delta string, excluding any wire-only data.
            if let Some(fields) = raw.as_object_mut()
                && fields.len() > 3
            {
                fields.retain(|key, _| matches!(key.as_str(), "type" | "contentIndex" | "delta"));
            }
            return Ok(Some(raw));
        }
        let mut event = json!({ "type": kind, "contentIndex": index });
        if update == ToolCallEnd {
            if let Value::Object(fields) = raw["toolCall"].take() {
                block.as_object_mut().unwrap().extend(fields);
            }
            self.arguments.remove(&index);
            event["toolCall"] = block.clone();
        } else {
            if let Some(signature) = raw.get_mut("contentSignature") {
                let key = if update == TextEnd {
                    "textSignature"
                } else {
                    "thinkingSignature"
                };
                block[key] = signature.take();
            }
            event["content"] = block[label].clone();
        }
        Ok(Some(event))
    }
}

// The proxy omits "partial" on every frame, as well as the final message.
// Decode the wire format directly instead of constructing a JSON event map.
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Frame {
    Start,
    TextStart {
        content_index: usize,
    },
    TextDelta {
        content_index: usize,
        delta: String,
    },
    TextEnd {
        content_index: usize,
        content_signature: Option<Value>,
    },
    ThinkingStart {
        content_index: usize,
    },
    ThinkingDelta {
        content_index: usize,
        delta: String,
    },
    ThinkingEnd {
        content_index: usize,
        content_signature: Option<Value>,
    },
    #[serde(rename = "toolcall_start")]
    ToolCallStart {
        content_index: usize,
        id: String,
        tool_name: String,
    },
    #[serde(rename = "toolcall_delta")]
    ToolCallDelta {
        content_index: usize,
        delta: String,
    },
    #[serde(rename = "toolcall_end")]
    ToolCallEnd {
        content_index: usize,
        tool_call: Value,
    },
    Done(Terminal),
    Error(Terminal),
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Terminal {
    reason: StopReason,
    usage: Option<Value>,
    provider_thinking_level: Option<Value>,
    error_message: Option<String>,
}

impl Session {
    async fn next_delta(&mut self) -> Option<ProviderEvent> {
        use ProviderEvent as Event;
        if self.finished {
            return None;
        }
        let frame = loop {
            match self.read_frame::<Frame>().await {
                Ok(Frame::Unknown) => continue,
                Ok(frame) => break frame,
                Err(error) => {
                    let reason = if self.signal.is_cancelled() {
                        "aborted"
                    } else {
                        "error"
                    };
                    break Frame::Error(Terminal {
                        reason: reason.into(),
                        usage: None,
                        provider_thinking_level: None,
                        error_message: Some(error),
                    });
                }
            }
        };
        Some(match frame {
            Frame::Start => Event::Start {
                partial: self.message.take(),
            },
            Frame::TextStart { content_index } => Event::TextStart { content_index },
            Frame::TextDelta {
                content_index,
                delta,
            } => Event::TextDelta {
                content_index,
                delta,
            },
            Frame::TextEnd {
                content_index,
                content_signature,
            } => Event::TextEnd {
                content_index,
                content_signature,
            },
            Frame::ThinkingStart { content_index } => Event::ThinkingStart { content_index },
            Frame::ThinkingDelta {
                content_index,
                delta,
            } => Event::ThinkingDelta {
                content_index,
                delta,
            },
            Frame::ThinkingEnd {
                content_index,
                content_signature,
            } => Event::ThinkingEnd {
                content_index,
                content_signature,
            },
            Frame::ToolCallStart {
                content_index,
                id,
                tool_name,
            } => Event::ToolCallStart {
                content_index,
                id,
                tool_name,
            },
            Frame::ToolCallDelta {
                content_index,
                delta,
            } => Event::ToolCallDelta {
                content_index,
                delta,
            },
            Frame::ToolCallEnd {
                content_index,
                tool_call,
            } => Event::ToolCallEnd {
                content_index,
                tool_call,
            },
            Frame::Done(terminal) => self.terminal(terminal),
            Frame::Error(mut terminal) => {
                // A malformed reason must never turn a wire error into a tool request.
                if terminal.reason != StopReason::Aborted {
                    terminal.reason = StopReason::Error;
                }
                self.terminal(terminal)
            }
            Frame::Unknown => unreachable!("unknown frames are skipped above"),
        })
    }

    fn terminal(&mut self, terminal: Terminal) -> ProviderEvent {
        self.finished = true;
        let Terminal {
            reason,
            usage,
            provider_thinking_level,
            error_message,
        } = terminal;
        if self.message.is_null() {
            // Start transferred the initial metadata to the agent. Its accumulator
            // now owns all blocks, including any text received before an error.
            return ProviderEvent::Finish {
                reason,
                usage,
                provider_thinking_level,
                error_message,
            };
        }
        // A failed HTTP request or early cancellation may have no Start frame.
        let mut message = self.message.take();
        let failed = matches!(reason, StopReason::Error | StopReason::Aborted);
        message["stopReason"] = reason.as_str().into();
        if let Some(usage) = usage {
            message["usage"] = usage;
        }
        if let Some(level) = provider_thinking_level {
            message["providerThinkingLevel"] = level;
        }
        if let Some(error) = error_message {
            message["errorMessage"] = error.into();
        }
        if failed {
            ProviderEvent::Error { error: message }
        } else {
            ProviderEvent::Done { message }
        }
    }
}

// Split bytes before decoding UTF-8. Each chunk is scanned once, even for a long final line.
struct Lines {
    body: stream::Fuse<BoxStream<'static, Result<Vec<u8>, String>>>,
    chunk: Vec<u8>,
    offset: usize,
    buffer: Vec<u8>,
}

impl Lines {
    async fn next<T: DeserializeOwned>(&mut self) -> Result<T, String> {
        loop {
            let tail = &self.chunk[self.offset..];
            if let Some(end) = tail.iter().position(|&b| b == b'\n') {
                self.offset += end + 1;
                // A whole line in one chunk needs no staging allocation or copy.
                if self.buffer.is_empty() {
                    if let Some(value) = Self::decode(&tail[..end])? {
                        return Ok(value);
                    }
                    continue;
                }
                self.buffer.extend_from_slice(&tail[..end]);
            } else {
                self.buffer.extend_from_slice(tail);
                self.offset = self.chunk.len();
                if let Some(chunk) = self.body.next().await {
                    self.chunk = chunk?;
                    self.offset = 0;
                    continue;
                }
                if self.buffer.is_empty() {
                    return Err(TRUNCATED.into());
                }
            }
            let decoded = Self::decode(&self.buffer)?;
            self.buffer.clear();
            if let Some(value) = decoded {
                return Ok(value);
            }
        }
    }

    fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<Option<T>, String> {
        let line = String::from_utf8_lossy(bytes);
        line.trim_start_matches('\u{feff}')
            .strip_prefix("data: ")
            .map(str::trim)
            .filter(|data| !data.is_empty())
            .map(serde_json::from_str)
            .transpose()
            .map_err(|error| error.to_string())
    }
}
