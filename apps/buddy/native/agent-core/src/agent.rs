//! Stateful agent, replayable transcript, and per-run queue scheduling.
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::future::Future;
use std::ops::Bound::{Excluded, Unbounded};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    AgentEvent, Callback, Config, EventSink, History, Message, Messages, Role, SharedContext, Tool,
    Turn, TurnUpdate, callback, current_system_message, current_system_prompt,
    engine::run_for_agent, get_default_stream_fn, initial_system_message, now_ms,
};

/// How many messages to consume when a queue is polled.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QueueMode {
    #[default]
    OneAtATime,
    All,
}

#[derive(Clone, Default)]
pub struct AgentInitialState {
    pub system_prompt: String,
    pub model: Value,
    pub thinking_level: String,
    pub tools: Vec<Tool>,
    pub messages: Messages,
}

/// Provider options and hooks live in `config`. The agent owns the two queue
/// callbacks and supplies the model and reasoning level from its live state.
#[derive(Clone, Default)]
pub struct AgentOptions {
    pub initial_state: AgentInitialState,
    pub config: Config,
    pub steering_mode: QueueMode,
    pub follow_up_mode: QueueMode,
    /// Legacy signal-only hook. The contextual hook in `config` takes priority.
    pub prepare_next_turn: Option<Callback<CancellationToken, TurnUpdate>>,
}

/// A snapshot. Changes to this value do not affect an active or future run.
#[derive(Clone)]
pub struct AgentState {
    pub model: Value,
    pub thinking_level: String,
    pub tools: Vec<Tool>,
    pub messages: Messages,
    pub is_streaming: bool,
    pub streaming_message: Option<Value>,
    pub pending_tool_calls: BTreeSet<String>,
    pub error_message: Option<String>,
}

impl AgentState {
    pub fn system_prompt(&self) -> String {
        current_system_prompt(&self.messages)
    }
}

#[derive(Clone)]
enum Preview {
    Snapshot(Message),
    Live(crate::StreamingMessage),
}

impl Preview {
    fn snapshot(&self) -> Message {
        match self {
            Self::Snapshot(message) => message.clone(),
            Self::Live(partial) => partial.snapshot(),
        }
    }
}

// The running agent owns immutable message handles. Only state() needs an
// independent, mutable JSON snapshot for callers of the original API.
#[derive(Clone)]
struct LiveState {
    model: Value,
    thinking_level: String,
    tools: Vec<Tool>,
    messages: History,
    is_streaming: bool,
    streaming_message: Option<Preview>,
    pending_tool_calls: BTreeSet<String>,
    error_message: Option<String>,
}

impl LiveState {
    fn into_snapshot(self) -> AgentState {
        AgentState {
            model: self.model,
            thinking_level: self.thinking_level,
            tools: self.tools,
            messages: self.messages.to_vec(),
            is_streaming: self.is_streaming,
            streaming_message: self.streaming_message.map(|p| p.snapshot().into_value()),
            pending_tool_calls: self.pending_tool_calls,
            error_message: self.error_message,
        }
    }

    fn reduce(&mut self, event: AgentEvent<'_>) {
        match event {
            AgentEvent::MessageStart(message) | AgentEvent::MessageUpdate { message, .. } => {
                self.streaming_message = Some(Preview::Snapshot(message.clone()));
            }
            AgentEvent::MessageDelta { partial, .. } => {
                if !matches!(self.streaming_message, Some(Preview::Live(_))) {
                    self.streaming_message = Some(Preview::Live(partial.clone()));
                }
            }
            AgentEvent::MessageEnd(message) => {
                self.streaming_message = None;
                self.messages.push(message.clone());
            }
            AgentEvent::ToolExecutionStart { call } => {
                if let Some(id) = call["id"].as_str() {
                    self.pending_tool_calls.insert(id.to_owned());
                }
            }
            AgentEvent::ToolExecutionEnd { call, .. } => {
                if let Some(id) = call["id"].as_str() {
                    self.pending_tool_calls.remove(id);
                }
            }
            AgentEvent::TurnEnd { message, .. } if message.role() == Role::Assistant => {
                if let Some(error) = message.as_value()["errorMessage"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                {
                    self.error_message = Some(error.to_owned());
                }
            }
            AgentEvent::AgentEnd(_) => self.streaming_message = None,
            _ => {}
        }
    }
}

#[derive(Default)]
struct Queue {
    messages: VecDeque<Value>,
    mode: QueueMode,
}

impl Queue {
    fn count(&self) -> usize {
        match self.mode {
            QueueMode::All => self.messages.len(),
            QueueMode::OneAtATime => self.messages.len().min(1),
        }
    }

    fn drain(&mut self) -> Messages {
        self.messages.drain(..self.count()).collect()
    }
}

struct ActiveRun {
    signal: CancellationToken,
    idle: CancellationToken,
}

type TypedListener = dyn Fn(AgentEvent<'_>, &CancellationToken) + Send + Sync;

#[derive(Clone)]
enum Listener {
    Typed(Arc<TypedListener>),
    Sync(Arc<dyn Fn(Value, CancellationToken) + Send + Sync>),
    Async(Callback<(Value, CancellationToken), ()>),
}

struct Inner {
    state: LiveState,
    config: Config,
    steering: Queue,
    follow_up: Queue,
    active: Option<ActiveRun>,
    listeners: BTreeMap<u64, Listener>,
    next_listener_id: u64,
}

impl Inner {
    fn clear_queues(&mut self) {
        self.steering.messages.clear();
        self.follow_up.messages.clear();
    }

    /// An assistant tail needs new input. If we take steering here, the first
    /// loop poll must be skipped so one-at-a-time still means one per turn.
    fn continuation(&mut self) -> Result<(Option<Messages>, bool), String> {
        let messages = self.state.messages.typed();
        if messages.iter().all(|m| m.role() == Role::System) {
            return Err("No messages to continue from".into());
        }
        if !messages.last().is_some_and(|m| m.role() == Role::Assistant) {
            return Ok((None, false));
        }
        if !self.steering.messages.is_empty() {
            return Ok((Some(self.steering.drain()), true));
        }
        if !self.follow_up.messages.is_empty() {
            return Ok((Some(self.follow_up.drain()), false));
        }
        Err("Cannot continue from message role: assistant".into())
    }
}

/// A shared handle. Cloning an `Agent` keeps the transcript, queues, and
/// cancellation signal shared, including while a provider is awaiting I/O.
#[derive(Clone)]
pub struct Agent(Arc<Mutex<Inner>>);

/// A non-owning reference for listeners that need to inspect or steer the agent.
#[derive(Clone)]
pub struct WeakAgent(Weak<Mutex<Inner>>);

impl WeakAgent {
    pub fn upgrade(&self) -> Option<Agent> {
        self.0.upgrade().map(Agent)
    }
}

/// Subscriptions remain active until explicitly removed or the agent is dropped.
pub struct Subscription {
    agent: WeakAgent,
    id: u64,
}

impl Subscription {
    pub fn unsubscribe(&self) {
        if let Some(agent) = self.agent.upgrade() {
            let removed = agent.lock().listeners.remove(&self.id);
            drop(removed); // User-owned captures may call back into the agent on drop.
        }
    }
}

/// Cleanup also runs when the calling task is dropped mid-stream. The idle
/// token is separate from the abort token: normal completion is not an abort.
struct RunGuard<'a> {
    agent: &'a Agent,
    completed: bool,
}

impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        let run = {
            let mut inner = self.agent.lock();
            inner.state.is_streaming = false;
            inner.state.streaming_message = None;
            inner.state.pending_tool_calls.clear();
            inner.active.take()
        };
        if let Some(run) = run {
            if !self.completed {
                run.signal.cancel();
            }
            run.idle.cancel();
        }
    }
}

fn default_model() -> Value {
    json!({
        "id": "unknown",
        "name": "unknown",
        "api": "unknown",
        "provider": "unknown",
        "baseUrl": "",
        "reasoning": false,
        "input": [],
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
        "contextWindow": 0,
        "maxTokens": 0
    })
}

impl Agent {
    pub fn new(options: AgentOptions) -> Result<Self, String> {
        let AgentOptions {
            initial_state,
            mut config,
            steering_mode,
            follow_up_mode,
            prepare_next_turn,
        } = options;
        let AgentInitialState {
            system_prompt,
            mut model,
            mut thinking_level,
            tools,
            mut messages,
        } = initial_state;
        if config.stream.is_none() && config.delta_stream.is_none() {
            config.stream = Some(get_default_stream_fn()?);
        }
        if !config.options.is_object() {
            config.options = json!({});
        }
        if model.is_null() {
            model = if config.model.is_null() {
                default_model()
            } else {
                config.model.take()
            };
        }
        // The live state supplies the model and queues on every run.
        config.model = Value::Null;
        config.get_steering_messages = None;
        config.get_follow_up_messages = None;
        if thinking_level.is_empty() {
            thinking_level = config.options["reasoning"]
                .as_str()
                .unwrap_or("off")
                .to_owned();
        }
        if config.options["transport"].is_null() {
            config.options["transport"] = json!("auto");
        }
        if !messages.first().is_some_and(|m| m["role"] == "system")
            && let Some(initial) = initial_system_message(&system_prompt, &tools)
        {
            messages.insert(0, initial);
        }
        if config.prepare_next_turn.is_none()
            && let Some(legacy) = prepare_next_turn
        {
            config.prepare_next_turn = Some(callback(move |turn: Turn| legacy(turn.signal)));
        }
        Ok(Self(Arc::new(Mutex::new(Inner {
            state: LiveState {
                model,
                thinking_level,
                tools,
                messages: messages.into(),
                is_streaming: false,
                streaming_message: None,
                pending_tool_calls: BTreeSet::new(),
                error_message: None,
            },
            config,
            steering: Queue {
                mode: steering_mode,
                ..Queue::default()
            },
            follow_up: Queue {
                mode: follow_up_mode,
                ..Queue::default()
            },
            active: None,
            listeners: BTreeMap::new(),
            next_listener_id: 0,
        }))))
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().expect("agent state poisoned")
    }

    pub fn downgrade(&self) -> WeakAgent {
        WeakAgent(Arc::downgrade(&self.0))
    }

    /// Copy the full JSON snapshot. Use history() to share previous messages.
    pub fn state(&self) -> AgentState {
        let state = self.lock().state.clone();
        state.into_snapshot()
    }

    /// Share committed messages. Subsequent updates leave this snapshot intact.
    pub fn history(&self) -> History {
        self.lock().state.messages.clone()
    }

    /// Retain the current partial message without copying the full transcript.
    pub fn streaming_message(&self) -> Option<Message> {
        self.lock()
            .state
            .streaming_message
            .as_ref()
            .map(Preview::snapshot)
    }

    pub fn is_streaming(&self) -> bool {
        self.lock().state.is_streaming
    }

    pub fn set_model(&self, model: Value) {
        self.lock().state.model = model;
    }

    pub fn set_thinking_level(&self, level: impl Into<String>) {
        self.lock().state.thinking_level = level.into();
    }

    pub fn set_tools(&self, tools: Vec<Tool>) {
        let previous = std::mem::replace(&mut self.lock().state.tools, tools);
        drop(previous);
    }

    pub fn set_messages(&self, messages: Messages) {
        let history = messages.into();
        let previous = std::mem::replace(&mut self.lock().state.messages, history);
        drop(previous); // Release the old transcript outside the state lock.
    }

    pub fn append_message(&self, message: Value) {
        self.lock().state.messages.push(message.into());
    }

    pub fn session_id(&self) -> Option<String> {
        self.lock().config.options["sessionId"]
            .as_str()
            .map(str::to_owned)
    }

    pub fn set_session_id(&self, id: Option<String>) {
        let mut inner = self.lock();
        if let Some(id) = id {
            inner.config.options["sessionId"] = Value::String(id);
        } else if let Some(options) = inner.config.options.as_object_mut() {
            options.remove("sessionId");
        }
    }

    pub fn set_identity(&self, identity: Value) {
        self.lock().config.options["identity"] = identity;
    }

    pub fn steering_mode(&self) -> QueueMode {
        self.lock().steering.mode
    }

    pub fn set_steering_mode(&self, mode: QueueMode) {
        self.lock().steering.mode = mode;
    }

    pub fn follow_up_mode(&self) -> QueueMode {
        self.lock().follow_up.mode
    }

    pub fn set_follow_up_mode(&self, mode: QueueMode) {
        self.lock().follow_up.mode = mode;
    }

    pub fn steer(&self, message: Value) {
        self.lock().steering.messages.push_back(message);
    }

    pub fn follow_up(&self, message: Value) {
        self.lock().follow_up.messages.push_back(message);
    }

    pub(crate) fn drain_steering(&self) -> Messages {
        self.lock().steering.drain()
    }

    pub(crate) fn drain_follow_up(&self) -> Messages {
        self.lock().follow_up.drain()
    }

    pub fn clear_steering_queue(&self) {
        self.lock().steering.messages.clear();
    }

    pub fn clear_follow_up_queue(&self) {
        self.lock().follow_up.messages.clear();
    }

    pub fn clear_all_queues(&self) {
        self.lock().clear_queues();
    }

    pub fn has_queued_messages(&self) -> bool {
        let inner = self.lock();
        !inner.steering.messages.is_empty() || !inner.follow_up.messages.is_empty()
    }

    pub fn peek_queued_messages(&self) -> Messages {
        let inner = self.lock();
        let queue = if inner.steering.messages.is_empty() {
            &inner.follow_up
        } else {
            &inner.steering
        };
        queue.messages.iter().take(queue.count()).cloned().collect()
    }

    pub fn signal(&self) -> Option<CancellationToken> {
        self.lock().active.as_ref().map(|run| run.signal.clone())
    }

    pub fn abort(&self) {
        if let Some(signal) = self.signal() {
            signal.cancel();
        }
    }

    /// Wait for the run active at call time, including its last listener.
    pub fn wait_for_idle(&self) -> impl Future<Output = ()> + Send + 'static {
        let idle = self.lock().active.as_ref().map(|run| run.idle.clone());
        async move {
            if let Some(idle) = idle {
                idle.cancelled().await;
            }
        }
    }

    pub fn reset(&self) -> Result<(), String> {
        let mut inner = self.lock();
        if inner.active.is_some() {
            return Err(
                "Agent is already processing. Wait for completion before resetting.".into(),
            );
        }
        let systems: Messages = inner.state.messages.systems().cloned().collect();
        let baseline = current_system_message(&systems)
            .into_iter()
            .map(Message::from)
            .collect();
        let previous = std::mem::replace(&mut inner.state.messages, baseline);
        inner.state.streaming_message = None;
        inner.state.pending_tool_calls.clear();
        inner.state.error_message = None;
        inner.clear_queues();
        drop(inner);
        drop(previous);
        Ok(())
    }

    /// Listeners observe the already-reduced state and are awaited in subscription order.
    /// Use `downgrade()` if a listener needs a reference back to this agent.
    pub fn subscribe<F, Fut>(&self, listener: F) -> Subscription
    where
        F: Fn(Value, CancellationToken) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), String>> + Send + 'static,
    {
        let listener = callback(move |(event, signal)| listener(event, signal));
        self.listen(Listener::Async(listener))
    }

    /// Borrow the event and cancellation token without serializing or boxing
    /// a future. Clone a message handle if the listener needs to retain it.
    pub fn subscribe_typed<F>(&self, listener: F) -> Subscription
    where
        F: Fn(AgentEvent<'_>, &CancellationToken) + Send + Sync + 'static,
    {
        self.listen(Listener::Typed(Arc::new(listener)))
    }

    pub fn subscribe_sync<F>(&self, listener: F) -> Subscription
    where
        F: Fn(Value, CancellationToken) + Send + Sync + 'static,
    {
        self.listen(Listener::Sync(Arc::new(listener)))
    }

    fn listen(&self, listener: Listener) -> Subscription {
        let mut inner = self.lock();
        let id = inner.next_listener_id;
        inner.next_listener_id += 1;
        inner.listeners.insert(id, listener);
        Subscription {
            agent: self.downgrade(),
            id,
        }
    }

    /// Prompt with text, one message object, or an array of message objects.
    pub async fn prompt(&self, input: impl Into<Value>) -> Result<(), String> {
        match input.into() {
            Value::String(text) => self.prompt_with_images(text, Vec::new()).await,
            Value::Array(batch) => self.run(Some(batch)).await,
            message => self.run(Some(vec![message])).await,
        }
    }

    pub async fn prompt_with_images(
        &self,
        text: impl Into<String>,
        images: Vec<Value>,
    ) -> Result<(), String> {
        let mut content = Vec::with_capacity(1 + images.len());
        let mut block = json!({ "type": "text" });
        block["text"] = Value::String(text.into());
        content.push(block);
        content.extend(images);
        let mut prompt = json!({ "role": "user", "timestamp": now_ms() });
        prompt["content"] = Value::Array(content);
        self.run(Some(vec![prompt])).await
    }

    pub async fn continue_run(&self) -> Result<(), String> {
        self.run(None).await
    }

    async fn run(&self, prompts: Option<Messages>) -> Result<(), String> {
        let signal = CancellationToken::new();
        // Validate and consume any fallback input in the same critical section
        // that reserves the run. A competing caller never sees a drained queue.
        let (prompts, skip_initial_poll, context, config) = {
            let mut inner = self.lock();
            if inner.active.is_some() {
                return Err(if prompts.is_some() {
                    "Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion."
                } else {
                    "Agent is already processing. Wait for completion before continuing."
                }.into());
            }
            let (prompts, skip) = match prompts {
                Some(prompts) => (Some(prompts), false),
                None => inner.continuation()?,
            };
            let state = &inner.state;
            let context = SharedContext {
                messages: state.messages.clone(),
                tools: state.tools.clone(),
            };
            let mut config = inner.config.clone();
            config.model = state.model.clone();
            if state.thinking_level == "off" {
                if let Some(options) = config.options.as_object_mut() {
                    options.remove("reasoning");
                }
            } else {
                config.options["reasoning"] = Value::String(state.thinking_level.clone());
            }
            inner.active = Some(ActiveRun {
                signal: signal.clone(),
                idle: CancellationToken::new(),
            });
            inner.state.is_streaming = true;
            inner.state.streaming_message = None;
            inner.state.error_message = None;
            (prompts, skip, context, config)
        };
        let mut run = RunGuard {
            agent: self,
            completed: false,
        };
        let result = run_for_agent(
            prompts,
            context,
            config,
            self,
            signal.clone(),
            skip_initial_poll,
        )
        .await;
        let result = match result {
            Ok(_) => Ok(()),
            Err(error) => self.handle_failure(error, signal.is_cancelled()).await,
        };
        run.completed = true;
        result
    }

    async fn handle_failure(&self, error: String, aborted: bool) -> Result<(), String> {
        let model = self.lock().state.model.clone();
        let message = Message::from(json!({
            "role": "assistant",
            "content": [{ "type": "text", "text": "" }],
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
            "stopReason": if aborted { "aborted" } else { "error" },
            "errorMessage": error,
            "timestamp": now_ms()
        }));
        for event in [
            AgentEvent::MessageStart(&message),
            AgentEvent::MessageEnd(&message),
            AgentEvent::TurnEnd {
                message: &message,
                tool_results: &[],
            },
            AgentEvent::AgentEnd(std::slice::from_ref(&message)),
        ] {
            AgentSink(self).emit(event).await?;
        }
        Ok(())
    }
}

// Only the loop driving this agent may commit events to the live state.
pub(crate) struct AgentSink<'a>(pub(crate) &'a Agent);

impl EventSink for AgentSink<'_> {
    async fn emit(&self, event: AgentEvent<'_>) -> Result<(), String> {
        let (signal, mut id, mut listener) = {
            let mut inner = self.0.lock();
            let Inner {
                active,
                state,
                listeners,
                ..
            } = &mut *inner;
            let run = active
                .as_ref()
                .ok_or("Agent listener invoked outside active run")?;
            state.reduce(event);
            let Some((&id, listener)) = listeners.first_key_value() else {
                return Ok(());
            };
            (run.signal.clone(), id, listener.clone())
        };
        loop {
            match listener {
                Listener::Typed(f) => f(event, &signal),
                Listener::Sync(f) => f(event.to_json(), signal.clone()),
                Listener::Async(f) => f((event.to_json(), signal.clone())).await?,
            }
            // Look up the next listener again in case an earlier callback
            // removed it. Never hold the agent lock while invoking user code.
            let inner = self.0.lock();
            let Some((&next_id, next)) = inner.listeners.range((Excluded(id), Unbounded)).next()
            else {
                return Ok(());
            };
            id = next_id;
            listener = next.clone();
        }
    }
}
