//! Immutable wire messages. Only the handles in a history are copied on write.
use crate::{Context, Messages, Tool};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::{
    ops::{Deref, Index},
    sync::{Arc, OnceLock},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    System,
    User,
    Assistant,
    ToolResult,
    Custom,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    Stop,
    ToolUse,
    Length,
    Error,
    Aborted,
    Deferred,
    Pending,
    #[serde(other)]
    Other,
}

impl From<&str> for StopReason {
    fn from(value: &str) -> Self {
        match value {
            "stop" => Self::Stop,
            "toolUse" => Self::ToolUse,
            "length" => Self::Length,
            "error" => Self::Error,
            "aborted" => Self::Aborted,
            "deferred" => Self::Deferred,
            "pending" => Self::Pending,
            _ => Self::Other,
        }
    }
}

impl StopReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stop => "stop",
            Self::ToolUse => "toolUse",
            Self::Length => "length",
            Self::Error => "error",
            Self::Aborted => "aborted",
            Self::Deferred => "deferred",
            Self::Pending => "pending",
            Self::Other => "other",
        }
    }
}

#[derive(Clone, Debug)]
enum Body {
    Complete(Value),
    // Keep the partial in its provider envelope. Updates and snapshots share it.
    Partial(Value),
}

impl Body {
    fn value(&self) -> &Value {
        match self {
            Self::Complete(value) => value,
            Self::Partial(event) => &event["partial"],
        }
    }
}

#[derive(Clone, Debug)]
struct Record {
    body: Body,
    role: Role,
    stop: Option<StopReason>,
}

/// A typed, immutable message retaining custom roles and provider-specific fields.
#[derive(Debug, Clone)]
pub struct Message(Arc<Record>);

impl From<Value> for Message {
    fn from(value: Value) -> Self {
        Self::new(Body::Complete(value))
    }
}

impl Record {
    fn new(body: Body) -> Self {
        let value = body.value();
        let role = match value["role"].as_str() {
            Some("system") => Role::System,
            Some("user") => Role::User,
            Some("assistant") => Role::Assistant,
            Some("toolResult") => Role::ToolResult,
            _ => Role::Custom,
        };
        let stop = value["stopReason"].as_str().map(StopReason::from);
        Self { body, role, stop }
    }
}

impl Message {
    fn new(body: Body) -> Self {
        Self(Arc::new(Record::new(body)))
    }

    /// Reuse the previous event's allocation when nobody retained a snapshot.
    /// Replace the entire record so the cached role and stop reason stay current.
    pub(crate) fn replace_partial(&mut self, event: Value) {
        if let Some(record) = Arc::get_mut(&mut self.0) {
            *record = Record::new(Body::Partial(event));
        } else {
            *self = Self::partial(event);
        }
    }

    pub(crate) fn partial(event: Value) -> Self {
        Self::new(Body::Partial(event))
    }

    /// The original assistant event, available on partial snapshots.
    pub fn provider_event(&self) -> Option<&Value> {
        match &self.0.body {
            Body::Partial(event) => Some(event),
            Body::Complete(_) => None,
        }
    }

    pub fn role(&self) -> Role {
        self.0.role
    }

    pub fn stop_reason(&self) -> Option<StopReason> {
        self.0.stop
    }

    pub fn as_value(&self) -> &Value {
        self.0.body.value()
    }

    // The typed stream validates the envelope on Start. Only content changes
    // in place, so the cached role and stop reason always stay in sync.
    pub(crate) fn native_mut(&mut self) -> &mut Value {
        let Body::Complete(value) = &mut Arc::make_mut(&mut self.0).body else {
            unreachable!("native streams own their initial envelope")
        };
        value
    }

    pub(crate) fn content_mut(&mut self) -> &mut Vec<Value> {
        self.native_mut()["content"]
            .as_array_mut()
            .expect("validated assistant content")
    }

    pub fn into_value(self) -> Value {
        match Arc::try_unwrap(self.0) {
            Ok(record) => match record.body {
                Body::Complete(value) => value,
                Body::Partial(mut event) => event
                    .get_mut("partial")
                    .map(Value::take)
                    .unwrap_or_default(),
            },
            Err(shared) => shared.body.value().clone(),
        }
    }
}

impl Serialize for Message {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.as_value().serialize(serializer)
    }
}

#[derive(Default, Debug)]
struct Records {
    entries: Vec<Message>,
    systems: Vec<usize>,
    has_custom: bool,
    contiguous: OnceLock<Messages>,
}

impl Clone for Records {
    fn clone(&self) -> Self {
        // This clone is only needed on append to a shared snapshot.
        let mut entries = Vec::with_capacity(self.entries.len() + 4);
        entries.extend_from_slice(&self.entries);
        Self {
            entries,
            systems: self.systems.clone(),
            has_custom: self.has_custom,
            contiguous: OnceLock::new(),
        }
    }
}

impl Records {
    fn push(&mut self, message: Message) {
        match message.role() {
            Role::System => self.systems.push(self.entries.len()),
            Role::Custom => self.has_custom = true,
            _ => {}
        }
        self.entries.push(message);
        self.contiguous.take();
    }
}

/// O(1) snapshots for agents, providers and concurrent readers. Iteration, indexing,
/// serialization and typed access never materialize a contiguous JSON array.
/// Coercing to a legacy &[Value] builds that array once for the snapshot.
#[derive(Clone, Default, Debug)]
pub struct History(Arc<Records>);

impl History {
    pub fn typed(&self) -> &[Message] {
        &self.0.entries
    }

    pub fn len(&self) -> usize {
        self.0.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.entries.is_empty()
    }

    pub fn first(&self) -> Option<&Value> {
        self.typed().first().map(Message::as_value)
    }

    pub fn last(&self) -> Option<&Value> {
        self.typed().last().map(Message::as_value)
    }

    pub fn get(&self, index: usize) -> Option<&Value> {
        self.typed().get(index).map(Message::as_value)
    }

    pub fn iter(&self) -> impl DoubleEndedIterator<Item = &Value> + ExactSizeIterator {
        self.typed().iter().map(Message::as_value)
    }

    pub fn contains(&self, value: &Value) -> bool {
        self.iter().any(|v| v == value)
    }

    pub fn to_vec(&self) -> Messages {
        self.iter().cloned().collect()
    }

    pub fn push(&mut self, message: Message) {
        Arc::make_mut(&mut self.0).push(message);
    }

    pub(crate) fn systems(&self) -> impl ExactSizeIterator<Item = &Value> {
        self.0
            .systems
            .iter()
            .map(|&index| self.0.entries[index].as_value())
    }

    pub(crate) fn standard_roles(&self) -> Self {
        if !self.0.has_custom {
            return self.clone();
        }
        self.typed()
            .iter()
            .filter(|m| m.role() != Role::Custom)
            .cloned()
            .collect()
    }
}

impl FromIterator<Message> for History {
    fn from_iter<I: IntoIterator<Item = Message>>(messages: I) -> Self {
        let messages = messages.into_iter();
        let mut records = Records {
            entries: Vec::with_capacity(messages.size_hint().0),
            ..Records::default()
        };
        for message in messages {
            records.push(message);
        }
        Self(Arc::new(records))
    }
}

impl From<Messages> for History {
    fn from(values: Messages) -> Self {
        values.into_iter().map(Message::from).collect()
    }
}

impl Index<usize> for History {
    type Output = Value;
    fn index(&self, index: usize) -> &Value {
        self.0.entries[index].as_value()
    }
}

impl Deref for History {
    type Target = [Value];
    fn deref(&self) -> &[Value] {
        self.0.contiguous.get_or_init(|| self.to_vec())
    }
}

impl Serialize for History {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.iter())
    }
}
impl<'de> Deserialize<'de> for History {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Messages::deserialize(d).map(Self::from)
    }
}

#[derive(Default, Clone)]
pub struct SharedContext {
    pub messages: History,
    pub tools: Vec<Tool>,
}

impl From<Context> for SharedContext {
    fn from(context: Context) -> Self {
        Self {
            messages: context.messages.into(),
            tools: context.tools,
        }
    }
}

impl SharedContext {
    /// Explicit boundary for legacy hooks which may freely mutate their argument.
    pub(crate) fn snapshot(&self) -> Context {
        Context {
            messages: self.messages.to_vec(),
            tools: self.tools.clone(),
        }
    }
}
