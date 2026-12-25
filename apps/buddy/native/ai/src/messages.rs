//! Pi's /messages protocol has authoritative final text and server usage.
//! It is distinct from the agent's /api/stream proxy format.
use crate::{HttpRequest, Output, ProviderEvent as Event, Request, StopReason, api_key};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) fn request(req: &Request) -> Result<HttpRequest, String> {
    let base = req.model["baseUrl"]
        .as_str()
        .ok_or("Missing pi-messages baseUrl")?
        .trim_end_matches('/');
    let key = api_key(req).ok_or("No API key provided for pi-messages")?;
    let mut options = json!({});
    for key in [
        "temperature",
        "maxTokens",
        "reasoning",
        "cacheRetention",
        "sessionId",
        "toolChoice",
    ] {
        if let Some(v) = req.options.get(key) {
            options[key] = v.clone();
        }
    }
    let query = if req.options["debug"] == true {
        "?debug=1"
    } else {
        ""
    };
    let mut http = HttpRequest::new(
        format!("{base}/messages{query}"),
        json!({
            "model": req.model["id"],
            "context": { "messages": req.messages },
            "options": options
        }),
    );
    http.headers
        .insert("authorization".into(), format!("Bearer {key}"));
    Ok(http)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct End {
    reason: StopReason,
    usage: Option<Value>,
    response_id: Option<String>,
    response_model: Option<String>,
    provider_thinking_level: Option<Value>,
    error_message: Option<String>,
    rewrite: Option<Value>,
}

fn content_index<'de, D: serde::Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    usize::deserialize(d).map_err(|e| {
        serde::de::Error::custom(format_args!(
            "Invalid contentIndex in pi-messages event: {e}"
        ))
    })
}

pub(crate) fn response_failure(req: &Request, status: u16, error: String) -> Output {
    let now = lexora_agent_core::now_ms();
    let mut out = Output::new(req);
    // Retain structured routing information without logging a signed URL,
    // request headers, or an arbitrary upstream response body.
    out.meta(
        "diagnostics",
        json!([{
            "type": "pi_messages_response_failure",
            "timestamp": now,
            "details": {
                "version": 1,
                "provider": req.model["provider"],
                "model": req.model["id"],
                "status": status,
                "timestampMs": now
            }
        }]),
    );
    out.fail(error);
    out
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Wire {
    Start,
    TextStart {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
    },
    TextDelta {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
        delta: String,
    },
    TextEnd {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
        content: String,
        content_signature: Option<Value>,
    },
    ThinkingStart {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
    },
    ThinkingDelta {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
        delta: String,
    },
    ThinkingEnd {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
        content: String,
        content_signature: Option<Value>,
        redacted: Option<bool>,
    },
    #[serde(rename = "toolcall_start")]
    ToolStart {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
        id: String,
        tool_name: String,
    },
    #[serde(rename = "toolcall_delta")]
    ToolDelta {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
        delta: String,
    },
    #[serde(rename = "toolcall_end")]
    ToolEnd {
        #[serde(deserialize_with = "content_index")]
        content_index: usize,
        tool_call: Value,
    },
    Done(End),
    Error(End),
}

pub(crate) struct Decoder {
    blocks: usize,
    started: bool,
}

impl Decoder {
    pub fn new(_: &Request) -> Self {
        Self {
            blocks: 0,
            started: false,
        }
    }

    fn check(&mut self, i: usize, start: bool) -> Result<(), String> {
        if (start && i != self.blocks) || (!start && i >= self.blocks) || i >= 65536 {
            return Err(format!("Invalid contentIndex {i} in pi-messages event"));
        }
        self.blocks += usize::from(start);
        Ok(())
    }

    pub fn push(&mut self, data: &str, out: &mut Output) -> Result<(), String> {
        use Wire::*;
        if data == "[DONE]" || data == "null" {
            return Ok(());
        }
        let frame: Wire = serde_json::from_str(data).map_err(|e| e.to_string())?;
        if !self.started && !matches!(frame, Start | Error(_) | Done(_)) {
            return Err("Missing pi-messages start".into());
        }
        let failed = matches!(frame, Error(_));
        let event = match frame {
            Start => {
                if self.started {
                    return Err("Duplicate pi-messages start".into());
                }
                self.started = true;
                return Ok(());
            }
            TextStart { content_index } => {
                self.check(content_index, true)?;
                Event::TextStart { content_index }
            }
            TextDelta {
                content_index,
                delta,
            } => {
                self.check(content_index, false)?;
                Event::TextDelta {
                    content_index,
                    delta,
                }
            }
            TextEnd {
                content_index,
                content,
                content_signature,
            } => {
                self.check(content_index, false)?;
                Event::TextFinal {
                    content_index,
                    content,
                    content_signature,
                }
            }
            ThinkingStart { content_index } => {
                self.check(content_index, true)?;
                Event::ThinkingStart { content_index }
            }
            ThinkingDelta {
                content_index,
                delta,
            } => {
                self.check(content_index, false)?;
                Event::ThinkingDelta {
                    content_index,
                    delta,
                }
            }
            ThinkingEnd {
                content_index,
                content,
                content_signature,
                redacted,
            } => {
                self.check(content_index, false)?;
                if let Some(value) = redacted {
                    out.emit(Event::BlockMeta {
                        content_index,
                        key: "redacted".into(),
                        value: value.into(),
                    });
                }
                Event::ThinkingFinal {
                    content_index,
                    content,
                    content_signature,
                }
            }
            ToolStart {
                content_index,
                id,
                tool_name,
            } => {
                self.check(content_index, true)?;
                Event::ToolCallStart {
                    content_index,
                    id,
                    tool_name,
                }
            }
            ToolDelta {
                content_index,
                delta,
            } => {
                self.check(content_index, false)?;
                Event::ToolCallDelta {
                    content_index,
                    delta,
                }
            }
            ToolEnd {
                content_index,
                tool_call,
            } => {
                self.check(content_index, false)?;
                Event::ToolCallEnd {
                    content_index,
                    tool_call,
                }
            }
            Done(end) | Error(end) => {
                out.wire_usage = end.usage;
                if let Some(id) = end.response_id {
                    out.meta("responseId", id);
                }
                if let Some(model) = end.response_model {
                    out.meta("responseModel", model);
                }
                if let Some(level) = end.provider_thinking_level {
                    out.meta("providerThinkingLevel", level);
                }
                if let Some(rewrite) = end.rewrite {
                    out.meta(
                        "diagnostics",
                        json!([{
                            "type": "pi_messages_rewrite",
                            "timestamp": lexora_agent_core::now_ms(),
                            "details": rewrite
                        }]),
                    );
                }
                if end.reason == StopReason::Aborted {
                    out.terminal(StopReason::Aborted, end.error_message);
                } else if failed || end.reason == StopReason::Error {
                    out.fail(
                        end.error_message
                            .unwrap_or_else(|| "pi-messages request failed".into()),
                    );
                } else {
                    out.finish(end.reason);
                }
                return Ok(());
            }
        };
        out.emit(event);
        Ok(())
    }

    pub fn eof(&mut self, _: &mut Output) -> Result<(), String> {
        Err("pi-messages stream ended without a terminal event".into())
    }
}
