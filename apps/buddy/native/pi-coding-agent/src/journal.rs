//! Append-only Pi session trees. Only a branch cursor changes when switching
//! branches. Buddy persists validated batches with its SQLite connection.
//! Standalone Rust callers can also use Pi-compatible JSONL files.
//!
//! The host supplies the authorized path. No process-global sessions directory,
//! directory scan, or cwd change is performed by this module.
mod commit;
mod drafts;
mod index;
mod projection;
mod storage;
pub use commit::{ExternalChange, PendingCommit};
use index::Kind;
use lexora_agent_core::current_system_message;
pub use projection::{
    ProjectedEntry, SessionContext, build_session_context, convert_to_llm, latest_compaction,
    project,
};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum JournalError {
    #[error("invalid session: {0}")]
    Invalid(&'static str),
    #[error("no such session entry: {0}")]
    Missing(String),
    #[error("session file changed while open, reload before appending")]
    Stale,
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

type Result<T> = std::result::Result<T, JournalError>;
const VERSION: u64 = 3;

fn now() -> String {
    let time = OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        time.year(),
        time.month() as u8,
        time.day(),
        time.hour(),
        time.minute(),
        time.second(),
        time.millisecond()
    )
}

fn fresh_id(known: impl Fn(&str) -> bool) -> String {
    loop {
        let id = format!("{:08x}", Uuid::new_v4().as_fields().0);
        if !known(&id) {
            return id;
        }
    }
}

/// Structural checks shared by the loader and raw imports. The only valid
/// parent references point backwards, ruling out cycles at insertion time.
fn validate_record(entry: &Value) -> Result<(&str, Option<&str>, Kind)> {
    let kind = Kind::parse(entry)?;
    let id = entry["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(JournalError::Invalid("missing entry id"))?;
    let parent = match entry.get("parentId") {
        Some(Value::Null) => None,
        Some(Value::String(parent)) => Some(parent.as_str()),
        _ => return Err(JournalError::Invalid("missing or forward parent")),
    };
    Ok((id, parent, kind))
}

pub struct SessionManager {
    header: Value,
    entries: Vec<Value>,
    links: Vec<index::Link>,
    by_id: HashMap<String, usize>,
    leaf: Option<usize>,
    labels: HashMap<String, usize>,
    file: Option<storage::JournalFile>,
}

impl SessionManager {
    pub fn in_memory(cwd: &str) -> Self {
        let header = json!({
            "type": "session",
            "version": VERSION,
            "id": Uuid::now_v7().to_string(),
            "timestamp": now(),
            "cwd": cwd
        });
        Self {
            header,
            entries: vec![],
            links: vec![],
            by_id: HashMap::new(),
            leaf: None,
            labels: HashMap::new(),
            file: None,
        }
    }

    /// Restore an in-memory preview. Headerless data already has current-format IDs.
    /// Legacy migration is in-memory only and does not overwrite the original file.
    pub fn from_entries(cwd: &str, mut records: Vec<Value>) -> Result<Self> {
        let mut session = Self::in_memory(cwd);
        let mut version = VERSION;
        if records.first().is_some_and(|e| e["type"] == "session") {
            let mut header = records.remove(0);
            if header["id"].as_str().is_none_or(str::is_empty) {
                return Err(JournalError::Invalid("missing session id"));
            }
            version = match header.get("version") {
                None => 1,
                Some(v) => v
                    .as_u64()
                    .filter(|v| (1..=VERSION).contains(v))
                    .ok_or(JournalError::Invalid("unsupported version"))?,
            };
            if version < VERSION {
                header["version"] = VERSION.into();
            }
            if !header["cwd"].is_string() {
                header["cwd"] = cwd.into();
            }
            session.header = header;
        }
        session.entries.reserve(records.len());
        session.links.reserve(records.len());
        session.by_id.reserve(records.len());
        for mut e in records {
            if !e.is_object() {
                return Err(JournalError::Invalid("expected object"));
            }
            if version == 1 {
                e["id"] = fresh_id(|id| session.by_id.contains_key(id)).into();
                e["parentId"] = session.leaf_id().into();
                if e["type"] == "compaction"
                    && let Some(index) = e["firstKeptEntryIndex"].as_u64()
                {
                    let kept = index
                        .checked_sub(1)
                        .and_then(|i| usize::try_from(i).ok())
                        .and_then(|i| session.entries.get(i))
                        .ok_or(JournalError::Invalid("invalid firstKeptEntryIndex"))?;
                    e["firstKeptEntryId"] = kept["id"].clone();
                    e.as_object_mut()
                        .expect("object checked")
                        .shift_remove("firstKeptEntryIndex");
                }
            }
            if version < 3 && e["type"] == "message" && e["message"]["role"] == "hookMessage" {
                e["message"]["role"] = "custom".into();
            }
            let (id, parent, kind) = validate_record(&e)?;
            let parent = parent
                .map(|id| {
                    session
                        .entry_index(id)
                        .ok_or(JournalError::Invalid("missing or forward parent"))
                })
                .transpose()?;
            if session.by_id.contains_key(id) {
                return Err(JournalError::Invalid("duplicate entry id"));
            }
            session.publish(id.to_owned(), parent, kind, e);
            session.leaf = Some(session.entries.len() - 1);
        }
        Ok(session)
    }

    // Publish only after persistence has succeeded. Imported records may
    // extend a different branch, so cursor updates belong to the caller.
    fn publish(&mut self, id: String, parent: Option<usize>, kind: Kind, entry: Value) {
        let index = self.entries.len();
        if kind == Kind::Label
            && let Some(target) = entry["targetId"].as_str()
        {
            if entry["label"].as_str().is_some_and(|v| !v.is_empty()) {
                self.labels.insert(target.to_owned(), index);
            } else {
                self.labels.remove(target);
            }
        }
        self.links.push(self.link(parent, kind, &entry));
        self.by_id.insert(id, index);
        self.entries.push(entry);
    }

    pub fn label_entry(&self, id: &str) -> Option<&Value> {
        self.labels.get(id).map(|&i| &self.entries[i])
    }

    pub fn label(&self, id: &str) -> Option<&str> {
        self.label_entry(id)?["label"].as_str()
    }

    /// Session titles and labels are global metadata, even across branches.
    pub fn session_name(&self) -> Option<&str> {
        self.entries
            .iter()
            .rev()
            .find(|entry| entry["type"] == "session_info")?["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub fn header(&self) -> &Value {
        &self.header
    }

    pub fn session_id(&self) -> &str {
        self.header["id"].as_str().expect("validated session id")
    }

    pub fn cwd(&self) -> &str {
        self.header["cwd"].as_str().expect("validated cwd")
    }

    pub fn entries(&self) -> &[Value] {
        &self.entries
    }

    pub fn entry(&self, id: &str) -> Option<&Value> {
        self.by_id.get(id).map(|&i| &self.entries[i])
    }

    pub fn leaf_entry(&self) -> Option<&Value> {
        self.leaf.map(|i| &self.entries[i])
    }

    pub fn leaf_id(&self) -> Option<&str> {
        self.leaf_entry()?["id"].as_str()
    }

    pub fn entry_index(&self, id: &str) -> Option<usize> {
        self.by_id.get(id).copied()
    }

    fn index(&self, id: &str) -> Result<usize> {
        self.entry_index(id)
            .ok_or_else(|| JournalError::Missing(id.to_owned()))
    }

    pub fn branch(&mut self, id: &str) -> Result<()> {
        self.leaf = Some(self.index(id)?);
        Ok(())
    }

    pub fn reset_leaf(&mut self) {
        self.leaf = None;
    }

    fn path(&self, leaf: Option<usize>) -> Vec<&Value> {
        let mut path: Vec<_> = self.ancestors(leaf).map(|i| &self.entries[i]).collect();
        path.reverse();
        path
    }

    /// Stable offsets in entries(), excluding the header. A caller can borrow
    /// an entry directly even when the active leaf changes between reads.
    pub fn branch_indices(&self, from: Option<&str>) -> Result<Vec<usize>> {
        let leaf = match from {
            Some(id) => Some(self.index(id)?),
            None => self.leaf,
        };
        let mut path: Vec<_> = self.ancestors(leaf).collect();
        path.reverse();
        Ok(path)
    }

    pub fn branch_entries(&self) -> Vec<&Value> {
        self.path(self.leaf)
    }

    pub fn branch_from(&self, id: &str) -> Result<Vec<&Value>> {
        Ok(self.path(Some(self.index(id)?)))
    }

    /// Consume a snapshot at the host-selected leaf. Move flat message bodies
    /// out of the tree only after ruling out edits and derived messages.
    pub fn into_branch_messages(mut self, leaf_id: &str) -> Result<Vec<Value>> {
        let leaf = Some(self.index(leaf_id)?);
        let mut indices = Vec::new();
        for i in self.ancestors(leaf) {
            let entry = &self.entries[i];
            match entry["type"].as_str() {
                Some("message") if !entry["message"]["content"].is_null() => indices.push(i),
                Some(
                    "custom"
                    | "usage"
                    | "thinking_level_change"
                    | "model_change"
                    | "label"
                    | "session_info",
                ) => {}
                _ => return Ok(build_session_context(&self.path(leaf)).messages),
            }
        }
        Ok(indices
            .into_iter()
            .rev()
            .map(|i| self.entries[i]["message"].take())
            .collect())
    }

    pub fn build_context(&self) -> Result<SessionContext> {
        let (thinking_level, model) = self.indexed_settings();
        Ok(SessionContext {
            messages: self.projected_messages(),
            thinking_level: thinking_level.to_owned(),
            model: model.and_then(projection::model_setting),
        })
    }

    pub fn projection(&self) -> Vec<ProjectedEntry<'_>> {
        project(&self.branch_entries())
    }

    // Persist before publishing the new cursor. A failed write cannot create a
    // phantom parent in memory or affect subsequent branch selection.
    fn append(&mut self, entry: Value) -> Result<String> {
        self.append_at(self.leaf, entry, false)
    }

    fn append_at(&mut self, parent: Option<usize>, entry: Value, durable: bool) -> Result<String> {
        let entry = self.prepare_at(parent, entry)?;
        let kind = Kind::parse(&entry)?;
        if let Some(file) = &mut self.file {
            file.persist(&self.header, &self.entries, &entry, durable)?;
        } else if durable {
            return Err(JournalError::Invalid("durable append requires a file"));
        }
        let id = entry["id"].as_str().expect("assigned id").to_owned();
        self.leaf = Some(self.entries.len());
        self.publish(id.clone(), parent, kind, entry);
        Ok(id)
    }

    fn assign_identity(
        &self,
        entry: &mut Value,
        parent: Option<&str>,
        staged: impl Fn(&str) -> bool,
    ) {
        entry["id"] = fresh_id(|id| self.by_id.contains_key(id) || staged(id)).into();
        entry["parentId"] = parent.into();
        entry["timestamp"] = now().into();
    }

    fn prepare_at(&self, parent: Option<usize>, mut entry: Value) -> Result<Value> {
        let parent = parent.and_then(|i| self.entries[i]["id"].as_str());
        self.assign_identity(&mut entry, parent, |_| false);
        if entry["type"] == "compaction" {
            if entry["firstKeptEntryId"].is_null() {
                entry["firstKeptEntryId"] = entry["id"].clone();
            }
            if let Some(mut system) = current_system_message(&self.build_context()?.messages) {
                let stamp = OffsetDateTime::parse(
                    entry["timestamp"].as_str().expect("timestamp"),
                    &Rfc3339,
                )
                .map_err(|_| JournalError::Invalid("invalid timestamp"))?;
                system["timestamp"] = ((stamp.unix_timestamp_nanos() / 1_000_000) as i64).into();
                entry["systemMessage"] = system;
            }
        }
        Ok(entry)
    }

    pub fn append_message(&mut self, message: Value) -> Result<String> {
        let mut entry = json!({"type": "message"});
        entry["message"] = message;
        self.append_draft(entry)
    }

    pub fn append_thinking_level_change(&mut self, level: &str) -> Result<String> {
        self.append(json!({"type": "thinking_level_change", "thinkingLevel": level}))
    }

    pub fn append_model_change(&mut self, provider: &str, model_id: &str) -> Result<String> {
        self.append(json!({
            "type": "model_change",
            "provider": provider,
            "modelId": model_id
        }))
    }

    pub fn append_custom_entry(&mut self, kind: &str, data: Value) -> Result<String> {
        let mut e = json!({"type": "custom", "customType": kind});
        e["data"] = data;
        self.append(e)
    }

    pub fn append_custom_message_entry(
        &mut self,
        kind: &str,
        content: Value,
        display: bool,
        details: Option<Value>,
    ) -> Result<String> {
        let mut e = json!({"type": "custom_message", "customType": kind, "display": display});
        e["content"] = content;
        if let Some(details) = details {
            e["details"] = details;
        }
        self.append(e)
    }

    pub fn append_usage(
        &mut self,
        kind: &str,
        provider: &str,
        model: &str,
        usage: Value,
    ) -> Result<String> {
        self.append(json!({
            "type": "usage",
            "kind": kind,
            "provider": provider,
            "model": model,
            "usage": usage
        }))
    }

    pub fn append_compaction(
        &mut self,
        summary: &str,
        first_kept_entry_id: Option<&str>,
        tokens_before: u64,
        details: Option<Value>,
        usage: Option<Value>,
    ) -> Result<String> {
        if let Some(id) = first_kept_entry_id {
            self.validate_kept_entry(id)?;
        }
        let mut e = json!({
            "type": "compaction",
            "summary": summary,
            "firstKeptEntryId": first_kept_entry_id,
            "tokensBefore": tokens_before
        });
        if let Some(details) = details {
            e["details"] = details;
        }
        if let Some(usage) = usage {
            e["usage"] = usage;
        }
        self.append(e)
    }

    /// Use None to omit a target or Some(content) to change only its content.
    pub fn append_context_edit(&mut self, target: &str, content: Option<Value>) -> Result<String> {
        let entry = self.context_edit(target, content)?;
        self.append(entry)
    }

    fn context_edit(&self, target: &str, content: Option<Value>) -> Result<Value> {
        let index = self.index(target)?;
        let e = &self.entries[index];
        if !self.ancestors(self.leaf).any(|i| i == index) {
            return Err(JournalError::Invalid("edit outside active branch"));
        }
        let role = &e["message"]["role"];
        if !(e["type"] == "custom_message"
            || (e["type"] == "message"
                && matches!(role.as_str(), Some("user" | "assistant" | "toolResult"))))
        {
            return Err(JournalError::Invalid(
                "entry does not contribute editable content",
            ));
        }
        let replacement = match content {
            Some(content) if content.is_string() || content.is_array() => {
                json!({"content": projection::normalize(role, &content)})
            }
            Some(_) => return Err(JournalError::Invalid("expected string or array")),
            None => Value::Null,
        };
        Ok(json!({"type": "context_edit", "targetId": target, "replacement": replacement}))
    }

    pub fn session_file(&self) -> Option<&Path> {
        self.file.as_ref().map(|f| f.path.as_path())
    }
}
