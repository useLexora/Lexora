//! Rust controls turn scheduling, validation, tool batching and lifecycle order.
//! The host owns live extension objects, permissions and the durable journal.
mod turn;
use crate::{Peer, Reply};
use lexora_agent_core::{
    AgentEvent, Config, Decision, EventSink, HostToolHooks, Invocation, LoopControl, Messages,
    Request, Role, SharedContext, SharedUpdate, Tool, TurnBoundary, TurnCompletion, TurnOpening,
    callback, run_agent_loop_shared,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;
pub(crate) use turn::{begin, resume};

#[derive(Deserialize)]
struct Input {
    key: Option<String>,
    previous: Option<String>,
    additions: Option<crate::session::Additions>,
    prompts: Option<Messages>,
    context: Snapshot,
    model: Value,
    options: Value,
    sequential: bool,
}

#[derive(Deserialize)]
struct Snapshot {
    messages: crate::session::SnapshotMessages,
    tools: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Update {
    plan: Option<Value>,
    additions: Option<crate::session::Additions>,
    context: Option<Snapshot>,
    #[serde(default)]
    messages: Messages,
    model: Option<Value>,
    thinking_level: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Reconciliation {
    DurationMs(serde_json::Number),
    Replace(Value),
}

fn reconcile(result: Reply, reply: Value) -> Reply {
    let message = match decode::<Option<Reconciliation>>(reply)? {
        None => result?,
        Some(Reconciliation::DurationMs(ms)) => {
            let mut message = result?;
            message
                .as_object_mut()
                .ok_or("Invalid provider message")?
                .insert("durationMs".into(), ms.into());
            message
        }
        Some(Reconciliation::Replace(message)) => message,
    };
    if message["role"] != "assistant" {
        return Err("Expected a final assistant message".into());
    }
    Ok(message)
}

fn decode<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| e.to_string())
}

// Keep the existing wire fields while serializing directly from the running
// call. The host supplies the live assistant message, context and signal.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HookParams<'a> {
    tool_call: &'a Value,
    args: &'a Value,
    result: Option<&'a Value>,
    is_error: bool,
}

#[async_trait::async_trait]
impl HostToolHooks for Peer {
    async fn before(&self, call: &Value, args: &Value) -> Reply {
        self.call(
            "beforeToolCall",
            HookParams {
                tool_call: call,
                args,
                result: None,
                is_error: false,
            },
        )
        .await
    }

    async fn after(&self, call: &Value, args: &Value, result: &Value, is_error: bool) -> Reply {
        self.call(
            "afterToolCall",
            HookParams {
                tool_call: call,
                args,
                result: Some(result),
                is_error,
            },
        )
        .await
    }
}

impl Peer {
    fn tool(&self, declaration: Value) -> Result<Tool, String> {
        let name = declaration["name"]
            .as_str()
            .ok_or("Missing tool name")?
            .to_owned();
        let peer = self.clone();
        let target = name.clone();
        let execute = callback(move |inv: Invocation| {
            let peer = peer.clone();
            let params = json!({ "name": target, "id": inv.id, "args": inv.args });
            async move { peer.call("execute", params).await }
        });
        let mut tool = Tool::new(&name, Value::Null, execute);
        if declaration["prepare"] == true {
            let peer = self.clone();
            tool.prepare_host = Some(callback(move |args: Value| {
                let peer = peer.clone();
                let params = json!({ "name": name, "args": args });
                async move { peer.call("prepareArguments", params).await }
            }));
        }
        tool.sequential = declaration["executionMode"] == "sequential";
        tool.declaration = declaration;
        Ok(tool)
    }

    fn context(&self, snapshot: Snapshot) -> Result<SharedContext, String> {
        let messages = self.records.lock().unwrap().commit(snapshot.messages)?;
        Ok(SharedContext {
            messages,
            tools: self.executable_tools(snapshot.tools)?,
        })
    }

    fn executable_tools(&self, tools: Vec<Value>) -> Result<Vec<Tool>, String> {
        let declarations = self.records.lock().unwrap().history(tools)?;
        declarations.iter().map(|d| self.tool(d.clone())).collect()
    }

    fn update(
        &self,
        result: Value,
        plan: Option<&Mutex<Option<Value>>>,
    ) -> Result<SharedUpdate, String> {
        if result.is_null() {
            return Ok(SharedUpdate::default());
        }
        let u: Update = decode(result)?;
        if let Some(slot) = plan {
            *slot.lock().unwrap() = u.plan;
        }
        if let Some(additions) = u.additions {
            self.records.lock().unwrap().extend(additions);
        }
        Ok(SharedUpdate {
            context: u.context.map(|s| self.context(s)).transpose()?,
            messages: u.messages,
            model: u.model,
            thinking_level: u.thinking_level,
        })
    }

    async fn stream(&self, options: Value, prepared: Option<Value>) -> Reply {
        let mut plan = match prepared {
            Some(plan) => plan,
            None => self.call("stream", json!({ "options": options })).await?,
        };
        if !self.compact {
            return Ok(plan);
        }
        if let Some(message) = plan.get_mut("message") {
            return Ok(message.take());
        }
        let (result, native) = self.request(plan).await?;
        self.accept_response(result, native).await
    }

    async fn request(&self, mut plan: Value) -> Result<(Reply, bool), String> {
        // Native plans borrow the last committed Rust context. Only a hook's
        // changed suffix is projected for this request. Older callers still
        // supply standalone provider messages.
        let history = if let Some(projection) = plan.get_mut("projection") {
            let change = decode(projection.take())?;
            let additions = decode::<Option<crate::session::Additions>>(plan["additions"].take())?;
            let mut records = self.records.lock().unwrap();
            if let Some(added) = additions {
                records.extend(added);
            }
            Some(records.provider_view(change)?)
        } else {
            None
        };
        let native = history.is_some();
        let mut provider = self.clone();
        provider.signal = self.signal.child_token();
        *self.provider_signal.lock().unwrap() = Some(provider.signal.clone());
        let result =
            crate::provider::run_with_history(provider, plan["provider"].take(), history).await;
        self.provider_signal.lock().unwrap().take();
        Ok((result, native))
    }

    async fn accept_response(&self, result: Reply, native: bool) -> Reply {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        enum End<'a> {
            Value(&'a Value),
            Error(&'a str),
        }
        let end = match &result {
            Ok(message) => End::Value(message),
            Err(error) => End::Error(error),
        };
        let reply = self.call("providerEnd", end).await?;
        if !native {
            return Ok(reply);
        }
        // A null acknowledgement accepts the native result. Host-only
        // normalization, transport failures or hooks may replace it.
        let message = reconcile(result, reply)?;
        self.records.lock().unwrap().confirm_terminal();
        Ok(message)
    }

    async fn prepare_request(&self, params: Value) -> Reply {
        tokio::select! {
            biased;
            _ = self.signal.cancelled() => Ok(Value::Null),
            result = self.call("prepareRequest", params) => result,
        }
    }

    fn config(
        &self,
        model: Value,
        options: Value,
        sequential: bool,
        plan: Option<Value>,
    ) -> Config {
        let mut identity = options["identity"].clone();
        if !identity.is_object() {
            identity = json!({});
        }
        if identity.get("attribution").is_none() {
            identity["attribution"] = lexora_agent_core::pi_attribution();
        }
        let prepared = Arc::new(Mutex::new(plan));
        let open = self.boundaries.then(|| {
            let peer = self.clone();
            let identity = identity.clone();
            let slot = prepared.clone();
            callback(move |level: String| {
                let peer = peer.clone();
                let params = json!({ "thinkingLevel": level, "identity": identity, "poll": true });
                let slot = slot.clone();
                async move {
                    let mut result = peer.prepare_request(params).await?;
                    if let Some(messages) = result.get_mut("steering") {
                        return Ok(TurnOpening::Steering(decode(messages.take())?));
                    }
                    peer.update(result, Some(&slot)).map(TurnOpening::Prepared)
                }
            })
        });
        let slot = prepared.clone();
        let stream = self.clone();
        let prepare = self.clone();
        let next = self.clone();
        let finish = self.clone();
        let queue = self.clone();
        Config {
            model,
            options,
            sequential,
            host_tool_hooks: Some(Arc::new(self.clone())),
            control: Some(LoopControl {
                open,
                poll: callback(move |follow_up: bool| {
                    let peer = queue.clone();
                    async move {
                        if peer.compact {
                            return decode(peer.call("poll", Value::Bool(follow_up)).await?);
                        }
                        let steering: Messages = decode(peer.call("steering", Value::Null).await?)?;
                        if !follow_up || !steering.is_empty() {
                            return Ok(steering);
                        }
                        decode(peer.call("followUp", Value::Null).await?)
                    }
                }),
                prepare: callback(move |level| {
                    let peer = prepare.clone();
                    let slot = slot.clone();
                    let mut params = json!({ "thinkingLevel": level });
                    if peer.compact {
                        params["identity"] = identity.clone();
                    }
                    async move {
                        // Authentication and provider selection run with the
                        // prepare hook. The HTTP request starts only after the
                        // resulting context and model have been applied.
                        let result = peer.prepare_request(params).await?;
                        peer.update(result, Some(&slot))
                    }
                }),
                next: callback(move |()| {
                    let peer = next.clone();
                    async move {
                        let result = peer.call("prepareNextTurn", Value::Null).await?;
                        peer.update(result, None)
                    }
                }),
                finish: callback(move |boundary: TurnBoundary| {
                    let peer = finish.clone();
                    async move {
                        let params = if peer.boundaries {
                            json!({ "stopped": boundary.stopped, "followUp": !boundary.more_tools })
                        } else {
                            Value::Null
                        };
                        let mut result = peer.call("finishTurn", params).await?;
                        let decision = match result["action"].as_str() {
                            Some("end") => Decision::End,
                            Some("continue") => Decision::Continue,
                            _ => Decision::Default,
                        };
                        let pending =
                            if peer.boundaries && !boundary.stopped && decision != Decision::End {
                                Some(decode(result["pending"].take())?)
                            } else {
                                None
                            };
                        Ok(TurnCompletion { decision, pending })
                    }
                }),
            }),
            complete: Some(callback(move |r: Request| {
                let peer = stream.clone();
                let plan = prepared.lock().unwrap().take();
                async move {
                    // The JS hook owns the exact message references for extension
                    // scopes. Provider deltas go straight to its streaming sink.
                    peer.stream(r.options, plan).await
                }
            })),
            ..Config::default()
        }
    }
}

impl EventSink for Peer {
    async fn emit(&self, event: AgentEvent<'_>) -> Result<(), String> {
        // Do not serialize the whole transcript again at the end of each turn.
        let value = match event {
            // Partial assistant updates already travel via the provider sink.
            // For a complete message the host emits start/end on one object,
            // avoiding a second copy of images, tool output and long prompts.
            AgentEvent::MessageStart(_) => return Ok(()),
            AgentEvent::MessageEnd(message)
                if self.compact && message.role() == Role::Assistant =>
            {
                self.records
                    .lock()
                    .unwrap()
                    .assistant_event(message)
                    .unwrap_or_else(|| event.to_json())
            }
            AgentEvent::MessageEnd(message) if self.compact && message.role() == Role::System => {
                self.records.lock().unwrap().system_event(message)
            }
            // The host already delivered this event after finishTurn and
            // before inspecting the queues. Never publish it twice.
            AgentEvent::TurnEnd { .. } if self.boundaries => return Ok(()),
            AgentEvent::TurnEnd { .. } => json!({ "type": "turn_end" }),
            AgentEvent::AgentEnd(_) => json!({ "type": "agent_end" }),
            _ => event.to_json(),
        };
        // Only ordered lifecycle events can wait for the next callback.
        // Failures in tool hooks are converted to tool results. Flush the
        // preceding events before preparation so a failed journal write
        // aborts the entire batch, including later calls.
        if self.compact
            && !matches!(
                event,
                AgentEvent::ToolExecutionStart { .. }
                    | AgentEvent::ToolExecutionEnd { .. }
                    | AgentEvent::ToolExecutionUpdate { .. }
            )
        {
            self.events.lock().unwrap().push(value);
            Ok(())
        } else {
            self.call("event", value).await.map(drop)
        }
    }
}

pub async fn run(peer: Peer, input: Value) -> Reply {
    let input: Input = decode(input)?;
    if let Some(previous) = input.previous {
        let Some(records) = peer.cache.lock().unwrap().take(&previous) else {
            return Ok(json!({ "miss": true }));
        };
        *peer.records.lock().unwrap() = records;
    }
    if let Some(additions) = input.additions {
        peer.records.lock().unwrap().extend(additions);
    }
    let context = peer.context(input.context)?;
    let config = peer.config(input.model, input.options, input.sequential, None);
    let signal: CancellationToken = peer.signal.clone();
    let prompts = input
        .prompts
        .map(|items| {
            peer.records
                .lock()
                .unwrap()
                .history(items)
                .map(|h| h.to_vec())
        })
        .transpose()?;
    run_agent_loop_shared(prompts, context, config, peer.clone(), signal).await?;
    if let Some(key) = input.key {
        let records = std::mem::take(&mut *peer.records.lock().unwrap());
        // Cancellation can discard a prepare reply after the host has
        // interned new records. Never lease an incomplete dictionary.
        let retained =
            !peer.signal.is_cancelled() && peer.cache.lock().unwrap().insert(key, records);
        let events = std::mem::take(&mut *peer.events.lock().unwrap());
        return Ok(json!({ "retained": retained, "events": events }));
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_hooks_keep_the_wire_shape_without_transcript_fields() {
        let call = json!({ "id": "call-1", "arguments": { "value": "original" } });
        let args = json!({ "value": "edited" });
        let result = json!({ "content": [] });
        for (outcome, is_error) in [(None, false), (Some(&result), true)] {
            let params = HookParams {
                tool_call: &call,
                args: &args,
                result: outcome,
                is_error,
            };
            assert_eq!(
                serde_json::to_value(params).unwrap(),
                json!({
                    "toolCall": call, "args": args, "result": outcome, "isError": is_error
                })
            );
        }
    }

    #[test]
    fn duration_acknowledges_the_original_native_content() {
        let mut reply = json!({
            "role": "assistant",
            "content": [{ "type": "text", "text": "native" }]
        });
        let text = reply["content"][0]["text"].as_str().unwrap().as_ptr();
        reply = reconcile(Ok(reply), json!({ "durationMs": 0 })).unwrap();
        assert_eq!(reply["durationMs"], 0);
        assert_eq!(reply["content"][0]["text"].as_str().unwrap().as_ptr(), text);
        assert_eq!(reconcile(Ok(reply.clone()), Value::Null).unwrap(), reply);
    }

    #[test]
    fn corrections_require_an_assistant_message_and_errors_cannot_be_acknowledged() {
        let error = || Err("provider error".to_owned());
        assert!(reconcile(error(), Value::Null).is_err());
        assert!(reconcile(error(), json!({ "durationMs": 1 })).is_err());
        assert!(reconcile(error(), json!({ "replace": { "role": "user" } })).is_err());
        let fallback = json!({ "role": "assistant", "content": [], "stopReason": "error" });
        assert_eq!(
            reconcile(error(), json!({ "replace": fallback })).unwrap(),
            fallback
        );
    }
}
