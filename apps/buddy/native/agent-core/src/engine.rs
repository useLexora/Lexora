use crate::{
    Agent, AgentEvent, EventSink, Message, Role, SharedContext, StopReason, UpdateKind,
    agent::AgentSink,
    deltas::{self, ABORTED, interrupted},
    tools::{BatchResult, execute_batch},
    transcript::declare,
    types::*,
};
use futures::StreamExt;
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::JoinHandle};
use tokio_util::sync::CancellationToken;

/// Owned JSON stream with bounded buffering. Use run_agent_loop for borrowed events.
pub struct AgentStream {
    events: mpsc::Receiver<Value>,
    task: JoinHandle<Result<Messages, String>>,
}

impl AgentStream {
    pub async fn next(&mut self) -> Option<Value> {
        self.events.recv().await
    }

    /// Wait for completion without draining the event queue.
    pub async fn result(mut self) -> Result<Messages, String> {
        self.events.close();
        (&mut self.task).await.map_err(|err| err.to_string())?
    }
}

impl Drop for AgentStream {
    fn drop(&mut self) {
        // Dropping a bare JoinHandle detaches it, allowing orphaned tool calls.
        self.task.abort();
    }
}

pub fn agent_loop(
    prompts: Messages,
    context: impl Into<SharedContext>,
    config: Config,
    signal: CancellationToken,
) -> AgentStream {
    spawn_loop(Some(prompts), context.into(), config, signal)
}

pub fn check_continue(context: &SharedContext) -> Result<(), String> {
    match context.messages.typed().last() {
        None => Err("Cannot continue: no messages in context".into()),
        Some(m) if m.role() == Role::Assistant => {
            Err("Cannot continue from message role: assistant".into())
        }
        _ => Ok(()),
    }
}

pub fn agent_loop_continue(
    context: impl Into<SharedContext>,
    config: Config,
    signal: CancellationToken,
) -> Result<AgentStream, String> {
    let context = context.into();
    check_continue(&context)?;
    Ok(spawn_loop(None, context, config, signal))
}

struct Channel(mpsc::Sender<Value>);
impl EventSink for Channel {
    async fn emit(&self, event: AgentEvent<'_>) -> Result<(), String> {
        // result() may drop the receiver before the first event.
        if let Ok(slot) = self.0.reserve().await {
            slot.send(event.to_json());
        }
        Ok(())
    }
}

fn spawn_loop(
    input: Option<Messages>,
    context: SharedContext,
    config: Config,
    signal: CancellationToken,
) -> AgentStream {
    let (sender, events) = mpsc::channel(32);
    let task = tokio::spawn(async move {
        run(
            input,
            context,
            config,
            &Channel(sender),
            signal,
            Queues::External,
        )
        .await
        .map(owned)
    });
    AgentStream { events, task }
}

fn owned(messages: Vec<Message>) -> Messages {
    messages.into_iter().map(Message::into_value).collect()
}

/// Pass SharedContext for shared history, and sync_sink or a native EventSink
/// to avoid constructing a JSON object and a boxed future on every emission.
pub async fn run_agent_loop(
    prompts: Messages,
    context: impl Into<SharedContext>,
    config: Config,
    emit: impl EventSink,
    signal: CancellationToken,
) -> Result<Messages, String> {
    run_agent_loop_shared(Some(prompts), context.into(), config, emit, signal)
        .await
        .map(owned)
}

pub async fn run_agent_loop_continue(
    context: impl Into<SharedContext>,
    config: Config,
    emit: impl EventSink,
    signal: CancellationToken,
) -> Result<Messages, String> {
    run_agent_loop_shared(None, context.into(), config, emit, signal)
        .await
        .map(owned)
}

/// Drive a prompt or continuation without copying shared assistant and tool
/// messages back into an owned JSON array at the end of the run.
pub async fn run_agent_loop_shared(
    prompts: Option<Messages>,
    context: SharedContext,
    config: Config,
    emit: impl EventSink,
    signal: CancellationToken,
) -> Result<Vec<Message>, String> {
    if prompts.is_none() {
        check_continue(&context)?;
    }
    run(prompts, context, config, &emit, signal, Queues::External).await
}

pub(crate) async fn run_for_agent(
    prompts: Option<Messages>,
    context: SharedContext,
    config: Config,
    agent: &Agent,
    signal: CancellationToken,
    skip_initial_poll: bool,
) -> Result<(), String> {
    if prompts.is_none() {
        check_continue(&context)?;
    }
    let queues = Queues::Local {
        agent,
        skip_initial_poll,
    };
    run(prompts, context, config, &AgentSink(agent), signal, queues).await?;
    Ok(())
}

enum Queues<'a> {
    External,
    Local {
        agent: &'a Agent,
        skip_initial_poll: bool,
    },
}

impl Queues<'_> {
    async fn steering(&self, config: &Config) -> Result<Messages, String> {
        match self {
            Self::Local { agent, .. } => Ok(agent.drain_steering()),
            Self::External => match &config.control {
                Some(control) => (control.poll)(false).await,
                None => poll(&config.get_steering_messages).await,
            },
        }
    }

    async fn follow_up(&self, config: &Config) -> Result<Messages, String> {
        match self {
            Self::Local { agent, .. } => Ok(agent.drain_follow_up()),
            Self::External => poll(&config.get_follow_up_messages).await,
        }
    }
}

async fn poll(queue: &Option<Callback<(), Messages>>) -> Result<Messages, String> {
    match queue {
        Some(f) => f(()).await,
        None => Ok(vec![]),
    }
}

impl From<TurnUpdate> for SharedUpdate {
    fn from(update: TurnUpdate) -> Self {
        Self {
            context: update.context.map(Into::into),
            messages: update.messages,
            model: update.model,
            thinking_level: update.thinking_level,
        }
    }
}

fn apply_update(
    update: SharedUpdate,
    context: &mut SharedContext,
    config: &mut Config,
) -> Messages {
    if let Some(c) = update.context {
        *context = c;
    }
    if let Some(model) = update.model {
        config.model = model;
    }
    if let Some(level) = update.thinking_level {
        if level == "off" {
            if let Some(options) = config.options.as_object_mut() {
                options.shift_remove("reasoning");
            }
        } else {
            config.options["reasoning"] = level.into();
        }
    }
    update.messages
}

pub(crate) async fn emit_message(msg: &Message, emit: &impl EventSink) -> Result<(), String> {
    emit.emit(AgentEvent::MessageStart(msg)).await?;
    emit.emit(AgentEvent::MessageEnd(msg)).await
}

async fn append(
    pending: Messages,
    context: &mut SharedContext,
    added: &mut Vec<Message>,
    emit: &impl EventSink,
) -> Result<(), String> {
    for value in declare(context, pending) {
        let message = Message::from(value);
        emit_message(&message, emit).await?;
        context.messages.push(message.clone());
        added.push(message);
    }
    Ok(())
}

enum Provider {
    Json(StreamFn),
    Native(crate::DeltaStreamFn),
    Complete(Callback<Request, Value>),
}

/// Input and opening events have already been committed by the caller.
/// Resume directly at request execution, without replaying hooks or issuing
/// another initial queue poll. Later tool rounds use the normal controller.
pub async fn run_opened_turn(
    opening: TurnOpening,
    context: SharedContext,
    config: Config,
    emit: impl EventSink,
    signal: CancellationToken,
) -> Result<(), String> {
    drive(
        Start::Opened(opening),
        context,
        config,
        &emit,
        signal,
        Queues::External,
    )
    .await?;
    Ok(())
}

enum Start {
    New(Option<Messages>),
    Opened(TurnOpening),
}

async fn run(
    input: Option<Messages>,
    context: SharedContext,
    config: Config,
    emit: &impl EventSink,
    signal: CancellationToken,
    queues: Queues<'_>,
) -> Result<Vec<Message>, String> {
    drive(Start::New(input), context, config, emit, signal, queues).await
}

async fn drive(
    start: Start,
    mut context: SharedContext,
    mut config: Config,
    emit: &impl EventSink,
    signal: CancellationToken,
    queues: Queues<'_>,
) -> Result<Vec<Message>, String> {
    let mut added = Vec::with_capacity(4);
    let opened = match start {
        Start::New(input) => {
            emit.emit(AgentEvent::AgentStart).await?;
            emit.emit(AgentEvent::TurnStart).await?;
            if let Some(prompts) = input {
                append(prompts, &mut context, &mut added, emit).await?;
            }
            None
        }
        Start::Opened(opening) => Some(opening),
    };
    let stream = match (
        config.delta_stream.take(),
        config.complete.take(),
        config.stream.take(),
    ) {
        (Some(provider), _, _) => Provider::Native(provider),
        (_, Some(provider), _) => Provider::Complete(provider),
        (_, _, Some(provider)) => Provider::Json(provider),
        _ => Provider::Json(get_default_stream_fn()?),
    };
    let mut prepared_request = None;
    let opening = match (
        opened,
        &queues,
        config.control.as_ref().and_then(|c| c.open.as_ref()),
    ) {
        (Some(opening), _, _) => Some(opening),
        (
            _,
            Queues::Local {
                skip_initial_poll: true,
                ..
            },
            _,
        ) => Some(TurnOpening::Steering(Vec::new())),
        (_, Queues::External, Some(open)) => {
            let level = config.options["reasoning"].as_str().unwrap_or("off");
            Some(open(level.to_owned()).await?)
        }
        _ => None,
    };
    let mut pending = match opening {
        Some(TurnOpening::Steering(messages)) => messages,
        Some(TurnOpening::Prepared(update)) => {
            prepared_request = Some(update);
            Vec::new()
        }
        None => queues.steering(&config).await?,
    };
    let filter_custom = matches!(queues, Queues::Local { .. }) && config.convert_to_llm.is_none();
    loop {
        append(pending, &mut context, &mut added, emit).await?;
        if let Some(control) = &config.control {
            let level = config.options["reasoning"].as_str().unwrap_or("off");
            let update = match prepared_request.take() {
                Some(update) => update,
                None => (control.prepare)(level.to_owned()).await?,
            };
            apply_update(update, &mut context, &mut config);
        } else if let Some(f) = &config.prepare_request {
            let update = f(Prepare {
                context: context.snapshot(),
                model: config.model.clone(),
                thinking_level: config.options["reasoning"].as_str().unwrap_or("off").into(),
                signal: signal.clone(),
            })
            .await?;
            apply_update(update.into(), &mut context, &mut config);
        }

        let message = assistant(&context, &config, &signal, emit, &stream, filter_custom).await?;
        context.messages.push(message.clone());
        added.push(message.clone());
        let stopped = matches!(
            message.stop_reason(),
            Some(StopReason::Error | StopReason::Aborted)
        );
        let BatchResult {
            messages: results,
            more,
            failure,
        } = if stopped {
            BatchResult::default()
        } else {
            execute_batch(&context, &message, &config, &signal, emit).await?
        };
        for result in &results {
            context.messages.push(result.clone());
            added.push(result.clone());
        }
        // Only materialize mutable JSON for legacy hooks that request a snapshot.
        let snapshot = || Turn {
            message: message.as_value().clone(),
            tool_results: results.iter().map(|m| m.as_value().clone()).collect(),
            context: context.snapshot(),
            new_messages: added.iter().map(|m| m.as_value().clone()).collect(),
            signal: signal.clone(),
        };
        let mut polled = None;
        let decision = if let Some(control) = &config.control {
            let completed = (control.finish)(TurnBoundary {
                stopped: stopped || failure.is_some(),
                more_tools: more,
            })
            .await?;
            polled = completed.pending;
            completed.decision
        } else if let Some(f) = &config.finish_turn {
            f(snapshot()).await?
        } else {
            Decision::Default
        };
        emit.emit(AgentEvent::TurnEnd {
            message: &message,
            tool_results: &results,
        })
        .await?;
        // Flush every tool receipt through the normal turn boundary before
        // reporting a fatal batch error. Never poll queues or retry this turn.
        if let Some(reason) = failure {
            return Err(reason);
        }
        if stopped || decision == Decision::End {
            break;
        }
        pending = match (&queues, &config.control, polled) {
            (Queues::External, _, Some(messages)) => messages,
            (Queues::External, Some(control), None) => (control.poll)(!more).await?,
            _ => {
                let messages = queues.steering(&config).await?;
                if !more && messages.is_empty() {
                    queues.follow_up(&config).await?
                } else {
                    messages
                }
            }
        };
        if !more && pending.is_empty() && decision != Decision::Continue {
            break;
        }
        let mut prepared = if let Some(control) = &config.control {
            let update = (control.next)(()).await?;
            apply_update(update, &mut context, &mut config)
        } else if let Some(f) = &config.prepare_next_turn {
            let update = f(snapshot()).await?;
            apply_update(update.into(), &mut context, &mut config)
        } else {
            vec![]
        };
        // Steering may arrive during compaction. Keep one-at-a-time semantics.
        if pending.is_empty() {
            pending = queues.steering(&config).await?;
        }
        if !prepared.is_empty() {
            prepared.append(&mut pending);
            pending = prepared;
        }
        emit.emit(AgentEvent::TurnStart).await?;
    }
    emit.emit(AgentEvent::AgentEnd(&added)).await?;
    Ok(added)
}

async fn assistant(
    context: &SharedContext,
    config: &Config,
    signal: &CancellationToken,
    emit: &impl EventSink,
    stream: &Provider,
    filter_custom: bool,
) -> Result<Message, String> {
    let messages = if config.transform_context.is_some() || config.convert_to_llm.is_some() {
        let mut values = context.messages.to_vec();
        if let Some(f) = &config.transform_context {
            values = f((values, signal.clone())).await?;
        }
        if let Some(f) = &config.convert_to_llm {
            values = f(values).await?;
        }
        values.into()
    } else {
        context.messages.clone()
    };
    let mut options = if config.options.is_object() {
        config.options.clone()
    } else {
        json!({})
    };
    if let Some(resolve) = &config.get_api_key {
        let provider = config.model["provider"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if let Some(key) = resolve(provider).await?.filter(|s| !s.is_empty()) {
            options["apiKey"] = key.into();
        }
    }
    let mut identity = json!({ "attribution": pi_attribution() });
    for key in ["userAgent", "version", "attribution"] {
        if let Some(v) = options["identity"].get(key) {
            identity[key] = v.clone();
        }
    }
    options["identity"] = identity;
    let request = Request {
        model: config.model.clone(),
        messages: if filter_custom {
            messages.standard_roles()
        } else {
            messages
        },
        options,
        signal: signal.clone(),
        on_provider_stream_event: config.on_provider_stream_event.clone(),
        on_payload: config.on_payload.clone(),
        on_response: config.on_response.clone(),
    };
    let aborted = || interrupted(&config.model, None, StopReason::Aborted, ABORTED.into());
    let (started, mut final_message) = match stream {
        Provider::Json(provider) => match open(provider, request, signal).await {
            Some(response) => consume_json(response?, emit, signal, &config.model).await?,
            None => aborted(),
        },
        Provider::Complete(provider) => match open(provider, request, signal).await {
            Some(result) => {
                let message = result?;
                if message.is_object() {
                    (false, message)
                } else {
                    interrupted(
                        &config.model,
                        None,
                        StopReason::Error,
                        "Stream ended without an assistant result".into(),
                    )
                }
            }
            None => aborted(),
        },
        Provider::Native(provider) => match open(provider, request, signal).await {
            Some(Ok(events)) => deltas::consume(events, emit, signal, &config.model).await?,
            Some(Err(error)) => interrupted(&config.model, None, StopReason::Error, error),
            None => aborted(),
        },
    };
    final_message["thinkingLevel"] = config.options["reasoning"].as_str().unwrap_or("off").into();
    let message = Message::from(final_message);
    if !started {
        emit.emit(AgentEvent::MessageStart(&message)).await?;
    }
    emit.emit(AgentEvent::MessageEnd(&message)).await?;
    Ok(message)
}

// A provider may stall before it even returns a stream. Avoid constructing the
// callback future for a request that has already been cancelled.
async fn open<T>(
    provider: &Callback<Request, T>,
    request: Request,
    signal: &CancellationToken,
) -> Option<Result<T, String>> {
    tokio::select! {
        biased;
        _ = signal.cancelled() => None,
        result = async { provider(request).await } => Some(result),
    }
}

async fn consume_json(
    mut response: Response,
    emit: &impl EventSink,
    signal: &CancellationToken,
    model: &Value,
) -> Result<(bool, Value), String> {
    let mut partial: Option<Message> = None;
    let cancelled = signal.cancelled();
    tokio::pin!(cancelled);
    let mut failed = false;
    loop {
        let next = tokio::select! {
            biased;
            _ = &mut cancelled => return Ok(interrupted(model, partial.map(Message::into_value), StopReason::Aborted, ABORTED.into())),
            event = response.events.next() => event,
        };
        let Some(mut event) = next else { break };
        match event["type"].as_str().unwrap_or_default() {
            "start" => {
                if partial.is_some() {
                    return Ok(interrupted(
                        model,
                        partial.map(Message::into_value),
                        StopReason::Error,
                        "Duplicate start event".into(),
                    ));
                }
                let message = Message::partial(event);
                emit.emit(AgentEvent::MessageStart(&message)).await?;
                partial = Some(message);
            }
            kind @ ("done" | "error") => {
                failed = kind == "error";
                if response.result.is_none() {
                    let key = if failed { "error" } else { "message" };
                    response.result = event.get_mut(key).map(Value::take);
                }
                break;
            }
            kind => {
                if let Some(message) = partial.as_mut()
                    && let Some(kind) = UpdateKind::parse(kind)
                {
                    message.replace_partial(event);
                    let event = message
                        .provider_event()
                        .expect("partial carries its provider event");
                    emit.emit(AgentEvent::MessageUpdate {
                        message,
                        kind,
                        event,
                    })
                    .await?;
                }
            }
        }
    }
    let Some(mut message) = response.result.filter(Value::is_object) else {
        return Ok(interrupted(
            model,
            partial.map(Message::into_value),
            StopReason::Error,
            "Stream ended without an assistant result".into(),
        ));
    };
    if failed && message["stopReason"] != "aborted" {
        message["stopReason"] = "error".into();
    }
    Ok((partial.is_some(), message))
}
