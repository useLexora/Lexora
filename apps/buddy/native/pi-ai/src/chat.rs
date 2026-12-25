//! Chat Completions. Provider call indexes are not content indexes. Interleaved
//! calls retain independent buffers; text and thinking each keep one block.
mod input;
mod wire;
use crate::{Output, ProviderEvent as Event, Request, StopReason, tool_arguments};
pub(crate) use input::request;
use serde_json::{Value, json};
use std::collections::HashMap;
use wire::{CallDelta, Chunk, Delta};

#[derive(Default)]
struct Call {
    stream_index: Option<usize>,
    id: String,
    name: String,
    raw: String,
    custom: bool,
}

enum Block {
    Text,
    Thinking,
    Tool(Call),
}

#[derive(Default)]
pub(crate) struct Decoder {
    model: String,
    router: bool,
    opencode: bool,
    optional_reason: bool,
    saw_id: bool,
    saw_model: bool,
    visible: bool,
    finish: Option<String>,
    native: Option<String>,
    blocks: Vec<Block>,
    text: Option<usize>,
    thinking: Option<usize>,
    field: Option<&'static str>,
    details: Vec<Value>,
    opaque: Option<String>,
    by_index: HashMap<usize, usize>,
    by_id: HashMap<String, usize>,
}

impl Decoder {
    pub fn new(req: &Request) -> Self {
        let model = &req.model;
        Self {
            model: model["id"].as_str().unwrap_or_default().to_owned(),
            router: model["provider"] == "openrouter"
                || model["baseUrl"]
                    .as_str()
                    .is_some_and(|s| s.contains("openrouter.ai")),
            opencode: model["provider"] == "opencode-go",
            optional_reason: model["compat"]["supportsFinishReason"] == false,
            ..Default::default()
        }
    }

    fn start_thinking(&mut self, out: &mut Output) -> usize {
        *self.thinking.get_or_insert_with(|| {
            let content_index = self.blocks.len();
            self.blocks.push(Block::Thinking);
            out.emit(Event::ThinkingStart { content_index });
            content_index
        })
    }

    fn detail(&mut self, mut d: Value, out: &mut Output) {
        if !d.is_object()
            || (!d["id"].is_null() && !d["id"].is_string())
            || d.get("index").is_some_and(|i| !i.is_number())
            || d.get("format").is_some_and(|i| !i.is_string())
        {
            return;
        }
        let key = match d["type"].as_str() {
            Some("reasoning.text") => {
                if d["text"].is_null() && d["signature"].as_str().is_some_and(|s| !s.is_empty()) {
                    d["text"] = "".into();
                }
                "text"
            }
            Some("reasoning.summary") => "summary",
            Some("reasoning.encrypted") => "data",
            _ => return,
        };
        let Some(fragment) = d[key].as_str() else {
            return;
        };
        self.start_thinking(out);
        if key != "data"
            && let Some(last) = self.details.last_mut()
            && last["type"] == d["type"]
            && (last["index"].is_null() || d["index"].is_null() || last["index"] == d["index"])
        {
            if let Value::String(s) = &mut last[key] {
                s.push_str(fragment);
            }
            for k in ["id", "index", "format", "signature"] {
                if last[k].is_null() && !d[k].is_null() {
                    last[k] = d[k].take();
                }
            }
        } else {
            self.details.push(d);
        }
    }

    fn call(&mut self, part: CallDelta, out: &mut Output) -> Result<(), String> {
        let id = part.id.unwrap_or_default();
        let (name, argument, custom) = match (part.function, part.custom) {
            (Some(f), _) => (f.name, f.arguments, false),
            (_, Some(c)) => (c.name, c.input, true),
            _ => (None, None, false),
        };
        let name = name.unwrap_or_default();
        let indexed = part.index.and_then(|i| self.by_index.get(&i).copied());
        // An ID can link an unindexed fragment to its first explicit index.
        // Distinct explicit indexes must stay separate even on malformed input:
        // Output validates the complete batch before any tool is dispatched.
        let existing = indexed.or_else(|| {
            self.by_id.get(&id).copied().filter(|&n| {
                part.index.is_none()
                    || matches!(&self.blocks[n], Block::Tool(call) if call.stream_index.is_none())
            })
        });
        let content_index = if let Some(n) = existing {
            n
        } else {
            let content_index = self.blocks.len();
            self.blocks.push(Block::Tool(Call::default()));
            out.emit(Event::ToolCallStart {
                content_index,
                id: id.clone(),
                tool_name: name.clone(),
            });
            content_index
        };
        if let Some(i) = part.index {
            self.by_index.insert(i, content_index);
        }
        let Block::Tool(call) = &mut self.blocks[content_index] else {
            unreachable!()
        };
        call.stream_index = part.index.or(call.stream_index);
        if !id.is_empty() {
            if !call.id.is_empty() && call.id != id {
                return Err("Conflicting tool call IDs".into());
            }
            self.by_id.insert(id.clone(), content_index);
            call.id = id;
        }
        if call.name.is_empty() {
            call.name = name;
        }
        let mut delta = argument.unwrap_or_default();
        if custom {
            let encoded = serde_json::to_string(&delta).map_err(|e| e.to_string())?;
            let prefix = if call.custom { "" } else { "{\"input\":\"" };
            delta = format!("{}{}", prefix, &encoded[1..encoded.len() - 1]);
            call.custom = true;
        }
        if call.raw.len().saturating_add(delta.len()) > 16 * 1024 * 1024 {
            return Err("Tool arguments exceed 16 MiB".into());
        }
        call.raw.push_str(&delta);
        out.emit(Event::ToolCallDelta {
            content_index,
            delta,
        });
        Ok(())
    }

    fn delta(&mut self, d: Delta, out: &mut Output) -> Result<(), String> {
        let fields = [
            ("reasoning_content", d.reasoning_content),
            ("reasoning", d.reasoning),
            ("reasoning_text", d.reasoning_text),
        ];
        if let Some((field, delta)) = fields
            .into_iter()
            .find_map(|(k, v)| v.filter(|s| !s.is_empty()).map(|v| (k, v)))
        {
            let content_index = self.start_thinking(out);
            self.field = Some(if self.opencode && field == "reasoning" {
                "reasoning_content"
            } else {
                field
            });
            out.emit(Event::ThinkingDelta {
                content_index,
                delta,
            });
        }
        if let Some(opaque) = d.reasoning_opaque.filter(|s| !s.is_empty()) {
            self.start_thinking(out);
            self.opaque = Some(opaque);
        }
        for detail in d.reasoning_details.into_iter().flatten() {
            self.detail(detail, out);
        }
        if let Some(delta) = d.content.filter(|s| !s.is_empty()) {
            self.visible |= !delta.trim().is_empty();
            let content_index = *self.text.get_or_insert_with(|| {
                let content_index = self.blocks.len();
                self.blocks.push(Block::Text);
                out.emit(Event::TextStart { content_index });
                content_index
            });
            out.emit(Event::TextDelta {
                content_index,
                delta,
            });
        }
        for part in d.tool_calls.into_iter().flatten() {
            self.call(part, out)?;
        }
        Ok(())
    }

    pub fn push(&mut self, data: &str, out: &mut Output) -> Result<(), String> {
        if data == "[DONE]" {
            if out.diagnostics_only {
                out.callbacks.push_back(json!({ "done": true }));
            }
            return self.end(true, out);
        }
        let chunk: Chunk = serde_json::from_str(data).map_err(|e| e.to_string())?;
        if let Some(error) = chunk.error {
            return Err(error["message"]
                .as_str()
                .unwrap_or("Chat provider returned an error")
                .into());
        }
        if !self.saw_id
            && let Some(id) = chunk.id.filter(|s| !s.is_empty())
        {
            out.meta("responseId", id);
            self.saw_id = true;
        }
        if !self.saw_model
            && let Some(m) = chunk.model.filter(|s| !s.is_empty() && s != &self.model)
        {
            out.meta("responseModel", m);
            self.saw_model = true;
        }
        let choice = chunk.choices.and_then(|v| v.into_iter().next());
        let Some(choice) = choice else {
            if let Some(u) = chunk.usage {
                u.apply(out, self.router);
            }
            return Ok(());
        };
        if let Some(u) = chunk.usage.or(choice.usage) {
            u.apply(out, self.router);
        }
        if self.router
            && let Some(native) = choice.native_finish_reason.filter(|n| !n.is_empty())
        {
            self.native = Some(native);
        }
        if let Some(reason) = choice.finish_reason.filter(|s| !s.is_empty()) {
            self.finish = Some(reason);
        }
        if let Some(d) = choice.delta {
            self.delta(d, out)?;
        }
        Ok(())
    }

    fn signature(&mut self) -> Option<Value> {
        if !self.details.is_empty() {
            return Some(Value::String(
                Value::Array(std::mem::take(&mut self.details)).to_string(),
            ));
        }
        if let Some(opaque) = self.opaque.take() {
            let mut v = json!({});
            if let Some(key) = self.field {
                v["field"] = key.into();
            }
            v["reasoning_opaque"] = opaque.into();
            return Some(Value::String(v.to_string()));
        }
        self.field.map(Value::from)
    }

    fn end(&mut self, done: bool, out: &mut Output) -> Result<(), String> {
        let tools = self.blocks.iter().any(|b| matches!(b, Block::Tool(_)));
        for (content_index, block) in std::mem::take(&mut self.blocks).into_iter().enumerate() {
            let event = match block {
                Block::Text => Event::TextEnd {
                    content_index,
                    content_signature: None,
                },
                Block::Thinking => Event::ThinkingEnd {
                    content_index,
                    content_signature: self.signature(),
                },
                Block::Tool(mut call) => {
                    if call.custom {
                        call.raw.push_str("\"}");
                        out.emit(Event::ToolCallDelta {
                            content_index,
                            delta: "\"}".into(),
                        });
                    }
                    let mut tool_call = json!({
                        "type": "toolCall",
                        "id": call.id,
                        "name": call.name
                    });
                    tool_call["arguments"] = match tool_arguments(&call.raw) {
                        Ok(value) => value,
                        Err(e) => {
                            tool_call["argumentsError"] = e.into();
                            json!({})
                        }
                    };
                    out.emit(Event::ToolCallEnd {
                        content_index,
                        tool_call,
                    });
                    continue;
                }
            };
            out.emit(event);
        }
        let Some(raw) = self.finish.take() else {
            if self.optional_reason {
                out.finish(if tools {
                    StopReason::ToolUse
                } else {
                    StopReason::Stop
                });
                return Ok(());
            }
            if done && self.visible && !tools {
                out.meta(
                    "diagnostics",
                    json!([{
                        "type": "model.stream.completion_inferred",
                        "timestamp": lexora_agent_core::now_ms()
                    }]),
                );
                out.finish(StopReason::Stop);
                return Ok(());
            }
            return Err("Stream ended without finish_reason".into());
        };
        let native = self.native.as_deref().filter(|n| *n != raw);
        out.meta(
            "rawStopReason",
            native
                .map(|n| format!("{raw}.{n}"))
                .unwrap_or_else(|| raw.clone()),
        );
        let reason = match raw.as_str() {
            "stop" | "end" => StopReason::Stop,
            "length" => StopReason::Length,
            "tool_calls" | "function_call" => StopReason::ToolUse,
            _ => {
                return Err(format!(
                    "Provider finish_reason: {raw}{}",
                    native
                        .map(|n| format!(" (native_finish_reason: {n})"))
                        .unwrap_or_default()
                ));
            }
        };
        if reason == StopReason::Stop
            && !self.visible
            && !tools
            && native.is_some_and(|s| s.eq_ignore_ascii_case("MALFORMED_RESPONSE"))
        {
            return Err(
                "OpenRouter returned an empty response (native_finish_reason: MALFORMED_RESPONSE)"
                    .into(),
            );
        }
        out.finish(reason);
        Ok(())
    }

    pub fn eof(&mut self, out: &mut Output) -> Result<(), String> {
        self.end(false, out)
    }
}
