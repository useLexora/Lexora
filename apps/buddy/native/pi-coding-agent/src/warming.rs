//! Prompt-cache refreshes scoped to an active Buddy run, including tool waits.
//! Wrap the real provider once, then drive the whole agent future with
//! [CacheWarmer::run]. Dropping that future also drops the timer and warm call.
use futures::StreamExt;
use lexora_agent_core::{
    DeltaStreamFn, ProviderEvent, Request, StopReason, callback, collect_provider_message,
};
use lexora_pi_ai::calculate_cost;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    future::Future,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, sleep_until},
};

pub const HORIZON: Duration = Duration::from_secs(3600);
const MIN_SAVINGS: f64 = 0.05;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WarmingMode {
    #[default]
    Off,
    Streaming,
}

/// The status values used by getBuddyCacheWarmingStatus.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WarmingStatus {
    Off,
    Idle,
    Waiting,
    Unsupported,
    Unavailable,
    Expired,
    Uneconomic,
    Stopped,
    Scheduled,
    Refreshing,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WarmUsage {
    pub provider: String,
    pub model: String,
    pub usage: Value,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Decision {
    pub warm_cost: f64,
    pub miss_cost: f64,
    pub expected_savings: f64,
}

impl Decision {
    pub fn profitable(self) -> bool {
        self.expected_savings >= MIN_SAVINGS
    }
}

/// Streaming continuation probability is 1. Apply the same volume tiers as
/// the provider, charging a write on a miss only when writes are priced.
pub fn evaluate(model: &Value, prompt_tokens: u64) -> Option<Decision> {
    let rates = &model["cost"];
    if prompt_tokens == 0 {
        return None;
    }
    let price = |usage: Value| calculate_cost(rates, &usage, 1.0, None)["total"].as_f64();
    let hit = price(json!({"cacheRead": prompt_tokens}))?;
    let miss = if rates["cacheWrite"].as_f64().unwrap_or_default() > 0. {
        price(json!({"cacheWrite": prompt_tokens}))?
    } else {
        price(json!({"input": prompt_tokens}))?
    };
    if hit <= 0. && miss <= 0. {
        return None;
    }
    // pi-ai sends at least 16 max_output_tokens on the Responses wire.
    let output = if matches!(
        model["api"].as_str(),
        Some("openai-responses" | "azure-openai-responses")
    ) {
        16
    } else {
        1
    };
    let warm_cost = price(json!({"cacheRead": prompt_tokens, "output": output}))?;
    let miss_cost = (miss - hit).max(0.);
    Some(Decision {
        warm_cost,
        miss_cost,
        expected_savings: miss_cost - warm_cost,
    })
}

fn prompt_tokens(usage: &Value) -> u64 {
    ["input", "cacheRead", "cacheWrite"]
        .into_iter()
        .filter_map(|k| usage[k].as_u64())
        .fold(0, u64::saturating_add)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Schedule {
    pub delay: Duration,
    pub margin: Duration,
}

/// Keep half of the original TTL margin for dispatch, even after sleep.
pub fn schedule(request: &Request) -> Option<Schedule> {
    let opts = &request.options;
    let reasoning = opts["reasoning"]
        .as_str()
        .or_else(|| opts["reasoningEffort"].as_str())
        .unwrap_or("off");
    let tier = match opts["cacheRetention"].as_str() {
        None if opts["env"]["PI_CACHE_RETENTION"] == "long" => "long",
        None | Some("short") => "short",
        Some("long") => "long",
        _ => return None,
    };
    let subscription = opts["apiKey"]
        .as_str()
        .is_some_and(|key| !key.is_empty() && !key.starts_with("sk-"));
    schedule_for(&request.model, reasoning, tier, subscription)
}

/// A host can check replay safety without copying prompts or credentials.
pub fn schedule_for(
    model: &Value,
    reasoning: &str,
    tier: &str,
    subscription: bool,
) -> Option<Schedule> {
    if !matches!(tier, "short" | "long") {
        return None;
    }
    let thinking =
        reasoning != "off" || lexora_pi_ai::clamp_thinking_level(model, reasoning) != "off";
    // Budget-based thinking can raise max_tokens. Subscription routes omit
    // the cap entirely, so neither may be used for a background request.
    match model["api"].as_str() {
        Some("anthropic-messages")
            if thinking && model["compat"]["forceAdaptiveThinking"] != true =>
        {
            return None;
        }
        Some("bedrock-converse-stream") if thinking => return None,
        Some("openai-codex-responses") => return None,
        Some("openai-responses" | "azure-openai-responses")
            if model["compat"]["supportsMaxOutputTokens"] == false
                || (model["provider"] == "openai"
                    && model["baseUrl"] == "https://api.openai.com/v1"
                    && subscription) =>
        {
            return None;
        }
        _ => {}
    }
    let ttl = model["promptCache"][tier].as_u64()?.checked_mul(1000)?;
    let delay = (ttl.checked_sub(10000)?).min(ttl - ttl / 10);
    (delay > 0).then(|| Schedule {
        delay: Duration::from_millis(delay),
        margin: Duration::from_millis((ttl - delay) / 2),
    })
}

struct Replay {
    stream: DeltaStreamFn,
    request: Request,
    schedule: Schedule,
    started: Instant,
    tokens: AtomicU64,
}

impl Replay {
    fn observe(&self, event: &ProviderEvent) {
        let usage = match event {
            ProviderEvent::Finish {
                reason: StopReason::Error | StopReason::Aborted,
                ..
            }
            | ProviderEvent::Error { .. } => return self.request.signal.cancel(),
            ProviderEvent::Finish {
                usage: Some(usage), ..
            } => usage,
            ProviderEvent::Done { message }
                if matches!(message["stopReason"].as_str(), Some("error" | "aborted")) =>
            {
                return self.request.signal.cancel();
            }
            ProviderEvent::Done { message } => &message["usage"],
            _ => return,
        };
        self.tokens.store(prompt_tokens(usage), Ordering::Relaxed);
    }

    fn decision(&self) -> Option<Decision> {
        evaluate(&self.request.model, self.tokens.load(Ordering::Relaxed))
    }

    async fn warm(&self) -> Option<WarmUsage> {
        let events = (self.stream)(self.request.clone()).await.ok()?;
        let mut message =
            collect_provider_message(events, &self.request.model, &self.request.signal)
                .await
                .ok()?;
        if matches!(message["stopReason"].as_str(), Some("error" | "aborted"))
            || !message["usage"].is_object()
        {
            return None;
        }
        Some(WarmUsage {
            provider: message["provider"]
                .as_str()
                .or_else(|| self.request.model["provider"].as_str())?
                .into(),
            model: message["responseModel"]
                .as_str()
                .or_else(|| message["model"].as_str())
                .or_else(|| self.request.model["id"].as_str())?
                .into(),
            usage: message["usage"].take(),
        })
    }
}

// Only the last real request can still be current. A watch channel bounds
// retention even if many requests finish in a single poll of the agent.
type Sender = watch::Sender<Option<Arc<Replay>>>;
struct State {
    mode: WarmingMode,
    status: WarmingStatus,
    sender: Option<Sender>,
}

impl State {
    fn stop(&mut self, status: WarmingStatus) {
        self.status = status;
        if let Some(sender) = &self.sender
            && let Some(prev) = sender.send_replace(None)
        {
            prev.request.signal.cancel();
        }
    }
}

#[derive(Clone)]
pub struct CacheWarmer {
    state: Arc<Mutex<State>>,
    on_warmed: Arc<dyn Fn(WarmUsage) + Send + Sync>,
}

struct Run<'a>(&'a CacheWarmer, Sender);
impl Drop for Run<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock();
        if state
            .sender
            .as_ref()
            .is_some_and(|s| s.same_channel(&self.1))
        {
            state.stop(WarmingStatus::Idle);
            state.sender = None;
        }
    }
}

impl CacheWarmer {
    pub fn new(mode: WarmingMode, on_warmed: impl Fn(WarmUsage) + Send + Sync + 'static) -> Self {
        Self {
            state: Arc::new(Mutex::new(State {
                mode,
                status: WarmingStatus::Idle,
                sender: None,
            })),
            on_warmed: Arc::new(on_warmed),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn status(&self) -> WarmingStatus {
        let state = self.lock();
        if state.mode == WarmingMode::Off {
            return WarmingStatus::Off;
        }
        if let Some(sender) = &state.sender
            && let Some(replay) = sender.borrow().as_ref()
        {
            if replay.request.signal.is_cancelled() {
                return WarmingStatus::Stopped;
            }
            if state.status == WarmingStatus::Scheduled && replay.decision().is_none() {
                return WarmingStatus::Unavailable;
            }
        }
        state.status
    }

    pub fn set_mode(&self, mode: WarmingMode) {
        let mut state = self.lock();
        if state.mode != mode {
            state.mode = mode;
            let next = if state.sender.is_some() {
                WarmingStatus::Waiting
            } else {
                WarmingStatus::Idle
            };
            state.stop(next);
        }
    }

    pub fn cancel(&self) {
        self.lock().stop(WarmingStatus::Stopped)
    }

    fn start(&self, original: &Request, stream: &DeltaStreamFn) -> Option<Arc<Replay>> {
        let mut state = self.lock();
        if state.mode == WarmingMode::Off || state.sender.is_none() {
            return None;
        }
        state.stop(WarmingStatus::Unsupported);
        let schedule = schedule(original)?;
        if schedule.delay > HORIZON || original.signal.is_cancelled() {
            state.status = WarmingStatus::Stopped;
            return None;
        }
        let mut request = original.clone();
        request.signal = original.signal.child_token();
        if !request.options.is_object() {
            request.options = json!({})
        }
        request.options["maxTokens"] = 1.into();
        request.options["maxRetries"] = 0.into();
        request.options["disableContinuation"] = true.into();
        let tokens = request
            .messages
            .iter()
            .rev()
            .find(|m| m["role"] == "assistant")
            .map_or(0, |m| prompt_tokens(&m["usage"]));
        let replay = Arc::new(Replay {
            stream: stream.clone(),
            request,
            schedule,
            started: Instant::now(),
            tokens: AtomicU64::new(tokens),
        });
        state.status = WarmingStatus::Scheduled;
        state.sender.as_ref()?.send_replace(Some(replay.clone()));
        Some(replay)
    }

    /// Forward the original typed events directly. Only real terminal usage
    /// updates the input size used for later decisions, never a replay.
    pub fn wrap(&self, stream: DeltaStreamFn) -> DeltaStreamFn {
        let owner = self.clone();
        callback(move |req: Request| {
            let replay = owner.start(&req, &stream);
            let result = stream(req);
            async move {
                let Some(replay) = replay else {
                    return result.await;
                };
                let events = result
                    .await
                    .inspect_err(|_| replay.request.signal.cancel())?;
                Ok(events.inspect(move |event| replay.observe(event)).boxed())
            }
        })
    }

    /// Race the timer and provider call against the entire agent run.
    /// No task is spawned. Completion wins ties with timers and warm results.
    pub async fn run<F: Future>(&self, future: F) -> F::Output {
        let (sender, mut receiver) = watch::channel(None);
        {
            let mut state = self.lock();
            state.stop(WarmingStatus::Waiting);
            state.sender = Some(sender.clone());
        }
        let _guard = Run(self, sender);
        let drive = async {
            while receiver.changed().await.is_ok() {
                let replay = receiver.borrow_and_update().clone();
                if let Some(replay) = replay {
                    tokio::select! {
                        biased;
                        _ = replay.request.signal.cancelled() => {},
                        _ = self.refresh(&replay) => {},
                    }
                }
            }
        };
        tokio::pin!(future);
        tokio::select! {
            biased;
            result = &mut future => result,
            _ = drive => future.await,
        }
    }

    async fn refresh(&self, replay: &Replay) {
        let mut since = replay.started;
        let deadline = since + HORIZON;
        let status = |next| {
            let mut state = self.lock();
            if !replay.request.signal.is_cancelled() {
                state.status = next;
            }
        };
        loop {
            let due = since + replay.schedule.delay;
            if due > deadline {
                return status(WarmingStatus::Stopped);
            }
            status(WarmingStatus::Scheduled);
            sleep_until(due).await;
            let now = Instant::now();
            if now > deadline || now > due + replay.schedule.margin {
                return status(WarmingStatus::Expired);
            }
            let Some(decision) = replay.decision() else {
                return status(WarmingStatus::Unavailable);
            };
            if !decision.profitable() {
                return status(WarmingStatus::Uneconomic);
            }
            status(WarmingStatus::Refreshing);
            if replay.request.signal.is_cancelled() {
                return;
            }
            if let Some(usage) = replay.warm().await
                && !replay.request.signal.is_cancelled()
            {
                (self.on_warmed)(usage);
            }
            since = Instant::now();
        }
    }
}
