//! Native provider input. A provider sends each fragment once, without rebuilding partial messages.
use crate::{
    AgentEvent, Callback, EventSink, Message, Request, StopReason, UpdateKind,
    arguments::Arguments, now_ms,
};
use futures::{StreamExt, stream::BoxStream};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

pub type DeltaStreamFn = Callback<Request, BoxStream<'static, ProviderEvent>>;

/// Start supplies the initial assistant envelope. Finish seals the accumulated content.
/// Providers that already have an authoritative complete response may use Done or Error.
#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ProviderEvent {
    Start {
        partial: Value,
    },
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
    /// Authoritative end frames may correct streamed text or include encrypted reasoning.
    TextFinal {
        content_index: usize,
        content: String,
        content_signature: Option<Value>,
    },
    ThinkingFinal {
        content_index: usize,
        content: String,
        content_signature: Option<Value>,
    },
    /// Metadata updates do not create extra user-visible content events.
    Metadata {
        key: String,
        value: Value,
    },
    BlockSignature {
        content_index: usize,
        signature: Value,
    },
    BlockMeta {
        content_index: usize,
        key: String,
        value: Value,
    },
    Finish {
        reason: StopReason,
        usage: Option<Value>,
        provider_thinking_level: Option<Value>,
        error_message: Option<String>,
    },
    Done {
        message: Value,
    },
    Error {
        error: Value,
    },
}

impl ProviderEvent {
    /// Start an empty assistant message with the request's model and zero usage.
    pub fn start(model: &Value) -> Self {
        Self::Start {
            partial: envelope(model),
        }
    }

    /// Complete a successful turn using the accumulated blocks.
    pub fn finish(reason: StopReason) -> Self {
        Self::Finish {
            reason,
            usage: None,
            provider_thinking_level: None,
            error_message: None,
        }
    }
}

/// A borrowed update. Text and thinking end events carry no repeated prefix.
/// For full content, inspect the relevant block in StreamingMessage::snapshot().
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Delta<'a> {
    TextStart,
    TextDelta(&'a str),
    TextEnd,
    ThinkingStart,
    ThinkingDelta(&'a str),
    ThinkingEnd,
    ToolCallStart { id: &'a str, name: &'a str },
    ToolCallDelta(&'a str),
    ToolCallEnd,
}

impl Delta<'_> {
    pub fn kind(self) -> UpdateKind {
        match self {
            Self::TextStart => UpdateKind::TextStart,
            Self::TextDelta(_) => UpdateKind::TextDelta,
            Self::TextEnd => UpdateKind::TextEnd,
            Self::ThinkingStart => UpdateKind::ThinkingStart,
            Self::ThinkingDelta(_) => UpdateKind::ThinkingDelta,
            Self::ThinkingEnd => UpdateKind::ThinkingEnd,
            Self::ToolCallStart { .. } => UpdateKind::ToolCallStart,
            Self::ToolCallDelta(_) => UpdateKind::ToolCallDelta,
            Self::ToolCallEnd => UpdateKind::ToolCallEnd,
        }
    }

    pub(crate) fn wire(self, partial: &StreamingMessage, index: usize) -> Value {
        let snapshot = partial.snapshot();
        let message = snapshot.as_value();
        let block = &message["content"][index];
        let mut event = json!({ "type": self.kind().as_str(), "contentIndex": index });
        match self {
            Self::TextDelta(delta) | Self::ThinkingDelta(delta) | Self::ToolCallDelta(delta) => {
                event["delta"] = delta.into();
            }
            Self::TextEnd => event["content"] = block["text"].clone(),
            Self::ThinkingEnd => event["content"] = block["thinking"].clone(),
            Self::ToolCallEnd => event["toolCall"] = block.clone(),
            _ => {}
        }
        event["partial"] = message.clone();
        let mut wire = json!({ "type": "message_update" });
        wire["message"] = message.clone();
        wire["assistantMessageEvent"] = event;
        wire
    }
}

/// A live preview shared between the stream and Agent. Only retained snapshots
/// trigger copy-on-write. No lock is held during a callback or across an await.
#[derive(Clone, Debug)]
pub struct StreamingMessage(Arc<Mutex<Message>>);

impl StreamingMessage {
    pub fn snapshot(&self) -> Message {
        self.0.lock().expect("stream state poisoned").clone()
    }

    fn into_value(self) -> Value {
        match Arc::try_unwrap(self.0) {
            Ok(message) => message
                .into_inner()
                .expect("stream state poisoned")
                .into_value(),
            Err(shared) => shared
                .lock()
                .expect("stream state poisoned")
                .as_value()
                .clone(),
        }
    }
}

enum OpenBlock {
    Text,
    Thinking,
    Tool(Box<Arguments>),
}

struct Accumulator {
    partial: StreamingMessage,
    open: Vec<Option<OpenBlock>>,
}

impl Accumulator {
    fn new(value: Value) -> Result<Self, String> {
        if !valid_envelope(&value) {
            return Err("Expected an assistant envelope with a content array".into());
        }
        Ok(Self {
            partial: StreamingMessage(Arc::new(Mutex::new(Message::from(value)))),
            open: Vec::new(),
        })
    }

    fn metadata(&mut self, event: ProviderEvent) -> Result<(), String> {
        let mut guard = self.partial.0.lock().expect("stream state poisoned");
        let message = guard.native_mut();
        let (index, key, value) = match event {
            ProviderEvent::Metadata { key, value } => {
                if matches!(
                    key.as_str(),
                    "role" | "content" | "stopReason" | "api" | "provider" | "model"
                ) {
                    return Err("Invalid message metadata key".into());
                }
                message[key] = value;
                return Ok(());
            }
            ProviderEvent::BlockSignature {
                content_index,
                signature,
            } => {
                let key = match message["content"][content_index]["type"].as_str() {
                    Some("thinking") => "thinkingSignature",
                    Some("text") => "textSignature",
                    Some("toolCall") => "thoughtSignature",
                    _ => return Err("Signature for unknown content block".into()),
                };
                (content_index, key.to_owned(), signature)
            }
            ProviderEvent::BlockMeta {
                content_index,
                key,
                value,
            } => (content_index, key, value),
            _ => return Err("Expected provider metadata".into()),
        };
        if matches!(
            key.as_str(),
            "type" | "text" | "thinking" | "arguments" | "name" | "id"
        ) {
            return Err("Invalid block metadata key".into());
        }
        let block = message["content"]
            .get_mut(index)
            .and_then(Value::as_object_mut)
            .ok_or("Metadata for unknown content block")?;
        block.insert(key, value);
        Ok(())
    }

    fn apply<'a>(&mut self, event: &'a mut ProviderEvent) -> Result<(usize, Delta<'a>), String> {
        use ProviderEvent as P;
        // Borrow fragments for observers. Move the potentially large final tool
        // arguments and signatures directly into their destination blocks.
        let mut final_content = None;
        let (index, delta, end) = match event {
            P::TextFinal {
                content_index,
                content,
                content_signature,
            } => {
                final_content = Some(std::mem::take(content));
                (*content_index, Delta::TextEnd, content_signature.take())
            }
            P::ThinkingFinal {
                content_index,
                content,
                content_signature,
            } => {
                final_content = Some(std::mem::take(content));
                (*content_index, Delta::ThinkingEnd, content_signature.take())
            }
            P::TextStart { content_index } => (*content_index, Delta::TextStart, None),
            P::TextDelta {
                content_index,
                delta,
            } => (*content_index, Delta::TextDelta(delta), None),
            P::TextEnd {
                content_index,
                content_signature,
            } => (*content_index, Delta::TextEnd, content_signature.take()),
            P::ThinkingStart { content_index } => (*content_index, Delta::ThinkingStart, None),
            P::ThinkingDelta {
                content_index,
                delta,
            } => (*content_index, Delta::ThinkingDelta(delta), None),
            P::ThinkingEnd {
                content_index,
                content_signature,
            } => (*content_index, Delta::ThinkingEnd, content_signature.take()),
            P::ToolCallStart {
                content_index,
                id,
                tool_name,
            } => (
                *content_index,
                Delta::ToolCallStart {
                    id,
                    name: tool_name,
                },
                None,
            ),
            P::ToolCallDelta {
                content_index,
                delta,
            } => (*content_index, Delta::ToolCallDelta(delta), None),
            P::ToolCallEnd {
                content_index,
                tool_call,
            } => (*content_index, Delta::ToolCallEnd, Some(tool_call.take())),
            _ => return Err("Expected a content update".into()),
        };
        if index >= 65_536 {
            return Err("Invalid content index".into());
        }
        let mut message = self.partial.0.lock().expect("stream state poisoned");
        let blocks = message.content_mut();
        let start = match delta {
            Delta::TextStart => Some((OpenBlock::Text, json!({ "type": "text", "text": "" }))),
            Delta::ThinkingStart => Some((
                OpenBlock::Thinking,
                json!({ "type": "thinking", "thinking": "" }),
            )),
            Delta::ToolCallStart { id, name } => Some((
                OpenBlock::Tool(Box::default()),
                json!({ "type": "toolCall", "id": id, "name": name, "arguments": {} }),
            )),
            _ => None,
        };
        if let Some((state, block)) = start {
            if index >= blocks.len() {
                blocks.resize(index + 1, Value::Null);
            }
            if !blocks[index].is_null() {
                return Err(format!("Content block {index} already exists"));
            }
            blocks[index] = block;
            if index >= self.open.len() {
                self.open.resize_with(index + 1, || None);
            }
            self.open[index] = Some(state);
            return Ok((index, delta));
        }
        let invalid = || format!("Unexpected {} for block {index}", delta.kind().as_str());
        let block = blocks.get_mut(index).ok_or_else(invalid)?;
        let slot = self.open.get_mut(index).ok_or_else(invalid)?;
        match (slot.as_mut(), delta) {
            (Some(OpenBlock::Text), Delta::TextDelta(s)) => {
                let Value::String(text) = &mut block["text"] else {
                    return Err(invalid());
                };
                text.push_str(s);
            }
            (Some(OpenBlock::Thinking), Delta::ThinkingDelta(s)) => {
                let Value::String(text) = &mut block["thinking"] else {
                    return Err(invalid());
                };
                text.push_str(s);
            }
            (Some(OpenBlock::Tool(args)), Delta::ToolCallDelta(s)) => {
                args.append(&mut block["arguments"], s);
            }
            (Some(OpenBlock::Text), Delta::TextEnd)
            | (Some(OpenBlock::Thinking), Delta::ThinkingEnd) => {
                if let Some(content) = final_content {
                    let key = if delta == Delta::TextEnd {
                        "text"
                    } else {
                        "thinking"
                    };
                    block[key] = Value::String(content);
                }
                if let Some(sig) = end {
                    let key = if delta == Delta::TextEnd {
                        "textSignature"
                    } else {
                        "thinkingSignature"
                    };
                    block[key] = sig;
                }
                *slot = None;
            }
            (Some(OpenBlock::Tool(_)), Delta::ToolCallEnd) => {
                let Some(Value::Object(fields)) = end else {
                    return Err("Missing final tool call".into());
                };
                if !fields.get("arguments").is_some_and(Value::is_object)
                    || fields.get("type").is_some_and(|v| v != "toolCall")
                    || ["id", "name"]
                        .iter()
                        .any(|&key| fields.get(key).is_some_and(|v| !v.is_string()))
                {
                    return Err("Invalid final tool call".into());
                }
                block.as_object_mut().ok_or_else(invalid)?.extend(fields);
                *slot = None;
            }
            _ => return Err(invalid()),
        }
        Ok((index, delta))
    }
}

pub(crate) fn envelope(model: &Value) -> Value {
    json!({
        "role": "assistant",
        "stopReason": "pending",
        "content": [],
        "api": model["api"],
        "provider": model["provider"],
        "model": model["id"],
        "usage": {
            "input": 0,
            "output": 0,
            "cacheRead": 0,
            "cacheWrite": 0,
            "totalTokens": 0,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
        },
        "timestamp": now_ms(),
    })
}

pub(crate) fn interrupted(
    model: &Value,
    partial: Option<Value>,
    reason: StopReason,
    error: String,
) -> (bool, Value) {
    let started = partial.is_some();
    let mut message = partial
        .filter(valid_envelope)
        .unwrap_or_else(|| envelope(model));
    // Never persist sparse-array placeholders in a transcript that will be replayed.
    if let Some(blocks) = message["content"].as_array_mut() {
        blocks.retain(Value::is_object);
    }
    message["stopReason"] = reason.as_str().into();
    message["errorMessage"] = error.into();
    (started, message)
}

fn valid_envelope(value: &Value) -> bool {
    value["role"] == "assistant" && value["content"].is_array()
}

fn success(reason: StopReason) -> bool {
    matches!(
        reason,
        StopReason::Stop | StopReason::ToolUse | StopReason::Length | StopReason::Deferred
    )
}

fn has_holes(message: &Value) -> bool {
    message["content"]
        .as_array()
        .is_none_or(|blocks| blocks.iter().any(|b| !b.is_object()))
}

pub(crate) const ABORTED: &str = "Request aborted by user";

/// Consume in order. Polling the provider again requires the previous consumer
/// to finish, including any asynchronous work it does for backpressure.
pub(crate) async fn consume(
    mut stream: BoxStream<'static, ProviderEvent>,
    emit: &impl EventSink,
    signal: &CancellationToken,
    model: &Value,
) -> Result<(bool, Value), String> {
    let mut state: Option<Accumulator> = None;
    let cancelled = signal.cancelled();
    tokio::pin!(cancelled);
    // Provider protocol failures close the same assistant message. A consumer
    // failure still propagates to the caller and stops further delivery.
    let (reason, error) = loop {
        let next = tokio::select! {
            biased;
            _ = &mut cancelled => break (StopReason::Aborted, ABORTED.into()),
            event = stream.next() => event,
        };
        let Some(event) = next else {
            break (
                StopReason::Error,
                "Delta stream ended without a terminal event".into(),
            );
        };
        match event {
            ProviderEvent::Start { partial } => {
                if state.is_some() {
                    break (StopReason::Error, "Duplicate start event".into());
                }
                let active = match Accumulator::new(partial) {
                    Ok(active) => active,
                    Err(error) => break (StopReason::Error, error),
                };
                let snapshot = active.partial.snapshot();
                emit.emit(AgentEvent::MessageStart(&snapshot)).await?;
                state = Some(active);
            }
            ProviderEvent::Done { message } => {
                if !valid_envelope(&message)
                    || has_holes(&message)
                    || !message["stopReason"]
                        .as_str()
                        .is_some_and(|r| success(r.into()))
                {
                    break (
                        StopReason::Error,
                        "Invalid terminal assistant message".into(),
                    );
                }
                return Ok((state.is_some(), message));
            }
            ProviderEvent::Error { mut error } => {
                if !valid_envelope(&error) {
                    break (StopReason::Error, "Invalid provider error".into());
                }
                if error["stopReason"] != "aborted" {
                    error["stopReason"] = "error".into();
                }
                return Ok((state.is_some(), error));
            }
            ProviderEvent::Finish {
                reason,
                usage,
                provider_thinking_level,
                error_message,
            } => {
                let Some(active) = state else {
                    break (StopReason::Error, "Finish before stream start".into());
                };
                let mut message = active.partial.into_value();
                if matches!(reason, StopReason::Pending | StopReason::Other) {
                    return Ok(interrupted(
                        model,
                        Some(message),
                        StopReason::Error,
                        "Invalid terminal reason".into(),
                    ));
                }
                if success(reason)
                    && (has_holes(&message)
                        || (reason != StopReason::Length
                            && active.open.iter().any(Option::is_some)))
                {
                    return Ok(interrupted(
                        model,
                        Some(message),
                        StopReason::Error,
                        "Incomplete content blocks at end of stream".into(),
                    ));
                }
                if !success(reason)
                    && let Some(blocks) = message["content"].as_array_mut()
                {
                    blocks.retain(Value::is_object);
                }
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
                return Ok((true, message));
            }
            meta @ (ProviderEvent::Metadata { .. }
            | ProviderEvent::BlockMeta { .. }
            | ProviderEvent::BlockSignature { .. }) => {
                let Some(active) = state.as_mut() else {
                    break (StopReason::Error, "Metadata before stream start".into());
                };
                if let Err(error) = active.metadata(meta) {
                    break (StopReason::Error, error);
                }
            }
            mut update => {
                let Some(active) = state.as_mut() else {
                    break (
                        StopReason::Error,
                        "Content update before stream start".into(),
                    );
                };
                let (content_index, delta) = match active.apply(&mut update) {
                    Ok(update) => update,
                    Err(error) => break (StopReason::Error, error),
                };
                emit.emit(AgentEvent::MessageDelta {
                    partial: &active.partial,
                    content_index,
                    delta,
                })
                .await?;
            }
        }
    };
    Ok(interrupted(
        model,
        state.map(|a| a.partial.into_value()),
        reason,
        error,
    ))
}

/// Materialize one provider reply without dispatching tools or running a turn.
/// Uses the same accumulator, cancellation and terminal validation as the agent.
pub async fn collect_provider_message(
    events: BoxStream<'static, ProviderEvent>,
    model: &Value,
    signal: &CancellationToken,
) -> Result<Value, String> {
    let (_, message) = consume(events, &crate::sync_sink(|_| Ok(())), signal, model).await?;
    Ok(message)
}
