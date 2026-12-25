//! In-process model and tool execution for Buddy. One engine per service.
//! A run has a private callback channel, cancellation token and pending calls.
#![forbid(unsafe_code)]
mod agent;
mod conversation;
mod flow;
#[cfg(test)]
mod journal;
mod limits;
mod provider;
pub mod providers;
mod session;

pub use conversation::Conversation;
use futures::FutureExt;
use lexora_ai::HttpClient;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    panic::AssertUnwindSafe,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
};
use tokio::{runtime::Runtime, sync::oneshot};
use tokio_util::sync::CancellationToken;

type Reply = Result<Value, String>;
#[derive(Default)]
struct Pending {
    closed: bool,
    calls: HashMap<u32, oneshot::Sender<Reply>>,
}

impl Pending {
    fn register(&mut self, id: u32) -> Result<oneshot::Receiver<Reply>, String> {
        if self.closed {
            return Err("Buddy disconnected".into());
        }
        let (tx, rx) = oneshot::channel();
        self.calls.insert(id, tx);
        Ok(rx)
    }

    fn close(&mut self) {
        self.closed = true;
        self.calls.clear();
    }
}

/// A single queue preserves order across control callbacks and streamed deltas.
pub enum Frame {
    Control(String),
    Deltas(Vec<u8>),
}

type Receiver = Arc<dyn Fn(crate::Frame) -> Result<(), String> + Send + Sync>;
type Cache = Arc<Mutex<session::Cache>>;

#[derive(Default)]
struct Control {
    sequence: AtomicU32,
    pending: Mutex<Pending>,
    signal: CancellationToken,
    provider_signal: Arc<Mutex<Option<CancellationToken>>>,
}

/// A handle to just the running job, with no reference back to JS.
pub struct Run(Arc<Control>);

impl Run {
    pub fn cancel(&self) {
        self.0.signal.cancel();
    }

    pub fn interrupt(&self) {
        if let Some(signal) = self.0.provider_signal.lock().unwrap().as_ref() {
            signal.cancel();
        }
    }

    pub fn reply(&self, call: u32, reply: Reply) {
        if let Some(tx) = self.0.pending.lock().unwrap().calls.remove(&call) {
            let _ = tx.send(reply);
        }
    }

    // Loss of the callback channel must also wake any pending tool calls.
    pub fn disconnect(&self) {
        self.cancel();
        self.0.pending.lock().unwrap().close();
    }
}

#[derive(Clone)]
pub struct Engine {
    runtime: Arc<Runtime>,
    http: Arc<HttpClient>,
    cache: Cache,
}

enum Task {
    Request(String),
    Turn(conversation::ActiveTurn),
}

// Serialize the frame directly. Building an intermediate JSON object
// would clone every message, including any tool output and image data.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Completion {
    Value(Value),
    Error(String),
}

impl Engine {
    pub fn new() -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("buddy-model")
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        let http = Arc::new(HttpClient::new()?);
        Ok(Self {
            runtime: Arc::new(runtime),
            http,
            cache: Cache::default(),
        })
    }

    /// Use the same validated Rust selection as the extension host. No
    /// serialized messages need to travel back from JS to the model loop.
    pub fn seed(
        &self,
        key: String,
        journal: &lexora_agent_session::SessionManager,
        bytes: usize,
    ) -> Result<u32, String> {
        if bytes > session::MAX_BYTES {
            return Ok(0);
        }
        let messages = journal.projected_messages();
        let count = messages.len();
        if count == 0 || count > session::MAX_RECORDS {
            return Ok(0);
        }
        let records = session::Records::restored(messages, bytes);
        Ok(if self.cache.lock().unwrap().insert(key, records) {
            count as u32
        } else {
            0
        })
    }

    pub fn release(&self, key: &str) {
        self.cache.lock().unwrap().take(key);
    }

    pub fn start(
        &self,
        operation: String,
        input: String,
        receive: impl Fn(crate::Frame) -> Result<(), String> + Send + Sync + 'static,
    ) -> Run {
        let control = Arc::<Control>::default();
        self.spawn(
            control.clone(),
            Task::Request(operation),
            input,
            Arc::new(receive),
        );
        Run(control)
    }

    fn spawn(&self, control: Arc<Control>, task: Task, input: String, receive: Receiver) {
        let http = self.http.clone();
        let cache = self.cache.clone();
        self.runtime.spawn(async move {
            let future = async {
                // Live turns decode directly into their typed submission. Only
                // generic requests need a dynamic envelope for dispatch.
                let records = match &task {
                    Task::Request(_) => Arc::default(),
                    Task::Turn(turn) => turn.records.clone(),
                };
                let peer = Peer {
                    signal: control.signal.clone(),
                    provider_signal: control.provider_signal.clone(),
                    control: control.clone(),
                    receive: receive.clone(),
                    cache,
                    http,
                    records,
                    events: Arc::default(),
                    compact: true,
                    boundaries: true,
                };
                match &task {
                    Task::Request(operation) => {
                        let request: Value =
                            serde_json::from_str(&input).map_err(|e| e.to_string())?;
                        drop(input);
                        let compact = operation == "loop" && request["key"].is_string();
                        let peer = Peer {
                            compact,
                            boundaries: compact && request["boundaries"] == true,
                            ..peer
                        };
                        dispatch(peer, operation, request).await
                    }
                    Task::Turn(_) => agent::resume(peer, input).await,
                }
            };
            let mut reply = AssertUnwindSafe(future)
                .catch_unwind()
                .await
                .unwrap_or_else(|_| Err("Buddy model task failed".into()));
            // Deltas and completion share the callback queue so the terminal
            // result can never jump ahead of streamed content.
            control.pending.lock().unwrap().close();
            if let Task::Turn(turn) = &task {
                reply = turn.finish(reply);
            }
            let frame = match reply {
                Ok(value) => Completion::Value(value),
                Err(error) => Completion::Error(error),
            };
            let delivered = match serde_json::to_string(&frame) {
                Ok(encoded) => receive(Frame::Control(encoded)).is_ok(),
                Err(_) => {
                    let _ = receive(Frame::Control(
                        r#"{"error":"Could not encode Buddy response"}"#.into(),
                    ));
                    false
                }
            };
            if !delivered && let Task::Turn(turn) = task {
                turn.undelivered();
            }
        });
    }
}

#[derive(Clone)]
struct Peer {
    control: Arc<Control>,
    receive: Receiver,
    signal: CancellationToken,
    http: Arc<HttpClient>,
    cache: Cache,
    records: Arc<Mutex<session::Records>>,
    events: Arc<Mutex<Vec<Value>>>,
    compact: bool,
    boundaries: bool,
    provider_signal: Arc<Mutex<Option<CancellationToken>>>,
}

#[derive(Serialize)]
struct Notification<'a, T> {
    method: &'a str,
    params: T,
}

impl Peer {
    fn send(&self, frame: impl Serialize) -> Result<(), String> {
        (self.receive)(Frame::Control(
            serde_json::to_string(&frame).map_err(|e| e.to_string())?,
        ))
    }

    pub async fn call(&self, method: &str, params: impl Serialize) -> Reply {
        let call = self.control.sequence.fetch_add(1, Ordering::Relaxed);
        let rx = self.control.pending.lock().unwrap().register(call)?;
        #[derive(Serialize)]
        struct Call<'a, T> {
            call: u32,
            method: &'a str,
            params: T,
            #[serde(skip_serializing_if = "Vec::is_empty")]
            events: Vec<Value>,
        }
        let events = if self.compact {
            std::mem::take(&mut *self.events.lock().unwrap())
        } else {
            vec![]
        };
        self.send(Call {
            method,
            params,
            call,
            events,
        })?;
        rx.await.map_err(|_| "Buddy disconnected".to_string())?
    }

    pub fn notify(&self, method: &str, params: impl Serialize) -> Result<(), String> {
        self.send(Notification { method, params })
    }
}

async fn dispatch(peer: Peer, operation: &str, input: Value) -> Reply {
    match operation {
        "provider" => provider::run(peer, input).await,
        "loop" => agent::run(peer, input).await,
        "convert" => {
            let messages = input.as_array().ok_or("Expected messages")?;
            Ok(Value::Array(lexora_agent_session::journal::convert_to_llm(
                messages,
            )))
        }
        "restore" => session::restore(&peer, input),
        "project" => {
            let entries = input.as_array().ok_or("Expected session branch")?;
            let branch = entries.iter().collect::<Vec<_>>();
            let context = lexora_agent_session::journal::build_session_context(&branch);
            Ok(json!({
                "messages": context.messages,
                "unknownUsage": lexora_agent_session::compaction::has_unknown_post_compaction_usage(&branch),
            }))
        }
        _ => Err("Unknown Buddy operation".into()),
    }
}

pub use lexora_agent_core::ArgumentValidator;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disconnect_unblocks_in_flight_calls_and_rejects_late_calls() {
        let run = Run(Arc::default());
        let mut waiting = run.0.pending.lock().unwrap().register(1).unwrap();
        run.disconnect();
        run.reply(1, Ok(Value::Null));
        assert!(run.0.signal.is_cancelled());
        assert_eq!(
            waiting.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert!(run.0.pending.lock().unwrap().register(2).is_err());
    }

    #[test]
    fn replies_are_isolated_by_run_and_consumed_once() {
        let first = Run(Arc::default());
        let second = Run(Arc::default());
        let mut a = first.0.pending.lock().unwrap().register(0).unwrap();
        let mut b = second.0.pending.lock().unwrap().register(0).unwrap();
        first.reply(0, Ok(json!(1)));
        first.reply(0, Ok(json!(2)));
        assert_eq!(a.try_recv().unwrap().unwrap(), 1);
        assert_eq!(b.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        second.reply(0, Err("tool rejected".into()));
        assert_eq!(b.try_recv().unwrap().unwrap_err(), "tool rejected");
    }
}
