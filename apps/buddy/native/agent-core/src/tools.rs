use crate::validation::validate;
use crate::{
    AgentEvent, EventSink, Message, SharedContext, StopReason, engine::emit_message, types::*,
};
use futures::{StreamExt, future::join_all, stream::FuturesOrdered};
use serde_json::{Value, json};
use std::{future::Future, sync::Arc, time::Instant};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

enum BatchContext<'a> {
    Legacy(&'a Context),
    Shared(&'a SharedContext),
}

struct Batch<'a> {
    context: BatchContext<'a>,
    assistant: &'a Value,
    config: &'a Config,
    signal: &'a CancellationToken,
}

struct Ready<'a> {
    tool: &'a Tool,
    args: Value,
}

struct Outcome {
    result: Value,
    error: bool,
    duration: Option<u64>,
    batch_failure: Option<String>,
}

fn failure(reason: impl Into<String>) -> Outcome {
    Outcome {
        result: json!({ "content": [{ "type": "text", "text": reason.into() }], "details": {} }),
        error: true,
        duration: None,
        batch_failure: None,
    }
}

fn batch_failure(reason: String) -> Outcome {
    Outcome {
        batch_failure: Some(reason.clone()),
        ..failure(reason)
    }
}

fn skipped() -> Outcome {
    failure("Tool not executed because the batch was stopped")
}

impl Outcome {
    fn fields(&self) -> Value {
        let mut v = json!({ "isError": self.error });
        if let Some(ms) = self.duration {
            v["durationMs"] = ms.into();
        }
        v
    }

    async fn emit_end(&self, call: &Value, emit: &impl EventSink) -> Result<(), String> {
        emit.emit(AgentEvent::ToolExecutionEnd {
            call,
            result: &self.result,
            is_error: self.error,
            duration_ms: self.duration,
        })
        .await
    }

    // The completion event has already borrowed the original result. Transfer
    // its payload into the transcript without copying structured tool output.
    fn into_message(mut self, call: &Value) -> Message {
        let mut m = self.fields();
        m["role"] = "toolResult".into();
        m["toolCallId"] = call["id"].clone();
        m["toolName"] = call["name"].clone();
        m["timestamp"] = now_ms().into();
        m["content"] = self
            .result
            .get_mut("content")
            .filter(|v| !v.is_null())
            .map(Value::take)
            .unwrap_or_else(|| Value::Array(Vec::new()));
        for key in ["usage", "details"] {
            if let Some(v) = self.result.get_mut(key) {
                m[key] = v.take();
            }
        }
        m.into()
    }

    fn apply(&mut self, mut patch: Value) {
        if patch["structuredContent"].is_null()
            && patch.get("content").is_some_and(|v| !v.is_null())
            && let Some(obj) = self.result.as_object_mut()
        {
            obj.shift_remove("structuredContent");
        }
        for field in [
            "content",
            "details",
            "usage",
            "terminate",
            "structuredContent",
        ] {
            if !patch[field].is_null() {
                self.result[field] = patch[field].take();
            }
        }
        if let Some(v) = patch["isError"].as_bool() {
            self.error = v;
        }
    }
}

impl Batch<'_> {
    fn hook(&self, call: &Value, args: Value, outcome: Option<&Outcome>) -> Hook {
        Hook {
            assistant_message: self.assistant.clone(),
            tool_call: call.clone(),
            args,
            context: match self.context {
                BatchContext::Legacy(context) => context.clone(),
                BatchContext::Shared(context) => context.snapshot(),
            },
            signal: self.signal.clone(),
            result: outcome.map_or(Value::Null, |o| o.result.clone()),
            is_error: outcome.is_some_and(|o| o.error),
        }
    }

    async fn prepare<'a>(&self, call: &Value, tools: &'a [Tool]) -> Result<Ready<'a>, Outcome> {
        if self.signal.is_cancelled() {
            return Err(failure("Operation aborted"));
        }
        let Some(tool) = tools.iter().find(|t| t.declaration["name"] == call["name"]) else {
            return Err(failure(format!(
                "Tool {} not found",
                call["name"].as_str().unwrap_or_default()
            )));
        };
        let mut args = if let Some(prepare) = &tool.prepare_host {
            let mut adapted = call.clone();
            adapted["arguments"] = prepare(call["arguments"].clone()).await.map_err(failure)?;
            validate(tool, &adapted)
        } else {
            validate(tool, call)
        }
        .map_err(failure)?;
        let before = if let Some(hook) = &self.config.before_tool_call {
            Some(hook(self.hook(call, args.clone(), None)).await)
        } else if let Some(host) = &self.config.host_tool_hooks {
            Some(host.before(call, &args).await)
        } else {
            None
        };
        if let Some(result) = before {
            if self.signal.is_cancelled() {
                return Err(failure("Operation aborted"));
            }
            // A rejected authorization callback is not a normal policy denial.
            let mut patch = result.map_err(batch_failure)?;
            if let Some(reason) = patch["batchFailure"].as_str() {
                return Err(batch_failure(reason.to_owned()));
            }
            if patch["block"] == true {
                let mut blocked = failure(
                    patch["reason"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Tool execution was blocked"),
                );
                if patch["terminate"] == true {
                    blocked.result["terminate"] = true.into();
                }
                return Err(blocked);
            }
            if let Some(replacement) = patch.get_mut("args") {
                args = replacement.take();
            }
        }
        Ok(Ready { tool, args })
    }

    async fn execute<Fut>(
        &self,
        call: &Value,
        ready: Ready<'_>,
        on_update: impl Fn(Value) -> Fut,
    ) -> Result<Outcome, String>
    where
        Fut: Future<Output = Result<(), String>>,
    {
        if self.signal.is_cancelled() {
            return Ok(failure("Operation aborted"));
        }
        let (tx, mut rx) = mpsc::unbounded_channel();
        let after = &self.config.after_tool_call;
        let host = &self.config.host_tool_hooks;
        let saved_args = (after.is_some() || host.is_some()).then(|| ready.args.clone());
        let invocation = Invocation {
            id: call["id"].as_str().unwrap_or_default().into(),
            args: ready.args,
            signal: self.signal.clone(),
            update: Arc::new(move |v| {
                let _ = tx.send(v);
            }),
        };
        // Most tools never report progress. Allocate the ordered queue only
        // on the first update and keep polling the tool even if a listener fails.
        let mut updates: Option<FuturesOrdered<Fut>> = None;
        let mut delivered = Ok(());
        let started = Instant::now();
        let mut execute = (ready.tool.execute)(invocation);
        let (result, elapsed) = loop {
            tokio::select! {
                biased;
                value = &mut execute => break (value, started.elapsed()),
                Some(done) = async { updates.as_mut()?.next().await } => {
                    delivered = delivered.and(done);
                }
                Some(v) = rx.recv() => updates.get_or_insert_default().push_back(on_update(v)),
            }
        };
        // Stop accepting updates before waiting on any outstanding callbacks.
        // The tool may keep a copy of Invocation.update after it returns.
        rx.close();
        while let Some(v) = rx.recv().await {
            updates.get_or_insert_default().push_back(on_update(v));
        }
        if let Some(mut updates) = updates {
            while let Some(done) = updates.next().await {
                delivered = delivered.and(done);
            }
        }
        delivered?;
        let mut outcome = match result {
            Ok(result) if result.is_object() => Outcome {
                error: result["isError"] == true,
                batch_failure: result["batchFailure"].as_str().map(str::to_owned),
                result,
                duration: None,
            },
            Ok(_) => failure("Tool result must be a JSON object"),
            Err(reason) => failure(reason),
        };
        let patch = match (after, host, saved_args) {
            (Some(hook), _, Some(args)) => Some(hook(self.hook(call, args, Some(&outcome))).await),
            (_, Some(host), Some(args)) => Some(
                host.after(call, &args, &outcome.result, outcome.error)
                    .await,
            ),
            _ => None,
        };
        if let Some(result) = patch {
            match result {
                Ok(patch) => outcome.apply(patch),
                Err(reason) if outcome.batch_failure.is_none() => outcome = failure(reason),
                Err(_) => {}
            }
        }
        // A result hook cannot clear a reported uncertainty about side effects.
        if outcome.batch_failure.is_some() {
            outcome.error = true;
        }
        outcome.duration = Some((elapsed.as_secs_f64() * 1000.0).round() as u64);
        Ok(outcome)
    }

    async fn execute_with_events(
        &self,
        call: &Value,
        ready: Ready<'_>,
        emit: &impl EventSink,
    ) -> Result<Outcome, String> {
        self.execute(call, ready, |partial| async move {
            emit.emit(AgentEvent::ToolExecutionUpdate {
                call,
                partial: &partial,
            })
            .await
        })
        .await
    }
}

/// Run a nested tool through the same policy, validation and result hooks as a model call.
pub async fn run_tool_call(
    call: Value,
    tools: &[Tool],
    assistant: &Value,
    context: &Context,
    config: &Config,
    signal: CancellationToken,
    on_update: Sink,
) -> Value {
    let batch = Batch {
        assistant,
        context: BatchContext::Legacy(context),
        config,
        signal: &signal,
    };
    let outcome = match batch.prepare(&call, tools).await {
        Ok(ready) => batch
            .execute(&call, ready, &*on_update)
            .await
            .unwrap_or_else(failure),
        Err(o) => o,
    };
    let mut v = outcome.fields();
    v["toolCall"] = call;
    v["result"] = outcome.result;
    v
}

#[derive(Default)]
pub(crate) struct BatchResult {
    pub messages: Vec<Message>,
    pub more: bool,
    pub failure: Option<String>,
}

pub(crate) async fn execute_batch(
    context: &SharedContext,
    assistant: &Message,
    config: &Config,
    signal: &CancellationToken,
    emit: &impl EventSink,
) -> Result<BatchResult, String> {
    let calls: Vec<_> = assistant.as_value()["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "toolCall")
        .collect();
    if calls.is_empty() {
        return Ok(BatchResult::default());
    }
    let truncated = assistant.stop_reason() == Some(StopReason::Length);
    let sequential = truncated
        || calls.len() == 1
        || config.sequential
        || calls.iter().any(|call| {
            context
                .tools
                .iter()
                .any(|t| t.sequential && t.declaration["name"] == call["name"])
        });
    let batch = Batch {
        context: BatchContext::Shared(context),
        assistant: assistant.as_value(),
        config,
        signal,
    };
    let mut terminate = true;
    let mut failure_reason = None;
    let mut messages = Vec::with_capacity(calls.len());
    let mut pending = Vec::with_capacity(if sequential { 0 } else { calls.len() });
    for call in calls {
        emit.emit(AgentEvent::ToolExecutionStart { call }).await?;
        let mut prepared = if failure_reason.is_some() {
            Err(skipped())
        } else if truncated {
            Err(failure(format!(
                "Tool call \"{}\" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.",
                call["name"].as_str().unwrap_or_default()
            )))
        } else {
            batch.prepare(call, &context.tools).await
        };
        if sequential {
            let mut out = match prepared {
                Ok(ready) => batch.execute_with_events(call, ready, emit).await?,
                Err(out) => out,
            };
            out.emit_end(call, emit).await?;
            failure_reason = failure_reason.or(out.batch_failure.take());
            terminate &= out.result["terminate"] == true;
            let m = out.into_message(call);
            emit_message(&m, emit).await?;
            messages.push(m);
        } else {
            if let Err(out) = &mut prepared {
                out.emit_end(call, emit).await?;
                failure_reason = failure_reason.or(out.batch_failure.take());
            }
            pending.push((call, prepared));
        }
    }
    if sequential {
        return Ok(BatchResult {
            messages,
            more: !terminate && failure_reason.is_none(),
            failure: failure_reason,
        });
    }

    // Prepare the complete parallel batch before dispatch. Completion events are
    // live, but transcript records always follow the model's original call order.
    let batch = &batch;
    let stopped = failure_reason.is_some();
    let tasks = pending.into_iter().map(|(call, prepared)| async move {
        let outcome = match prepared {
            Err(out) => out,
            Ok(ready) => {
                let out = if stopped {
                    skipped()
                } else {
                    batch.execute_with_events(call, ready, emit).await?
                };
                out.emit_end(call, emit).await?;
                out
            }
        };
        Ok::<_, String>((call, outcome))
    });
    // Settle every invocation, then check all progress and completion callbacks
    // before publishing a single tool result to the transcript.
    let outcomes = join_all(tasks)
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?;
    for (call, mut out) in outcomes {
        failure_reason = failure_reason.or(out.batch_failure.take());
        terminate &= out.result["terminate"] == true;
        let m = out.into_message(call);
        emit_message(&m, emit).await?;
        messages.push(m);
    }
    Ok(BatchResult {
        messages,
        more: !terminate && failure_reason.is_none(),
        failure: failure_reason,
    })
}
