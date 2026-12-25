use futures::{
    future::BoxFuture,
    stream::{self, BoxStream},
};
use serde_json::{Value, json};
use std::{
    future::Future,
    sync::{Arc, OnceLock, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;

/// Open-ended JSON preserves provider-specific blocks and custom message roles.
pub type Messages = Vec<Value>;
pub type Callback<I, O> = Arc<dyn Fn(I) -> BoxFuture<'static, Result<O, String>> + Send + Sync>;
pub fn callback<I, O, F, Fut>(f: F) -> Callback<I, O>
where
    F: Fn(I) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<O, String>> + Send + 'static,
{
    Arc::new(move |input| Box::pin(f(input)))
}

pub type Sink = Callback<Value, ()>;
pub fn discard() -> Sink {
    callback(|_| async { Ok(()) })
}

pub type StreamFn = Callback<Request, Response>;

static DEFAULT_STREAM: RwLock<Option<StreamFn>> = RwLock::new(None);
pub fn set_default_stream_fn(f: Option<StreamFn>) {
    let old = std::mem::replace(&mut *DEFAULT_STREAM.write().unwrap(), f);
    drop(old);
}

pub fn get_default_stream_fn() -> Result<StreamFn, String> {
    DEFAULT_STREAM.read().unwrap().clone().ok_or_else(||"No default stream function configured. Pass streamFn explicitly or call setDefaultStreamFn().".into())
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn pi_attribution() -> Value {
    json!({ "name": "pi", "url": "https://pi.dev", "categories": ["cli-agent"] })
}

#[derive(Clone)]
pub struct Request {
    pub model: Value,
    /// Shared with the transcript when no conversion is required.
    pub messages: crate::History,
    pub options: Value,
    pub signal: CancellationToken,
    pub on_provider_stream_event: Option<Callback<(Value, Value), ()>>,
    pub on_payload: Option<Callback<(Value, Value), Value>>,
    pub on_response: Option<Callback<(Value, Value), ()>>,
}

/// A provider emits pi assistant events. Terminal payloads use done.message or error.error.
/// A separately supplied result takes precedence, including for streams without a terminal event.
pub struct Response {
    pub events: BoxStream<'static, Value>,
    pub result: Option<Value>,
}

impl Response {
    pub fn complete(message: Value) -> Self {
        let error = matches!(message["stopReason"].as_str(), Some("aborted" | "error"));
        let mut event = json!({
            "type": if error { "error" } else { "done" },
            "reason": message["stopReason"]
        });
        event[if error { "error" } else { "message" }] = message;
        Self {
            events: Box::pin(stream::iter([event])),
            result: None,
        }
    }

    pub fn from_events(events: Vec<Value>, result: Value) -> Self {
        Self {
            events: Box::pin(stream::iter(events)),
            result: Some(result),
        }
    }
}

#[derive(Clone, Default)]
pub struct Context {
    pub messages: Messages,
    pub tools: Vec<Tool>,
}

pub type TypedPrepare<P> = Arc<dyn Fn(Value) -> Result<P, String> + Send + Sync>;
pub type PrepareArguments = TypedPrepare<Value>;
type CachedValidator = OnceLock<(Value, Result<jsonschema::Validator, String>)>;
#[derive(Clone)]
pub struct Tool {
    pub declaration: Value,
    pub sequential: bool,
    pub prepare: Option<PrepareArguments>,
    /// An asynchronous host may need to adapt the raw arguments before validation.
    pub prepare_host: Option<Callback<Value, Value>>,
    pub execute: Callback<Invocation, Value>,
    pub(crate) validator: Arc<CachedValidator>,
}

impl Tool {
    pub fn new(
        name: impl Into<String>,
        parameters: Value,
        execute: Callback<Invocation, Value>,
    ) -> Self {
        let mut declaration = json!({ "name": name.into(), "description": "" });
        declaration["parameters"] = parameters;
        Self {
            declaration,
            sequential: false,
            prepare: None,
            prepare_host: None,
            execute,
            validator: Arc::default(),
        }
    }

    /// Generate the model schema and type-check both preparation and execution from the same Rust type.
    pub fn typed<P>(
        name: impl Into<String>,
        prepare: Option<TypedPrepare<P>>,
        execute: Callback<(Invocation, P), Value>,
    ) -> Self
    where
        P: schemars::JsonSchema + serde::Serialize + serde::de::DeserializeOwned + Send + 'static,
    {
        let schema = serde_json::to_value(schemars::schema_for!(P)).expect("serializable schema");
        let mut tool = Self::new(
            name,
            schema,
            callback(move |inv: Invocation| {
                let execute = execute.clone();
                async move {
                    let params =
                        serde_json::from_value(inv.args.clone()).map_err(|err| err.to_string())?;
                    execute((inv, params)).await
                }
            }),
        );
        if let Some(f) = prepare {
            tool.prepare = Some(Arc::new(move |v| {
                serde_json::to_value(f(v)?).map_err(|e| e.to_string())
            }));
        }
        tool
    }
}

impl std::fmt::Debug for Tool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Tool")
            .field("declaration", &self.declaration)
            .field("sequential", &self.sequential)
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub struct Invocation {
    pub id: String,
    pub args: Value,
    pub signal: CancellationToken,
    pub update: Arc<dyn Fn(Value) + Send + Sync>,
}

#[derive(Clone)]
pub struct Turn {
    pub message: Value,
    pub tool_results: Messages,
    pub context: Context,
    pub new_messages: Messages,
    pub signal: CancellationToken,
}

#[derive(Clone)]
pub struct Prepare {
    pub context: Context,
    pub model: Value,
    pub thinking_level: String,
    pub signal: CancellationToken,
}

#[derive(Clone, Default)]
pub struct TurnUpdate {
    pub context: Option<Context>,
    pub messages: Messages,
    pub model: Option<Value>,
    pub thinking_level: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Decision {
    #[default]
    Default,
    Continue,
    End,
}

#[derive(Clone)]
pub struct Hook {
    pub assistant_message: Value,
    pub tool_call: Value,
    pub args: Value,
    pub context: Context,
    pub signal: CancellationToken,
    pub result: Value,
    pub is_error: bool,
}

/// A host that already has the live assistant message and transcript can
/// authorize calls and patch results without receiving copies of either.
#[async_trait::async_trait]
pub trait HostToolHooks: Send + Sync {
    async fn before(&self, call: &Value, args: &Value) -> Result<Value, String>;
    async fn after(
        &self,
        call: &Value,
        args: &Value,
        result: &Value,
        is_error: bool,
    ) -> Result<Value, String>;
}

/// Steering must be appended and emitted before preparing a request. When
/// the queue is empty the host can prepare in the same call.
pub enum TurnOpening {
    Steering(Messages),
    Prepared(SharedUpdate),
}

#[derive(Clone, Copy)]
pub struct TurnBoundary {
    pub stopped: bool,
    pub more_tools: bool,
}

pub struct TurnCompletion {
    pub decision: Decision,
    /// Set only if the host delivered turn_end and polled the queues in
    /// order. None tells the engine to poll after the event as usual.
    pub pending: Option<Messages>,
}

/// A host with its own live transcript can synchronize turn boundaries
/// without materializing legacy hook snapshots. Poll follow-ups only when
/// allowed and steering was empty.
#[derive(Clone)]
pub struct LoopControl {
    pub open: Option<Callback<String, TurnOpening>>,
    pub prepare: Callback<String, SharedUpdate>,
    pub finish: Callback<TurnBoundary, TurnCompletion>,
    pub next: Callback<(), SharedUpdate>,
    pub poll: Callback<bool, Messages>,
}

#[derive(Default)]
pub struct SharedUpdate {
    pub context: Option<crate::SharedContext>,
    pub messages: Messages,
    pub model: Option<Value>,
    pub thinking_level: Option<String>,
}

#[derive(Clone, Default)]
pub struct Config {
    pub control: Option<LoopControl>,
    pub model: Value,
    /// Wire options such as reasoning, transport, identity and sessionId.
    pub options: Value,
    pub stream: Option<StreamFn>,
    /// Native incremental provider. Takes precedence over the legacy JSON stream.
    pub delta_stream: Option<crate::DeltaStreamFn>,
    /// A driver which already emitted deltas through its own sink. Its final
    /// message goes straight into the turn without a synthetic JSON stream.
    pub complete: Option<Callback<Request, Value>>,
    pub sequential: bool,
    pub transform_context: Option<Callback<(Messages, CancellationToken), Messages>>,
    pub convert_to_llm: Option<Callback<Messages, Messages>>,
    pub get_api_key: Option<Callback<String, Option<String>>>,
    pub prepare_request: Option<Callback<Prepare, TurnUpdate>>,
    pub prepare_next_turn: Option<Callback<Turn, TurnUpdate>>,
    pub finish_turn: Option<Callback<Turn, Decision>>,
    pub get_steering_messages: Option<Callback<(), Messages>>,
    pub get_follow_up_messages: Option<Callback<(), Messages>>,
    /// Return {"block": true, "reason": ...} to deny, or {"args": ...} to replace validated arguments.
    pub before_tool_call: Option<Callback<Hook, Value>>,
    pub after_tool_call: Option<Callback<Hook, Value>>,
    /// Used only for phases without a full before_tool_call or after_tool_call.
    pub host_tool_hooks: Option<Arc<dyn HostToolHooks>>,
    pub on_provider_stream_event: Option<Callback<(Value, Value), ()>>,
    pub on_payload: Option<Callback<(Value, Value), Value>>,
    pub on_response: Option<Callback<(Value, Value), ()>>,
}
