//! Borrowed lifecycle events. Convert to owned JSON only at a wire boundary.
use crate::{Delta, Message, Sink, StreamingMessage};
use serde_json::{Value, json};
use std::future::Future;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateKind {
    TextStart,
    TextDelta,
    TextEnd,
    ThinkingStart,
    ThinkingDelta,
    ThinkingEnd,
    ToolCallStart,
    ToolCallDelta,
    ToolCallEnd,
}

impl UpdateKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TextStart => "text_start",
            Self::TextDelta => "text_delta",
            Self::TextEnd => "text_end",
            Self::ThinkingStart => "thinking_start",
            Self::ThinkingDelta => "thinking_delta",
            Self::ThinkingEnd => "thinking_end",
            Self::ToolCallStart => "toolcall_start",
            Self::ToolCallDelta => "toolcall_delta",
            Self::ToolCallEnd => "toolcall_end",
        }
    }

    pub(crate) fn parse(kind: &str) -> Option<Self> {
        Some(match kind {
            "text_start" => Self::TextStart,
            "text_delta" => Self::TextDelta,
            "text_end" => Self::TextEnd,
            "thinking_start" => Self::ThinkingStart,
            "thinking_delta" => Self::ThinkingDelta,
            "thinking_end" => Self::ThinkingEnd,
            "toolcall_start" => Self::ToolCallStart,
            "toolcall_delta" => Self::ToolCallDelta,
            "toolcall_end" => Self::ToolCallEnd,
            _ => return None,
        })
    }
}

/// Message references stay valid throughout the callback, including across awaits.
/// Clone a Message to retain an immutable snapshot beyond the callback.
#[derive(Debug, Copy, Clone)]
pub enum AgentEvent<'a> {
    AgentStart,
    TurnStart,
    MessageStart(&'a Message),
    MessageUpdate {
        message: &'a Message,
        kind: UpdateKind,
        event: &'a Value,
    },
    /// Native provider update. Snapshot the live preview only when it is needed.
    MessageDelta {
        partial: &'a StreamingMessage,
        content_index: usize,
        delta: Delta<'a>,
    },
    MessageEnd(&'a Message),
    ToolExecutionStart {
        call: &'a Value,
    },
    ToolExecutionUpdate {
        call: &'a Value,
        partial: &'a Value,
    },
    ToolExecutionEnd {
        call: &'a Value,
        result: &'a Value,
        is_error: bool,
        duration_ms: Option<u64>,
    },
    TurnEnd {
        message: &'a Message,
        tool_results: &'a [Message],
    },
    AgentEnd(&'a [Message]),
}

impl AgentEvent<'_> {
    /// Encode the complete pi event, including both partial references on the wire.
    pub fn to_json(self) -> Value {
        match self {
            Self::AgentStart => json!({ "type": "agent_start" }),
            Self::TurnStart => json!({ "type": "turn_start" }),
            Self::MessageStart(message) => json!({ "type": "message_start", "message": message }),
            Self::MessageEnd(message) => json!({ "type": "message_end", "message": message }),
            Self::MessageDelta {
                partial,
                content_index,
                delta,
            } => delta.wire(partial, content_index),
            Self::MessageUpdate { message, event, .. } => {
                json!({
                    "type": "message_update",
                    "message": message,
                    "assistantMessageEvent": event
                })
            }
            Self::ToolExecutionStart { call } => {
                json!({
                    "type": "tool_execution_start",
                    "toolCallId": call["id"],
                    "toolName": call["name"],
                    "args": call["arguments"]
                })
            }
            Self::ToolExecutionUpdate { call, partial } => {
                json!({
                    "type": "tool_execution_update",
                    "toolCallId": call["id"],
                    "toolName": call["name"],
                    "args": call["arguments"],
                    "partialResult": partial
                })
            }
            Self::ToolExecutionEnd {
                call,
                result,
                is_error,
                duration_ms,
            } => {
                let mut value = json!({
                    "type": "tool_execution_end",
                    "toolCallId": call["id"],
                    "toolName": call["name"],
                    "isError": is_error,
                    "result": result
                });
                if let Some(ms) = duration_ms {
                    value["durationMs"] = ms.into();
                }
                value
            }
            Self::TurnEnd {
                message,
                tool_results,
            } => json!({ "type": "turn_end", "message": message, "toolResults": tool_results }),
            Self::AgentEnd(messages) => json!({ "type": "agent_end", "messages": messages }),
        }
    }
}

/// Static dispatch permits a borrowing async implementation without a boxed future per event.
pub trait EventSink: Send + Sync {
    fn emit(&self, event: AgentEvent<'_>) -> impl Future<Output = Result<(), String>> + Send;
}

impl EventSink for Sink {
    async fn emit(&self, event: AgentEvent<'_>) -> Result<(), String> {
        self(event.to_json()).await
    }
}

#[derive(Clone, Copy)]
pub struct SyncSink<F>(F);

/// Adapt a synchronous listener to EventSink without allocating on each call.
pub fn sync_sink<F>(listener: F) -> SyncSink<F>
where
    F: Fn(AgentEvent<'_>) -> Result<(), String> + Send + Sync,
{
    SyncSink(listener)
}

impl<F> EventSink for SyncSink<F>
where
    F: Fn(AgentEvent<'_>) -> Result<(), String> + Send + Sync,
{
    async fn emit(&self, event: AgentEvent<'_>) -> Result<(), String> {
        (self.0)(event)
    }
}
