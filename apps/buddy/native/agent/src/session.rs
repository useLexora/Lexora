//! Per-session immutable message handles. Only completed runs enter the cache.
//! A miss is reported before any hooks or tools can run.
use lexora_agent_core::{History, Message, Role};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::VecDeque, io};

const MAX_ENTRIES: usize = 8;
pub(super) const MAX_RECORDS: usize = 4096;
pub(super) const MAX_BYTES: usize = 2 * 1024 * 1024;

// Count the exact UTF-8 JSON size, including escapes, without buffering a
// second copy. Once over budget the lease is ineligible for reuse, but all
// references must remain valid for the rest of the current turn.
struct CacheBytes(usize);

impl io::Write for CacheBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_BYTES - self.0 {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.0 += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Default)]
pub struct Cache(VecDeque<(String, Records)>);

impl Cache {
    pub fn take(&mut self, key: &str) -> Option<Records> {
        let pos = self.0.iter().position(|(id, _)| id == key)?;
        self.0.remove(pos).map(|(_, records)| records)
    }

    pub fn insert(&mut self, key: String, records: Records) -> bool {
        if !records.reusable() {
            return false;
        }
        if self.0.len() == MAX_ENTRIES {
            self.0.pop_front();
        }
        self.0.push_back((key, records));
        true
    }
}

#[derive(Default)]
pub struct Records {
    values: Vec<Message>,
    bytes: usize,
    // The committed view belongs to the lease. A provider overlay cannot
    // change it (e.g. materialized documents or extension-only messages).
    context: History,
    terminal_ready: bool,
}

#[derive(Deserialize)]
pub struct Projection {
    keep: usize,
    append: Vec<usize>,
}

/// Replacements are temporary provider views, never journal edits. A
/// materialized input near the front need not re-encode every later row.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum ProviderView {
    Tail(Projection),
    Rows {
        length: usize,
        replace: Vec<(usize, usize)>,
    },
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum SnapshotMessages {
    Change(Projection),
    Full(Vec<Value>),
}

#[derive(Deserialize)]
pub struct Additions {
    pub values: Vec<Value>,
    pub bytes: usize,
}

impl Records {
    // Apply the same retention budget to live and cached sessions.
    pub(super) fn reusable(&self) -> bool {
        !self.terminal_ready
            && self.values.len() <= MAX_RECORDS
            && self.context.len() <= MAX_RECORDS
            && self.bytes <= MAX_BYTES
    }

    // Every position in the restored projection has an immutable record,
    // including duplicate messages. The host initially references the whole
    // prefix without supplying a dictionary or an index per message.
    pub fn restored(messages: Vec<Value>, bytes: usize) -> Self {
        let values: Vec<_> = messages.into_iter().map(Message::from).collect();
        Self {
            context: values.iter().cloned().collect(),
            values,
            bytes,
            terminal_ready: false,
        }
    }

    pub fn extend(&mut self, added: Additions) {
        self.bytes = self.bytes.saturating_add(added.bytes);
        self.values
            .extend(added.values.into_iter().map(Message::from));
    }

    fn apply(context: &mut History, values: &[Message], change: Projection) -> Result<(), String> {
        if change.keep > context.len() {
            return Err("Invalid transcript prefix".into());
        }
        // Reject the entire update before touching the previous snapshot.
        if change.append.iter().any(|&id| id >= values.len()) {
            return Err("Invalid transcript reference".into());
        }
        if change.keep != context.len() {
            *context = context.typed()[..change.keep].iter().cloned().collect();
        }
        for id in change.append {
            context.push(values[id].clone());
        }
        Ok(())
    }

    pub fn provider_view(&self, view: ProviderView) -> Result<History, String> {
        let (length, replace) = match view {
            ProviderView::Rows { length, replace } => (length, replace),
            ProviderView::Tail(change) => return self.project(change),
        };
        if length != self.context.len() {
            return Err("Provider projection length mismatch".into());
        }
        let mut start = 0;
        let entries = self.context.typed();
        let mut output = History::default();
        for (pos, id) in replace {
            if pos < start || pos >= length {
                return Err("Invalid provider row order".into());
            }
            let row = self.values.get(id).ok_or("Invalid transcript reference")?;
            for entry in &entries[start..pos] {
                output.push(entry.clone());
            }
            output.push(row.clone());
            start = pos + 1;
        }
        for entry in &entries[start..] {
            output.push(entry.clone());
        }
        Ok(output)
    }

    pub fn project(&self, change: Projection) -> Result<History, String> {
        let mut view = self.context.clone();
        Self::apply(&mut view, &self.values, change)?;
        Ok(view)
    }

    pub fn commit(&mut self, messages: SnapshotMessages) -> Result<History, String> {
        match messages {
            SnapshotMessages::Full(items) => self.history(items),
            SnapshotMessages::Change(change) => {
                Self::apply(&mut self.context, &self.values, change)?;
                Ok(self.context.clone())
            }
        }
    }

    pub fn confirm_terminal(&mut self) {
        self.terminal_ready = true;
    }

    pub fn assistant_event(&mut self, message: &Message) -> Option<Value> {
        if !std::mem::take(&mut self.terminal_ready) {
            return None;
        }
        let index = self.register(message);
        Some(serde_json::json!({
            "type": "message_end",
            "terminal": true,
            "register": index,
            "thinkingLevel": message.as_value()["thinkingLevel"],
        }))
    }

    fn register(&mut self, message: &Message) -> usize {
        let index = self.values.len();
        if self.bytes <= MAX_BYTES {
            let mut count = CacheBytes(self.bytes);
            self.bytes = match serde_json::to_writer(&mut count, message) {
                Ok(()) => count.0,
                Err(_) => MAX_BYTES + 1,
            };
        }
        self.values.push(message.clone());
        index
    }

    fn lookup(&self, item: &Value) -> Result<&Message, String> {
        item.as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .and_then(|i| self.values.get(i))
            .ok_or_else(|| "Invalid transcript reference".to_owned())
    }

    /// Tool declaration only reads and rewrites system messages. Keep other
    /// input references opaque, including large attachments already on the host.
    pub fn opening_prompts(&self, mut items: Vec<Value>) -> Result<Vec<Value>, String> {
        for item in &mut items {
            if !item.is_object() {
                let message = self.lookup(item)?;
                if message.role() == Role::System {
                    *item = message.as_value().clone();
                }
            }
        }
        Ok(items)
    }

    pub fn history(&self, items: Vec<Value>) -> Result<History, String> {
        items
            .into_iter()
            .map(|item| {
                if item.is_object() {
                    Ok(Message::from(item))
                } else {
                    self.lookup(&item).cloned()
                }
            })
            .collect()
    }

    /// The core may attach the active tools to a pending system message.
    /// Share that exact new value with the host so its next projection can
    /// reference it without echoing the prompt or the tool schemas.
    pub fn system_event(&mut self, message: &Message) -> Value {
        if let Some(index) = self
            .values
            .iter()
            .rposition(|v| v.role() == Role::System && v.as_value() == message.as_value())
        {
            return serde_json::json!({ "type": "message_end", "reference": index });
        }
        let mut delta = message.as_value().clone();
        if let Some(index) = self
            .values
            .iter()
            .rposition(|v| v.role() == Role::System && v.as_value()["content"] == delta["content"])
        {
            delta["content"] = index.into();
        }
        if let Some(tools) = delta["toolsAdded"].as_array_mut() {
            for declaration in tools {
                if let Some(index) = self.values.iter().rposition(|value| {
                    let tool = value.as_value();
                    tool["prepare"].is_boolean()
                        && tool["name"] == declaration["name"]
                        && tool["parameters"] == declaration["parameters"]
                        && tool["description"] == declaration["description"]
                        && tool.get("constrainedSampling") == declaration.get("constrainedSampling")
                        && declaration.as_object().is_some_and(|obj| {
                            obj.keys().all(|key| {
                                matches!(
                                    key.as_str(),
                                    "name" | "description" | "parameters" | "constrainedSampling"
                                )
                            })
                        })
                }) {
                    *declaration = index.into();
                }
            }
        }
        let index = self.register(message);
        let mut event = serde_json::json!({ "type": "message_end", "register": index });
        event["message"] = delta;
        event
    }
}

/// Reuse unedited journal messages by position. Replacements and synthesized
/// checkpoints travel as values so the source journal is never mutated.
pub fn restore(peer: &crate::Peer, input: Value) -> crate::Reply {
    #[derive(Deserialize)]
    struct Restore {
        key: String,
        branch: Vec<Value>,
        additions: Additions,
    }
    let Restore {
        key,
        mut branch,
        additions,
    } = serde_json::from_value(input).map_err(|e| e.to_string())?;
    let mut records = Records::default();
    records.extend(additions);
    for entry in &mut branch {
        if entry["type"] == "message" {
            let item = entry["message"].take();
            entry["message"] = records.lookup(&item)?.as_value().clone();
            entry["reference"] = item;
        }
    }
    let entries: Vec<_> = branch.iter().collect();
    let mut messages = Vec::new();
    for projection in lexora_agent_session::journal::project(&entries) {
        for message in projection.messages {
            let source = projection.source_entry;
            if source["type"] == "message" && source["message"] == message {
                messages.push(source["reference"].clone());
            } else {
                messages.push(message);
            }
        }
    }
    let retained = peer.cache.lock().unwrap().insert(key, records);
    Ok(serde_json::json!({ "retained": retained, "messages": messages }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn records() -> Records {
        let mut records = Records::default();
        records.extend(Additions {
            values: ["a", "b", "temporary", "edited"]
                .map(|text| json!({ "role": "user", "content": text }))
                .into(),
            bytes: 128,
        });
        records
            .commit(SnapshotMessages::Change(Projection {
                keep: 0,
                append: vec![0, 1],
            }))
            .unwrap();
        records
    }

    #[test]
    fn provider_overlays_replace_only_the_requested_rows() {
        let records = records();
        let overlay = records
            .provider_view(ProviderView::Rows {
                length: 2,
                replace: vec![(0, 2)],
            })
            .unwrap();
        assert_eq!(overlay[0]["content"], "temporary");
        assert_eq!(records.context[0]["content"], "a");
        assert!(std::ptr::eq(&overlay[1], &records.context[1]));
    }

    #[test]
    fn stale_duplicate_unsorted_and_unresolved_rows_cannot_modify_the_view() {
        let records = records();
        for (length, replace) in [
            (3, vec![(0, 2)]),
            (2, vec![(0, 2), (0, 3)]),
            (2, vec![(1, 3), (0, 2)]),
            (2, vec![(0, 2), (1, 42)]),
            (2, vec![(2, 1)]),
        ] {
            assert!(
                records
                    .provider_view(ProviderView::Rows { length, replace })
                    .is_err()
            );
            assert_eq!(records.context[0]["content"], "a");
            assert_eq!(records.context[1]["content"], "b");
        }
    }

    #[test]
    fn provider_projections_share_the_base_but_cannot_modify_it() {
        let mut records = records();
        let base = records
            .project(Projection {
                keep: 2,
                append: vec![],
            })
            .unwrap();
        assert!(std::ptr::eq(&base[0], &records.context[0]));
        let overlay = records
            .project(Projection {
                keep: 1,
                append: vec![2],
            })
            .unwrap();
        assert_eq!(overlay[1]["content"], "temporary");
        let edited = records
            .commit(SnapshotMessages::Change(Projection {
                keep: 1,
                append: vec![3, 0],
            }))
            .unwrap();
        assert_eq!(edited[1]["content"], "edited");
        assert_eq!(base[1]["content"], "b");
        assert!(std::ptr::eq(&edited[0], &base[0]));
        assert!(std::ptr::eq(&edited[2], &base[0]));
    }

    #[test]
    fn invalid_update_is_atomic_and_cannot_observe_another_session() {
        let mut records = records();
        for (keep, append) in [(3, vec![]), (1, vec![2, 5]), (2, vec![4])] {
            assert!(
                records
                    .commit(SnapshotMessages::Change(Projection { keep, append }))
                    .is_err()
            );
            assert_eq!(records.context.len(), 2);
            assert_eq!(records.context[1]["content"], "b");
        }
        let mut cache = Cache::default();
        assert!(cache.insert("one".into(), records));
        assert!(
            Records::default()
                .project(Projection {
                    keep: 1,
                    append: vec![]
                })
                .is_err()
        );
        let mut resumed = cache.take("one").unwrap();
        let history = resumed
            .commit(SnapshotMessages::Change(Projection {
                keep: 2,
                append: vec![3],
            }))
            .unwrap();
        assert_eq!(history.len(), 3);
        assert_eq!(history[2]["content"], "edited");
    }

    #[test]
    fn cache_budget_counts_escaped_utf8_and_preserves_oversized_turn_handles() {
        let message = Message::from(json!({
            "role": "assistant", "content": "你🧭\n\"\\\u{0000}"
        }));
        let size = serde_json::to_vec(&message).unwrap().len();
        let mut records = Records {
            bytes: MAX_BYTES - size,
            ..Default::default()
        };
        assert_eq!(records.register(&message), 0);
        assert_eq!(records.bytes, MAX_BYTES);
        assert!(records.reusable());
        assert_eq!(records.register(&message), 1);
        assert!(!records.reusable());
        assert_eq!(records.register(&message), 2);
        assert_eq!(
            records.history(vec![json!(2)]).unwrap()[0],
            *message.as_value()
        );
        assert!(!Cache::default().insert("large".into(), records));
    }

    #[test]
    fn terminal_handles_are_single_use_and_partial_leases_are_discarded() {
        let mut records = records();
        let message = Message::from(json!({
            "role": "assistant",
            "content": "reply",
            "thinkingLevel": "low"
        }));
        records.confirm_terminal();
        let event = records.assistant_event(&message).unwrap();
        assert_eq!(
            event,
            json!({
                "type": "message_end",
                "terminal": true,
                "register": 4,
                "thinkingLevel": "low"
            })
        );
        assert!(records.assistant_event(&message).is_none());
        assert!(std::ptr::eq(
            records.values[4].as_value(),
            message.as_value()
        ));
        records.confirm_terminal();
        assert!(!Cache::default().insert("incomplete".into(), records));
    }

    #[test]
    fn handles_are_checked_and_share_immutable_messages() {
        let mut records = Records::default();
        records.extend(Additions {
            values: vec![json!({ "role": "user", "content": "a" })],
            bytes: 32,
        });
        let a = records.history(vec![json!(0), json!(0)]).unwrap();
        assert!(std::ptr::eq(&a[0], &a[1]));
        for invalid in [json!(-1), json!(1), json!(null), json!("0")] {
            assert!(records.history(vec![invalid]).is_err());
        }
    }

    #[test]
    fn leases_are_exclusive_bounded_and_discard_oversized_transcripts() {
        let mut cache = Cache::default();
        for i in 0..=MAX_ENTRIES {
            assert!(cache.insert(i.to_string(), Records::default()));
        }
        assert!(cache.take("0").is_none());
        assert!(cache.take("1").is_some());
        assert!(cache.take("1").is_none());
        assert!(!cache.insert(
            "big".into(),
            Records {
                bytes: MAX_BYTES + 1,
                ..Default::default()
            }
        ));
    }
}
