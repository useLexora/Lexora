//! The headless AgentSession used by Buddy. Execution stays in lexora-agent-core.
//! The session owns the journal, model selection, request projection and recovery.
mod context;
pub mod hosted;
mod run;

use crate::{
    compaction::{self, CompactionResult, CompactionSettings, ContextUsageEstimate},
    journal::{JournalError, SessionManager, convert_to_llm},
    resources::{Resources, hide_declarations, section_patch},
    retry::{RetryPolicy, message_overflow, retryable_error},
    warming::{CacheWarmer, WarmingMode, WarmingStatus},
};
use lexora_agent_core::{
    Agent, AgentEvent, AgentInitialState, AgentOptions, Config, History, Messages, Request,
    Subscription, Tool, Turn, TurnUpdate, WeakAgent, callback, now_ms,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
};
use tokio_util::sync::CancellationToken;

#[derive(Debug, thiserror::Error)]
pub enum SessionError {
    #[error(transparent)]
    Journal(#[from] JournalError),
    #[error("Session is already active")]
    Busy,
    #[error("Session has been shut down")]
    Closed,
    #[error("Operation aborted")]
    Aborted,
    #[error("No messages to compact")]
    Empty,
    #[error("{0}")]
    Runtime(String),
}

type Result<T> = std::result::Result<T, SessionError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Running,
    Retrying,
    Compacting,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionReason {
    Manual,
    Threshold,
    Overflow,
}

#[derive(Debug, Clone, Copy)]
enum Trigger {
    Manual,
    Threshold,
    RetryOverflow,
    CompletedOverflow,
}

impl Trigger {
    fn reason(self) -> CompactionReason {
        match self {
            Self::Manual => CompactionReason::Manual,
            Self::Threshold => CompactionReason::Threshold,
            Self::RetryOverflow | Self::CompletedOverflow => CompactionReason::Overflow,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub enum SessionEvent<'a> {
    Start {
        resumed: bool,
    },
    Agent(AgentEvent<'a>),
    Settled,
    EntryAppended(&'a Value),
    RetryStart {
        attempt: u32,
        limit: Option<u32>,
        delay_ms: u64,
        error: &'a str,
    },
    RetryEnd {
        attempts: u32,
        success: bool,
    },
    CompactionStart {
        reason: CompactionReason,
        automatic: bool,
    },
    CompactionEnd {
        reason: CompactionReason,
        will_retry: bool,
        result: Option<&'a CompactionResult>,
        error: Option<&'a str>,
        success: bool,
        aborted: bool,
    },
    ModelSelected {
        model: &'a Value,
        thinking_level: &'a str,
    },
    Shutdown {
        reload: bool,
    },
}

pub type Observer = Arc<dyn for<'a> Fn(SessionEvent<'a>) + Send + Sync>;

#[derive(Clone, Default)]
pub struct SessionOptions {
    /// Hooks are the integration points for tool policy, approval, context and payload transforms.
    pub config: Config,
    pub thinking_level: Option<String>,
    pub tools: Vec<Tool>,
    pub resources: Resources,
    pub retry: RetryPolicy,
    pub warming: WarmingMode,
    pub compaction: CompactionSettings,
    pub observer: Option<Observer>,
}

#[derive(Clone, Copy, Debug)]
pub enum Queue {
    Steering,
    FollowUp,
}

struct Operation {
    phase: Phase,
    cancel: CancellationToken,
    settled: CancellationToken,
    wake_retry: Option<CancellationToken>,
}

impl Default for Operation {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            cancel: CancellationToken::new(),
            settled: CancellationToken::new(),
            wake_retry: None,
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct Guard<'a>(&'a Mutex<Operation>, CancellationToken);
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        let mut op = lock(self.0);
        op.phase = Phase::Idle;
        op.wake_retry = None;
        op.settled.cancel();
    }
}

struct JournalState {
    tree: SessionManager,
    failure: Option<JournalError>,
    last_reply: Option<String>,
    completed_step: bool,
}

impl JournalState {
    fn persist(&mut self, message: &Value) -> std::result::Result<(), JournalError> {
        let id = if message["role"] == "custom" {
            self.tree.append_custom_message_entry(
                message["customType"].as_str().unwrap_or_default(),
                message["content"].clone(),
                message["display"].as_bool().unwrap_or(false),
                message.get("details").cloned(),
            )?
        } else {
            self.tree.append_message(message.clone())?
        };
        self.completed_step |= message["role"] == "toolResult";
        if message["role"] == "assistant" {
            self.last_reply = Some(id);
        }
        Ok(())
    }
}

pub struct AgentSession {
    agent: Agent,
    state: Arc<RunContext>,
    warmer: CacheWarmer,
    resources: Resources,
    tools: Vec<Tool>,
    active: Vec<Tool>,
    cwd: String,
}

struct Selection {
    model: Value,
    thinking: String,
}

/// Shared with the between-turn hook. Never hold a lock while calling host code.
struct RunContext {
    journal: Mutex<JournalState>,
    operation: Mutex<Operation>,
    selected: Mutex<Selection>,
    pending: Mutex<Option<Selection>>,
    config: Config,
    observer: Option<Observer>,
    retry: Mutex<RetryPolicy>,
    compaction: CompactionSettings,
}

fn validate_model(model: &Value) -> Result<()> {
    if ["provider", "id"]
        .iter()
        .any(|k| model[*k].as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err(SessionError::Runtime("No model selected".into()));
    }
    Ok(())
}

fn tool_name(tool: &Tool) -> &str {
    tool.declaration["name"].as_str().unwrap_or_default()
}

impl AgentSession {
    pub fn new(mut tree: SessionManager, mut opts: SessionOptions) -> Result<Self> {
        let mut names = HashSet::new();
        for tool in &opts.tools {
            let name = tool_name(tool);
            if name.trim().is_empty() || !names.insert(name) {
                return Err(SessionError::Runtime(format!(
                    "Missing or duplicate tool: {name}"
                )));
            }
        }
        let config = &mut opts.config;
        validate_model(&config.model)?;
        if config.delta_stream.is_none() && config.stream.is_none() {
            return Err(SessionError::Runtime("A model runtime is required".into()));
        }
        let ctx = tree.build_context()?;
        let resumed = !ctx.messages.is_empty();
        let thinking = lexora_pi_ai::clamp_thinking_level(
            &config.model,
            opts.thinking_level
                .as_deref()
                .unwrap_or(&ctx.thinking_level),
        )
        .to_owned();
        let cwd = tree.cwd().to_owned();
        opts.resources
            .render(&cwd, &config.model, &opts.tools)
            .map_err(SessionError::Runtime)?;
        if !config.options.is_object() {
            config.options = json!({});
        }
        config.options["sessionId"] = tree.session_id().into();
        config.options["maxRetries"] = 0.into();
        let prev = config.convert_to_llm.take();
        let hidden = Arc::new(opts.resources.hidden_tools.clone());
        config.convert_to_llm = Some(callback(move |mut messages: Messages| {
            let prev = prev.clone();
            hide_declarations(&mut messages, &hidden);
            async move {
                let raw = if let Some(f) = prev {
                    f(messages).await?
                } else {
                    messages
                };
                if raw.iter().all(|m| {
                    matches!(
                        m["role"].as_str(),
                        Some("user" | "system" | "assistant" | "toolResult")
                    )
                }) {
                    Ok(raw)
                } else {
                    Ok(convert_to_llm(&raw))
                }
            }
        }));
        if !resumed {
            tree.append_model_change(
                config.model["provider"].as_str().unwrap_or_default(),
                config.model["id"].as_str().unwrap_or_default(),
            )?;
            tree.append_thinking_level_change(&thinking)?;
        } else if !tree
            .branch_entries()
            .iter()
            .any(|e| e["type"] == "thinking_level_change")
            || ctx.thinking_level != thinking
        {
            tree.append_thinking_level_change(&thinking)?;
        }
        let state = Arc::new(RunContext {
            journal: Mutex::new(JournalState {
                tree,
                failure: None,
                last_reply: None,
                completed_step: false,
            }),
            selected: Mutex::new(Selection {
                model: config.model.clone(),
                thinking: thinking.clone(),
            }),
            pending: Mutex::default(),
            operation: Mutex::default(),
            config: config.clone(),
            observer: opts.observer,
            retry: Mutex::new(opts.retry),
            compaction: opts.compaction,
        });
        let owner = state.clone();
        let warmer = CacheWarmer::new(opts.warming, move |warm| {
            let entry = {
                let mut log = lock(&owner.journal);
                if log.failure.is_some() {
                    return;
                }
                if let Err(err) =
                    log.tree
                        .append_usage("cache_warm", &warm.provider, &warm.model, warm.usage)
                {
                    log.failure = Some(err);
                    return;
                }
                log.tree.leaf_entry().cloned()
            };
            if let Some(e) = entry {
                owner.emit(SessionEvent::EntryAppended(&e));
            }
        });
        if let Some(stream) = config.delta_stream.take() {
            config.delta_stream = Some(warmer.wrap(stream));
        }
        let handle = Arc::new(OnceLock::<WeakAgent>::new());
        let agent_ref = handle.clone();
        let owner = state.clone();
        let prepare = config.prepare_next_turn.take();
        config.prepare_next_turn = Some(callback(move |turn: Turn| {
            let owner = owner.clone();
            let prepare = prepare.clone();
            let agent = agent_ref.get().and_then(WeakAgent::upgrade);
            async move {
                let agent = agent.ok_or("Session has ended")?;
                owner.next_turn(&agent, turn, prepare).await
            }
        }));
        let agent = Agent::new(AgentOptions {
            initial_state: AgentInitialState {
                model: config.model.clone(),
                thinking_level: thinking.clone(),
                messages: ctx.messages,
                ..Default::default()
            },
            config: std::mem::take(config),
            ..Default::default()
        })
        .map_err(SessionError::Runtime)?;
        agent.set_tools(opts.tools.clone());
        let _ = handle.set(agent.downgrade());
        let writer = state.clone();
        agent.subscribe_typed(move |event, signal| {
            if let AgentEvent::MessageEnd(m) = event {
                let mut state = lock(&writer.journal);
                if state.failure.is_none()
                    && let Err(e) = state.persist(m.as_value())
                {
                    state.failure = Some(e);
                    signal.cancel();
                }
            }
            if let Some(notify) = &writer.observer {
                notify(SessionEvent::Agent(event));
            }
        });
        let s = Self {
            agent,
            state,
            warmer,
            resources: opts.resources,
            active: opts.tools.clone(),
            tools: opts.tools,
            cwd,
        };
        s.emit(SessionEvent::Start { resumed });
        Ok(s)
    }

    fn emit(&self, event: SessionEvent<'_>) {
        self.state.emit(event);
    }

    pub fn warming_status(&self) -> WarmingStatus {
        self.warmer.status()
    }

    pub fn set_warming(&self, mode: WarmingMode) {
        self.warmer.set_mode(mode);
    }

    fn begin(&self, phase: Phase) -> Result<Guard<'_>> {
        let mut op = lock(&self.state.operation);
        match op.phase {
            Phase::Idle => {}
            Phase::Closed => return Err(SessionError::Closed),
            _ => return Err(SessionError::Busy),
        }
        *op = Operation {
            phase,
            ..Default::default()
        };
        Ok(Guard(&self.state.operation, op.cancel.clone()))
    }

    pub fn phase(&self) -> Phase {
        lock(&self.state.operation).phase
    }

    pub fn history(&self) -> History {
        self.agent.history()
    }

    pub fn model(&self) -> Value {
        self.state.model()
    }

    pub fn thinking_level(&self) -> String {
        lock(&self.state.selected).thinking.clone()
    }

    /// Synchronous read under the journal lock. Do not call session methods inside the closure.
    pub fn inspect<R>(&self, read: impl FnOnce(&SessionManager) -> R) -> R {
        self.state.inspect(read)
    }

    pub fn subscribe(
        &self,
        observer: impl Fn(AgentEvent<'_>, &CancellationToken) + Send + Sync + 'static,
    ) -> Subscription {
        self.agent.subscribe_typed(observer)
    }

    /// Flush pending journal setup and request durable storage from the filesystem.
    pub fn sync(&self) -> Result<()> {
        lock(&self.state.journal).tree.sync()?;
        Ok(())
    }

    pub fn active_tools(&self) -> impl Iterator<Item = &str> {
        self.active.iter().map(tool_name)
    }

    pub fn set_active_tools(&mut self, names: &[&str]) -> Result<()> {
        let mut chosen = Vec::new();
        let mut seen = HashSet::new();
        for &name in names {
            if !seen.insert(name) {
                continue;
            }
            let t = self
                .tools
                .iter()
                .find(|t| tool_name(t) == name)
                .ok_or_else(|| SessionError::Runtime(format!("Unknown tool: {name}")))?;
            chosen.push(t.clone());
        }
        self.agent.set_tools(chosen.clone());
        self.active = chosen;
        Ok(())
    }

    pub fn set_sections(&mut self, sections: Vec<(String, String)>) {
        self.resources.sections = sections;
    }

    pub fn set_retry(&mut self, policy: RetryPolicy) {
        *lock(&self.state.retry) = policy;
    }

    /// A running model owns its response and tool calls. Apply the new selection
    /// before the next request, even if it wakes a retry sleep.
    pub fn schedule_model(&self, model: Value, level: &str) -> Result<()> {
        if self.phase() == Phase::Closed {
            return Err(SessionError::Closed);
        }
        validate_model(&model)?;
        let config = &self.state.config;
        if ["provider", "baseUrl", "api"]
            .iter()
            .any(|key| model[*key] != config.model[*key])
            && [
                "apiKey",
                "headers",
                "accessToken",
                "bearerToken",
                "env",
                "azureBaseUrl",
                "azureResourceName",
            ]
            .iter()
            .any(|k| !config.options[*k].is_null())
        {
            return Err(SessionError::Runtime(
                "Static credentials cannot change endpoints".into(),
            ));
        }
        let thinking = lexora_pi_ai::clamp_thinking_level(&model, level).to_owned();
        *lock(&self.state.pending) = Some(Selection { model, thinking });
        self.warmer.cancel();
        self.wake_retry();
        Ok(())
    }

    pub fn set_model(&mut self, model: Value, level: &str) -> Result<()> {
        self.schedule_model(model, level)?;
        self.state.select(&self.agent)?;
        Ok(())
    }

    pub fn branch(&mut self, id: &str) -> Result<()> {
        lock(&self.state.journal).tree.branch(id)?;
        self.agent.clear_all_queues();
        self.refresh_context()
    }

    pub fn refresh_context(&mut self) -> Result<()> {
        self.reload()
    }

    fn reload(&self) -> Result<()> {
        let ctx = lock(&self.state.journal).tree.build_context()?;
        self.agent.set_messages(ctx.messages);
        Ok(())
    }

    pub fn context_usage(&self) -> Option<ContextUsageEstimate> {
        self.state.context_usage()
    }

    pub fn has_pending_input(&self) -> bool {
        self.agent.has_queued_messages()
    }

    pub fn queue(&self, mode: Queue, message: Value) -> Result<()> {
        let op = lock(&self.state.operation);
        if op.phase == Phase::Closed {
            return Err(SessionError::Closed);
        }
        if !matches!(message["role"].as_str(), Some("user" | "custom")) {
            return Err(SessionError::Runtime(
                "Expected user or custom input".into(),
            ));
        }
        match mode {
            Queue::Steering => self.agent.steer(message),
            Queue::FollowUp => self.agent.follow_up(message),
        }
        Ok(())
    }

    pub fn abort(&self) {
        lock(&self.state.operation).cancel.cancel();
        self.warmer.cancel();
        self.agent.clear_all_queues();
        self.agent.abort();
    }

    /// Wake backoff when the host's per-request model selection changes.
    pub fn wake_retry(&self) {
        if let Some(wake) = &lock(&self.state.operation).wake_retry {
            wake.cancel()
        }
    }

    pub async fn wait_for_idle(&self) {
        let settled = {
            let op = lock(&self.state.operation);
            if matches!(op.phase, Phase::Idle | Phase::Closed) {
                return;
            }
            op.settled.clone()
        };
        settled.cancelled().await
    }

    pub fn shutdown(&mut self, reload: bool) {
        if self.phase() != Phase::Closed {
            self.agent.clear_all_queues();
            lock(&self.state.operation).phase = Phase::Closed;
            self.emit(SessionEvent::Shutdown { reload });
        }
    }
}
