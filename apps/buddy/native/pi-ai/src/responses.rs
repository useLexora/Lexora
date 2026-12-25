//! OpenAI, Azure and Codex share the Responses item protocol over SSE.
//! Slots track identity, not copies of growing text. Only tool calls need a
//! raw argument buffer, to validate the authoritative text before dispatch.
mod history;
mod input;
mod updates;
mod wire;

use crate::Output;
pub(crate) use input::request;
use lexora_agent_core::{ProviderEvent as Event, Request, StopReason, now_ms};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use wire::{Change, Frame, Item, Terminal};

#[derive(PartialEq, Eq, Clone, Copy)]
enum Api {
    Public,
    Codex,
    Azure,
}

impl Api {
    fn of(req: &Request) -> Self {
        match req.model["api"].as_str() {
            Some("openai-codex-responses") => Self::Codex,
            Some("azure-openai-responses") => Self::Azure,
            _ => Self::Public,
        }
    }
}

pub(crate) struct Decoder {
    api: Api,
    tier: Option<String>,
    priority_multiplier: f64,
    effort: Option<String>,
    next: usize,
    slots: HashMap<Option<usize>, Slot>,
    unsigned: HashMap<String, (usize, Value)>,
    custom_keys: HashMap<String, String>,
    call_ids: HashSet<String>,
}

struct Slot {
    index: usize,
    id: String,
    kind: Kind,
}

enum Kind {
    Message,
    Reasoning,
    Call(Box<Call>),
}

struct Call {
    name: String,
    call_id: String,
    namespace: Option<String>,
    raw: String,
    custom_key: Option<String>,
    closed: bool,
}

impl Call {
    fn push(
        &mut self,
        part: String,
        close: bool,
        index: usize,
        out: &mut Output,
    ) -> Result<(), String> {
        let delta = if let Some(key) = &self.custom_key {
            if self.closed {
                if close && part == self.raw {
                    return Ok(());
                }
                return Err("Custom input changed after it was closed".into());
            }
            let fragment = if close {
                part.strip_prefix(&self.raw)
                    .ok_or("Custom input changed non-monotonically")?
            } else {
                &part
            };
            if fragment.is_empty() && !close {
                return Ok(());
            }
            // Encode each new fragment, never the accumulated prefix.
            let mut json = String::new();
            if self.raw.is_empty() {
                json.push('{');
                json.push_str(&Value::String(key.clone()).to_string());
                json.push_str(":\"");
            }
            self.raw.push_str(fragment);
            let escaped = serde_json::to_string(fragment).map_err(|e| e.to_string())?;
            json.push_str(&escaped[1..escaped.len() - 1]);
            if close {
                json.push_str("\"}");
                self.closed = true;
            }
            json
        } else if close {
            let missing = part.strip_prefix(&self.raw).unwrap_or_default().to_owned();
            self.raw = part;
            missing
        } else {
            self.raw.push_str(&part);
            part
        };
        if !delta.is_empty() {
            out.emit(Event::ToolCallDelta {
                content_index: index,
                delta,
            });
        }
        Ok(())
    }

    fn finish(
        mut self,
        slot_id: String,
        index: usize,
        item: Item,
        out: &mut Output,
    ) -> Result<(), String> {
        let (id, name, call_id, namespace, final_input) = match item {
            Item::FunctionCall {
                id,
                name,
                call_id,
                namespace,
                arguments,
            } if self.custom_key.is_none() => (id, name, call_id, namespace, arguments),
            Item::CustomToolCall {
                id,
                name,
                call_id,
                namespace,
                input,
            } if self.custom_key.is_some() => (id, name, call_id, namespace, input),
            _ => return Err("Tool call changed type".into()),
        };
        if self.name != name || self.call_id != call_id || slot_id != id {
            return Err("Tool call identity changed before completion".into());
        }
        let mut call = json!({ "type": "toolCall", "name": name, "id": format!("{call_id}|{id}") });
        if let Some(ns) = namespace.or(self.namespace.take()) {
            call["namespace"] = ns.into();
        }
        if self.custom_key.is_some() {
            self.push(
                final_input.unwrap_or_else(|| self.raw.clone()),
                true,
                index,
                out,
            )?;
            let key = self.custom_key.take().expect("custom call key");
            call["arguments"][key] = Value::String(self.raw);
        } else {
            if let Some(raw) = final_input.filter(|s| !s.is_empty()) {
                self.raw = raw;
            }
            call["arguments"] = match crate::tool_arguments(&self.raw) {
                Ok(args) => args,
                Err(error) => {
                    call["argumentsError"] =
                        format!("{error}\n\nReceived arguments:\n{}", self.raw).into();
                    json!({})
                }
            };
        }
        out.emit(Event::ToolCallEnd {
            content_index: index,
            tool_call: call,
        });
        Ok(())
    }
}

impl Decoder {
    pub(crate) fn new(req: &Request) -> Self {
        Self {
            api: Api::of(req),
            tier: req.options["serviceTier"].as_str().map(str::to_owned),
            priority_multiplier: if req.model["id"] == "gpt-5.5" {
                2.5
            } else {
                2.0
            },
            effort: input::update_effort(req).map(str::to_owned),
            next: 0,
            slots: HashMap::new(),
            unsigned: HashMap::new(),
            custom_keys: input::custom_keys(req),
            call_ids: HashSet::new(),
        }
    }

    fn add(
        &mut self,
        key: Option<usize>,
        item: &Item,
        initial: bool,
        out: &mut Output,
    ) -> Result<(), String> {
        let index = self.next;
        if index >= 65_536 {
            return Err("Too many Responses blocks".into());
        }
        if self.slots.contains_key(&key) {
            return Err("Ambiguous or duplicate Responses output_index".into());
        }
        let (id, kind) = match item {
            Item::Message { id, .. } => {
                out.emit(Event::TextStart {
                    content_index: index,
                });
                (id, Kind::Message)
            }
            Item::Reasoning { id, .. } => {
                out.emit(Event::ThinkingStart {
                    content_index: index,
                });
                (id, Kind::Reasoning)
            }
            Item::FunctionCall {
                id,
                call_id,
                name,
                namespace,
                arguments: arg,
            }
            | Item::CustomToolCall {
                id,
                call_id,
                name,
                namespace,
                input: arg,
            } => {
                if id.trim().is_empty() || name.trim().is_empty() || call_id.trim().is_empty() {
                    return Err("Incomplete tool identity".into());
                }
                if id.contains('|') || call_id.contains('|') {
                    return Err("Invalid Responses tool call identifier".into());
                }
                // Lexora matches results by call_id. A fresh item id cannot
                // make two calls with the same call_id unambiguous.
                if !self.call_ids.insert(call_id.clone()) {
                    return Err("Duplicate Responses tool call_id".into());
                }
                let custom_key = matches!(item, Item::CustomToolCall { .. }).then(|| {
                    self.custom_keys
                        .get(name)
                        .cloned()
                        .unwrap_or_else(|| "input".into())
                });
                let mut call = Call {
                    name: name.clone(),
                    call_id: call_id.clone(),
                    namespace: namespace.clone(),
                    custom_key,
                    raw: String::new(),
                    closed: false,
                };
                out.emit(Event::ToolCallStart {
                    content_index: index,
                    id: format!("{call_id}|{id}"),
                    tool_name: name.clone(),
                });
                if initial && let Some(arg) = arg {
                    call.push(arg.clone(), false, index, out)?;
                }
                (id, Kind::Call(Box::new(call)))
            }
            Item::Unknown => return Ok(()),
        };
        self.next += 1;
        self.slots.insert(
            key,
            Slot {
                index,
                id: id.clone(),
                kind,
            },
        );
        Ok(())
    }

    fn slot(&mut self, key: Option<usize>, id: Option<&str>) -> Result<&mut Slot, String> {
        let slot = self
            .slots
            .get_mut(&key)
            .ok_or("Responses delta without a matching open item")?;
        if id.is_some_and(|id| id != slot.id) {
            return Err("Responses delta has mismatched item_id".into());
        }
        Ok(slot)
    }

    fn change(
        &mut self,
        change: Change,
        custom: bool,
        close: bool,
        out: &mut Output,
    ) -> Result<(), String> {
        let slot = self.slot(change.output_index, change.item_id.as_deref())?;
        let Kind::Call(call) = &mut slot.kind else {
            return Err("Expected an open Responses tool call".into());
        };
        if call.custom_key.is_some() != custom {
            return Err("Unexpected Responses tool input type".into());
        }
        call.push(change.delta, close, slot.index, out)
    }

    fn text(&mut self, change: Change, thinking: bool, out: &mut Output) -> Result<(), String> {
        let slot = self.slot(change.output_index, change.item_id.as_deref())?;
        let content_index = slot.index;
        let delta = change.delta;
        out.emit(match (&slot.kind, thinking) {
            (Kind::Message, false) => Event::TextDelta {
                content_index,
                delta,
            },
            (Kind::Reasoning, true) => Event::ThinkingDelta {
                content_index,
                delta,
            },
            _ => return Err("Unexpected Responses delta type".into()),
        });
        Ok(())
    }

    fn done(&mut self, key: Option<usize>, item: Item, out: &mut Output) -> Result<(), String> {
        if matches!(item, Item::Unknown) {
            return Ok(());
        }
        if !self.slots.contains_key(&key) {
            self.add(key, &item, false, out)?;
        }
        let slot = self.slots.remove(&key).ok_or("Missing Responses item")?;
        let content_index = slot.index;
        match (slot.kind, item) {
            (Kind::Message, Item::Message { id, phase, content }) if slot.id == id => {
                let mut signature = json!({ "v": 1, "id": id });
                if let Some(phase) = phase {
                    signature["phase"] = phase.into();
                }
                let content_signature = Some(Value::String(signature.to_string()));
                // A Responses server can correct streamed text in output_item.done.
                if let Some(parts) = content {
                    let content = parts
                        .into_iter()
                        .filter_map(|p| p.text.or(p.refusal))
                        .collect();
                    out.emit(Event::TextFinal {
                        content_index,
                        content,
                        content_signature,
                    });
                } else {
                    out.emit(Event::TextEnd {
                        content_index,
                        content_signature,
                    });
                }
            }
            (Kind::Reasoning, Item::Reasoning { id, fields }) if slot.id == id => {
                let mut item = json!({ "type": "reasoning", "id": id });
                item.as_object_mut()
                    .expect("reasoning object")
                    .extend(fields);
                let content = ["summary", "content"]
                    .into_iter()
                    .filter_map(|k| item[k].as_array())
                    .map(|parts| {
                        parts
                            .iter()
                            .filter_map(|part| part["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n\n")
                    })
                    .find(|t| !t.is_empty());
                let content_signature = Some(Value::String(item.to_string()));
                if let Some(content) = content {
                    out.emit(Event::ThinkingFinal {
                        content_index,
                        content,
                        content_signature,
                    });
                } else {
                    out.emit(Event::ThinkingEnd {
                        content_index,
                        content_signature,
                    });
                }
                if item["encrypted_content"].as_str().is_none_or(str::is_empty) {
                    self.unsigned.insert(id, (content_index, item));
                }
            }
            (Kind::Call(call), item) => call.finish(slot.id, content_index, item, out)?,
            _ => return Err("Responses item changed identity or type".into()),
        }
        Ok(())
    }

    fn terminal(
        &mut self,
        t: Terminal,
        default_status: &str,
        out: &mut Output,
    ) -> Result<(), String> {
        if let Some(id) = t.id {
            out.meta("responseId", id);
        }
        if self.api == Api::Codex
            && let Some(end) = t.end_turn
        {
            out.meta("endTurn", end);
        }
        if let Some(level) = self.effort.take() {
            out.meta("providerThinkingLevel", level);
        }
        // Azure sometimes supplies encrypted reasoning only on response.completed.
        for item in t.output.into_iter().flatten() {
            if item.kind.as_deref() == Some("reasoning")
                && let Some(id) = item.id
                && let Some(enc) = item.encrypted_content.filter(|s| !s.is_empty())
                && let Some((content_index, mut original)) = self.unsigned.remove(&id)
            {
                original["encrypted_content"] = enc.into();
                out.emit(Event::BlockSignature {
                    content_index,
                    signature: Value::String(original.to_string()),
                });
            }
        }
        if let Value::Array(changes) = t.input_transformations {
            let removals: Vec<_> = changes
                .into_iter()
                .filter(|v| {
                    v["type"] == "reasoning"
                        && v["action"] == "removed"
                        && v["reason"] != "turn_boundary"
                })
                .map(|mut value| {
                    if let Some(map) = value.as_object_mut() {
                        map.retain(|k, _| {
                            matches!(k.as_str(), "type" | "id" | "action" | "reason")
                        });
                    }
                    value
                })
                .collect();
            if !removals.is_empty() {
                out.meta(
                    "diagnostics",
                    json!([{
                        "type": "openai_input_transformations",
                        "timestamp": now_ms(),
                        "details": { "transformations": removals }
                    }]),
                );
            }
        }
        if let Some(usage) = t.usage {
            let details = usage.input_tokens_details.unwrap_or_default();
            let read = details.cached_tokens;
            let write = details.cache_write_tokens;
            out.usage(
                usage
                    .input_tokens
                    .saturating_sub(read)
                    .saturating_sub(write),
                usage.output_tokens,
                read,
                write,
            );
            out.reasoning(
                usage
                    .output_tokens_details
                    .unwrap_or_default()
                    .reasoning_tokens,
            );
            if let Some(tokens) = usage.total_tokens {
                out.total(tokens);
            }
        }
        let tier = match (self.api, t.service_tier.as_deref()) {
            (Api::Azure, _) => None,
            (Api::Codex, Some("default")) | (_, None) => self.tier.as_deref(),
            (_, s) => s,
        };
        out.multiplier(match tier {
            Some("flex") => 0.5,
            Some("priority") => self.priority_multiplier,
            Some("fast") if self.api == Api::Public => self.priority_multiplier,
            _ => 1.0,
        });
        let status = t.status.as_deref().unwrap_or(default_status);
        let detail = t
            .incomplete_details
            .and_then(|d| d.reason)
            .filter(|s| !s.is_empty());
        out.meta(
            "rawStopReason",
            detail
                .as_ref()
                .map_or_else(|| status.to_owned(), |d| format!("{status}.{d}")),
        );
        if default_status == "failed" || matches!(status, "failed" | "cancelled") {
            let (code, message) = t.error.map(|e| (e.code, e.message)).unwrap_or_default();
            return Err(provider_error(code, message.or(detail)));
        }
        if default_status == "incomplete" || status == "incomplete" {
            if detail.as_deref() != Some("max_output_tokens") {
                return Err(detail
                    .map(|d| format!("Response incomplete: {d}"))
                    .unwrap_or_else(|| "Response incomplete without a provider reason".into()));
            }
            out.finish(StopReason::Length);
        } else {
            if !matches!(status, "completed" | "in_progress" | "queued") {
                return Err(format!("Unhandled stop reason: {status}"));
            }
            if let Some(call) = self.slots.values().find_map(|s| match &s.kind {
                Kind::Call(c) => Some(c),
                _ => None,
            }) {
                return Err(format!(
                    "OpenAI Responses stream completed with an unfinished tool call: {} ({})",
                    call.name, call.call_id
                ));
            }
            if !self.slots.is_empty() {
                return Err("Incomplete Responses output item".into());
            }
            out.finish(if self.call_ids.is_empty() {
                StopReason::Stop
            } else {
                StopReason::ToolUse
            });
        }
        Ok(())
    }

    pub(crate) fn push(&mut self, data: &str, out: &mut Output) -> Result<(), String> {
        if data == "[DONE]" {
            return self.eof(out);
        }
        match serde_json::from_str::<Frame>(data)
            .map_err(|e| format!("Invalid Responses frame: {e}"))?
        {
            Frame::Created { response } => {
                if let Some(id) = response.id {
                    out.meta("responseId", id);
                }
            }
            Frame::Added { output_index, item } => self.add(output_index, &item, true, out)?,
            Frame::Done { output_index, item } => self.done(output_index, item, out)?,
            Frame::Text(change) => self.text(change, false, out)?,
            Frame::Thinking(change) => self.text(change, true, out)?,
            Frame::Paragraph {
                output_index,
                item_id,
            } => self.text(
                Change {
                    output_index,
                    item_id,
                    delta: "\n\n".into(),
                },
                true,
                out,
            )?,
            Frame::Arguments(change) => self.change(change, false, false, out)?,
            Frame::ArgumentsDone {
                output_index,
                item_id,
                arguments,
            } => self.change(
                Change {
                    output_index,
                    item_id,
                    delta: arguments,
                },
                false,
                true,
                out,
            )?,
            Frame::Custom(change) => self.change(change, true, false, out)?,
            Frame::CustomDone {
                output_index,
                item_id,
                input,
            } => self.change(
                Change {
                    output_index,
                    item_id,
                    delta: input,
                },
                true,
                true,
                out,
            )?,
            Frame::Completed { response } => self.terminal(*response, "completed", out)?,
            Frame::Incomplete { response } => self.terminal(*response, "incomplete", out)?,
            Frame::Failed { response } => self.terminal(*response, "failed", out)?,
            Frame::Error {
                code,
                message,
                error,
            } => {
                let (nested_code, nested_message) =
                    error.map(|e| (e.code, e.message)).unwrap_or_default();
                return Err(provider_error(
                    code.or(nested_code),
                    message.or(nested_message),
                ));
            }
            Frame::Unknown => {}
        }
        Ok(())
    }

    pub(crate) fn eof(&mut self, _: &mut Output) -> Result<(), String> {
        Err("OpenAI Responses stream ended before a terminal response event".into())
    }
}

fn provider_error(code: Option<String>, message: Option<String>) -> String {
    let code = code.as_deref().unwrap_or("unknown");
    let mut detail = format!("{code}: {}", message.as_deref().unwrap_or("no message"));
    if detail.contains("subscription_sharing_usage_limit_exceeded") {
        detail.push_str("\nCheck your ChatGPT usage: https://chatgpt.com/settings/usage");
    }
    detail
}
