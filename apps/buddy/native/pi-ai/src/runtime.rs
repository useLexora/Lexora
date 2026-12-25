use crate::{
    Api, HttpResponse, Output, ProviderEvent, Request, StopReason, Transport, anthropic, bedrock,
    build_request, chat, google, messages, mistral, protocol, responses, sse::SseDecoder,
};
use bytes::{Buf, Bytes};
use futures::{
    StreamExt,
    stream::{self, BoxStream},
};
use lexora_agent_core::{DeltaStreamFn, callback, collect_provider_message};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::{Instant, timeout_at};

enum Decoder {
    Chat(chat::Decoder),
    Responses(responses::Decoder),
    Anthropic(anthropic::Decoder),
    Google(google::Decoder),
    Mistral(mistral::Decoder),
    Bedrock(bedrock::Decoder),
    Messages(messages::Decoder),
}

impl Decoder {
    fn new(req: &Request) -> Result<Self, String> {
        Ok(match protocol(req)? {
            Api::OpenaiCompletions => Self::Chat(chat::Decoder::new(req)),
            Api::OpenaiResponses | Api::OpenaiCodexResponses | Api::AzureOpenaiResponses => {
                Self::Responses(responses::Decoder::new(req))
            }
            Api::GoogleGenerativeAi | Api::GoogleVertex => Self::Google(google::Decoder::new(req)),
            Api::AnthropicMessages => Self::Anthropic(anthropic::Decoder::new(req)),
            Api::MistralConversations => Self::Mistral(mistral::Decoder::new(req)),
            Api::BedrockConverseStream => Self::Bedrock(bedrock::Decoder::new(req)),
            Api::PiMessages => Self::Messages(messages::Decoder::new(req)),
        })
    }

    fn eof(&mut self, out: &mut Output) -> Result<(), String> {
        match self {
            Self::Chat(d) => d.eof(out),
            Self::Responses(d) => d.eof(out),
            Self::Anthropic(d) => d.eof(out),
            Self::Google(d) => d.eof(out),
            Self::Mistral(d) => d.eof(out),
            Self::Bedrock(d) => d.eof(out),
            Self::Messages(d) => d.eof(out),
        }
    }

    fn step(
        &mut self,
        sse: &mut SseDecoder,
        input: &mut &[u8],
        eof: bool,
        out: &mut Output,
    ) -> Result<(), String> {
        if let Self::Bedrock(d) = self {
            if eof {
                return Ok(());
            }
            let (piece, rest) = input.split_at(input.len().min(8192));
            *input = rest;
            return d.push(piece, out);
        }
        let Some(frame) = sse.next(input, eof, false)? else {
            return Ok(());
        };
        let data = frame.data.trim();
        if data.is_empty() || data == "null" {
            return Ok(());
        }
        // Raw provider callbacks are opt-in. Ordinary deltas never pass through Value.
        if out.wants_raw() && data != "[DONE]" {
            out.raw(serde_json::from_str(data).map_err(|e| e.to_string())?);
        }
        match self {
            Self::Chat(d) => d.push(data, out),
            Self::Responses(d) => d.push(data, out),
            Self::Anthropic(d) => d.push(data, out),
            Self::Google(d) => d.push(data, out),
            Self::Mistral(d) => d.push(data, out),
            Self::Messages(d) => d.push(data, out),
            Self::Bedrock(_) => unreachable!(),
        }
    }
}

struct Pump {
    decoder: Decoder,
    sse: SseDecoder,
    out: Output,
}

impl Pump {
    fn new(req: &Request) -> Result<Self, String> {
        Ok(Self {
            decoder: Decoder::new(req)?,
            sse: SseDecoder::default(),
            out: Output::new(req),
        })
    }

    fn step(&mut self, input: &mut &[u8], eof: bool) {
        if let Err(e) = self.decoder.step(&mut self.sse, input, eof, &mut self.out) {
            self.out.fail(e);
        }
        // SSE may deliver a final unterminated line on EOF. Providers that
        // finalize from a finish reason need EOF *after* consuming that line.
        if eof
            && !self.out.is_finished()
            && let Err(e) = self.decoder.eof(&mut self.out)
        {
            self.out.fail(e);
        }
    }
}

/// Offline protocol conformance helper. The live path does not collect frames.
/// Hooks are run by [stream()], not by this synchronous fixture decoder.
pub fn decode_bytes(
    req: &Request,
    chunks: impl IntoIterator<Item = impl AsRef<[u8]>>,
) -> Vec<ProviderEvent> {
    let mut pump = match Pump::new(req) {
        Ok(p) => p,
        Err(error) => {
            let mut out = Output::new(req);
            out.fail(error);
            return out.events.into();
        }
    };
    for chunk in chunks {
        let mut bytes = chunk.as_ref();
        while !bytes.is_empty() && !pump.out.is_finished() {
            if req.signal.is_cancelled() {
                pump.out
                    .terminal(StopReason::Aborted, Some("Request aborted".into()));
                break;
            }
            pump.step(&mut bytes, false);
        }
        if pump.out.is_finished() {
            break;
        }
    }
    if !pump.out.is_finished() && req.signal.is_cancelled() {
        pump.out
            .terminal(StopReason::Aborted, Some("Request aborted".into()));
    }
    if !pump.out.is_finished() {
        pump.step(&mut &[][..], true);
    }
    if !pump.out.is_finished() {
        pump.out.fail("Missing terminal provider event");
    }
    pump.out.events.into()
}

fn timeout(req: &Request) -> Duration {
    Duration::from_millis(
        req.options["progressTimeoutMs"]
            .as_u64()
            .unwrap_or(300_000)
            .clamp(1, 86_400_000),
    )
}

struct Session {
    pump: Pump,
    req: Request,
    chunk: Bytes,
    body: BoxStream<'static, Result<Bytes, String>>,
    at_eof: bool,
    deadline: Instant,
    idle: Duration,
}

impl Session {
    async fn next(&mut self) -> Option<ProviderEvent> {
        loop {
            let out = &mut self.pump.out;
            if self.req.signal.is_cancelled() && !out.is_finished() {
                out.interrupt(StopReason::Aborted, "Request aborted".into());
            }
            while let Some(raw) = out.callbacks.pop_front() {
                if let Some(hook) = &self.req.on_provider_stream_event {
                    let result = tokio::select! {
                        biased;
                        _ = self.req.signal.cancelled() => Err("Request aborted".into()),
                        value = hook((raw, self.req.model.clone())) => value,
                    };
                    if let Err(error) = result {
                        out.interrupt(
                            if self.req.signal.is_cancelled() {
                                StopReason::Aborted
                            } else {
                                StopReason::Error
                            },
                            error,
                        );
                        break;
                    }
                }
            }
            if let Some(event) = out.events.pop_front() {
                return Some(event);
            }
            if out.is_finished() {
                return None;
            }
            if Instant::now() >= self.deadline {
                out.fail("Model stream timeout: no model progress");
                continue;
            }
            if self.at_eof || !self.chunk.is_empty() {
                let progress = out.progress;
                let mut bytes = self.chunk.as_ref();
                self.pump.step(&mut bytes, self.at_eof);
                self.chunk.advance(self.chunk.len() - bytes.len());
                if self.pump.out.progress != progress {
                    self.deadline = Instant::now() + self.idle;
                }
                continue;
            }
            let item = tokio::select! {
                biased;
                _ = self.req.signal.cancelled() => continue,
                read = timeout_at(self.deadline, self.body.next()) => read,
            };
            match item {
                Ok(Some(Ok(chunk))) if chunk.is_empty() => tokio::task::yield_now().await,
                Ok(Some(Ok(chunk))) => self.chunk = chunk,
                Ok(Some(Err(e))) => self.pump.out.fail(e),
                Ok(None) => self.at_eof = true,
                Err(_) => self
                    .pump
                    .out
                    .fail("Model stream timeout: no model progress"),
            }
        }
    }
}

async fn failed_request(mut response: HttpResponse) -> String {
    let mut sample = Vec::<u8>::new();
    while let Some(Ok(chunk)) = response.body.next().await {
        if chunk.is_empty() {
            tokio::task::yield_now().await;
            continue;
        }
        sample.extend_from_slice(&chunk[..chunk.len().min(8192 - sample.len())]);
        if sample.len() == 8192 {
            break;
        }
    }
    let body = serde_json::from_slice::<Value>(&sample).unwrap_or_default();
    let detail = body["error"]["message"]
        .as_str()
        .or_else(|| body["message"].as_str())
        .or_else(|| body["error"].as_str())
        .unwrap_or("Model request failed");
    let code = body["error"]["code"]
        .as_str()
        .map(|s| format!(" ({s})"))
        .unwrap_or_default();
    format!("HTTP {}: {detail}{code}", response.status)
}

fn retry_after_ms(response: &HttpResponse) -> Option<u64> {
    let parse = |name: &str, scale: f64| {
        let n = response.headers.get(name)?.trim().parse::<f64>().ok()?;
        n.is_finite().then(|| (n * scale).ceil() as u64)
    };
    parse("retry-after-ms", 1.).or_else(|| parse("retry-after", 1000.))
}

enum Opened {
    Ready(HttpResponse),
    Failed { status: u16, error: String },
}

// Retry only before receiving a successful response. A streamed request that
// already has a body is never replayed, even when its first frame is malformed.
async fn open(transport: &dyn Transport, req: &Request) -> Result<Opened, String> {
    let mut http = build_request(req)?;
    if let Some(hook) = &req.on_payload {
        let replacement = hook((http.body.clone(), req.model.clone())).await?;
        if !replacement.is_null() {
            if !replacement.is_object() {
                return Err("Expected object from payload hook".into());
            }
            http.body = replacement;
        }
    }
    if matches!(
        protocol(req)?,
        Api::OpenaiCompletions
            | Api::OpenaiResponses
            | Api::OpenaiCodexResponses
            | Api::AzureOpenaiResponses
            | Api::AnthropicMessages
            | Api::MistralConversations
    ) {
        http.body["stream"] = true.into();
    }
    let retries = req.options["maxRetries"].as_u64().unwrap_or(0).min(8);
    let max_delay = req.options["maxRetryDelayMs"].as_u64().unwrap_or(60_000);
    let mut original = Some(http);
    for attempt in 0..=retries {
        let send = if attempt == retries {
            original.take()
        } else {
            original.clone()
        }
        .expect("final attempt consumes the original request");
        let response = transport.post(send, req.signal.clone()).await;
        if req.signal.is_cancelled() {
            return Err("Request aborted".into());
        }
        let response = response?;
        if let Some(hook) = &req.on_response {
            hook((
                json!({ "status": response.status, "headers": response.headers }),
                req.model.clone(),
            ))
            .await?;
        }
        let status = response.status;
        if (200..300).contains(&status) {
            return Ok(Opened::Ready(response));
        }
        let blocked = req.options["noRetryStatuses"]
            .as_array()
            .is_some_and(|codes| codes.iter().any(|v| v == status));
        let retry = match response.headers.get("x-should-retry").map(String::as_str) {
            Some("true") => true,
            Some("false") => false,
            _ => matches!(response.status, 408 | 409 | 429 | 500..=599),
        };
        let server_delay = retry_after_ms(&response);
        let error = failed_request(response).await;
        if !retry || blocked || attempt == retries || error.to_ascii_lowercase().contains("quota") {
            return Ok(Opened::Failed { status, error });
        }
        if let Some(delay) = server_delay
            && max_delay > 0
            && delay > max_delay
        {
            let error = format!(
                "Server requested {}s retry delay (max: {}s). {error}",
                delay.div_ceil(1000),
                max_delay.div_ceil(1000)
            );
            return Ok(Opened::Failed { status, error });
        }
        let delay = server_delay.unwrap_or_else(|| (500 << attempt).min(8000));
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    unreachable!()
}

/// Open a single provider stream. Cancellation also interrupts connection and
/// pre-stream retry waits. No detached producer task is spawned.
pub async fn stream(
    transport: &dyn Transport,
    req: Request,
) -> Result<BoxStream<'static, ProviderEvent>, String> {
    let idle = timeout(&req);
    let response = tokio::select! {
        biased;
        _ = req.signal.cancelled() => return Err("Request aborted".into()),
        result = tokio::time::timeout(idle, open(transport, &req)) =>
            result.map_err(|_| "Model request timed out before streaming")??,
    };
    let response = match response {
        Opened::Ready(response) => response,
        Opened::Failed { status, error } if protocol(&req)? == Api::PiMessages => {
            let out = messages::response_failure(&req, status, error);
            return Ok(stream::iter(out.events).boxed());
        }
        Opened::Failed { error, .. } => return Err(error),
    };
    let pump = Pump::new(&req)?;
    let session = Session {
        pump,
        req,
        chunk: Bytes::new(),
        body: response.body,
        at_eof: false,
        deadline: Instant::now() + idle,
        idle,
    };
    Ok(stream::unfold(session, |mut state| async move {
        let event = state.next().await?;
        Some((event, state))
    })
    .boxed())
}

pub fn provider(transport: Arc<dyn Transport>) -> DeltaStreamFn {
    callback(move |req: Request| {
        let transport = transport.clone();
        async move { stream(&*transport, req).await }
    })
}

pub async fn complete(transport: &dyn Transport, req: Request) -> Result<Value, String> {
    let signal = req.signal.clone();
    let model = req.model.clone();
    let events = stream(transport, req).await?;
    collect_provider_message(events, &model, &signal).await
}
