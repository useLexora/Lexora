//! Pi 1.10 session projection. Source entries are immutable, including when a
//! branch-local edit changes the model-facing content of a previous message.
use super::{SessionManager, index::Kind};
use serde_json::{Value, json};
use std::collections::HashMap;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[derive(Debug, Clone, PartialEq)]
pub struct SessionContext {
    pub messages: Vec<Value>,
    pub thinking_level: String,
    pub model: Option<Value>,
}

#[derive(Debug)]
pub struct ProjectedEntry<'a> {
    pub source_entry: &'a Value,
    pub messages: Vec<Value>,
}

pub fn latest_compaction<'a>(branch: &[&'a Value]) -> Option<&'a Value> {
    branch
        .iter()
        .rev()
        .copied()
        .find(|e| e["type"] == "compaction")
}

fn timestamp(entry: &Value) -> Value {
    match &entry["timestamp"] {
        Value::String(iso) => OffsetDateTime::parse(iso, &Rfc3339)
            .ok()
            .map(|time| Value::from((time.unix_timestamp_nanos().div_euclid(1_000_000)) as i64))
            .unwrap_or_default(),
        n if n.is_number() => n.clone(),
        _ => Value::Null,
    }
}

fn text_block(text: impl Into<Value>) -> Value {
    let mut block = json!({"type": "text"});
    block["text"] = text.into();
    Value::Array(vec![block])
}

pub(super) fn normalize(role: &Value, content: &Value) -> Value {
    if content.is_string() && matches!(role.as_str(), Some("assistant" | "toolResult")) {
        text_block(content.clone())
    } else {
        content.clone()
    }
}

fn project_message(entry: &Value, edit: Option<&Value>) -> Option<Value> {
    if edit.is_some_and(Value::is_null) {
        return None;
    }
    let mut m = match entry["type"].as_str()? {
        "message" => {
            let mut m = entry["message"].clone();
            if m["content"].is_null() {
                match m["role"].as_str() {
                    Some("system") => m["content"] = "".into(),
                    Some("user" | "assistant" | "toolResult") => {
                        m["content"] = Value::Array(vec![])
                    }
                    _ => {}
                }
            }
            m
        }
        "custom_message" => {
            let mut m = json!({
                "role": "custom",
                "customType": entry["customType"],
                "display": entry["display"],
                "timestamp": timestamp(entry)
            });
            m["content"] = if entry["content"].is_null() {
                Value::Array(vec![])
            } else {
                entry["content"].clone()
            };
            if let Some(details) = entry.get("details") {
                m["details"] = details.clone();
            }
            m
        }
        "branch_summary" if entry["summary"].as_str().is_some_and(|s| !s.is_empty()) => {
            json!({
                "role": "branchSummary",
                "summary": entry["summary"],
                "fromId": entry["fromId"],
                "timestamp": timestamp(entry)
            })
        }
        "compaction" => {
            json!({
                "role": "compactionSummary",
                "summary": entry["summary"],
                "tokensBefore": entry["tokensBefore"],
                "timestamp": timestamp(entry)
            })
        }
        _ => return None,
    };
    if let Some(edit) = edit
        && matches!(
            m["role"].as_str(),
            Some("user" | "assistant" | "toolResult" | "custom")
        )
    {
        m["content"] = normalize(&m["role"], &edit["content"]);
    }
    Some(m)
}

// The checkpoint includes the full system state. Replaying older system
// deltas after it would duplicate instructions or resurrect removed tools.
fn active<'a>(branch: &[&'a Value]) -> Vec<&'a Value> {
    let Some(index) = branch.iter().rposition(|e| e["type"] == "compaction") else {
        return branch.to_vec();
    };
    let checkpoint = branch[index];
    let kept = branch[..index]
        .iter()
        .position(|e| e["id"] == checkpoint["firstKeptEntryId"])
        .unwrap_or(index);
    let mut selected = Vec::with_capacity(branch.len() - kept);
    selected.push(checkpoint);
    selected.extend(
        branch[kept..index]
            .iter()
            .copied()
            .filter(|e| !(e["type"] == "message" && e["message"]["role"] == "system")),
    );
    selected.extend_from_slice(&branch[index + 1..]);
    selected
}

// The flattened path avoids allocating a Vec per entry on each prompt. The
// compactor uses the same walk with a different sink to retain provenance.
fn visit_selected<'a>(
    branch: &[&'a Value],
    mut sink: impl FnMut(usize, &'a Value, Option<&'a Value>),
) {
    let selected = active(branch);
    let edits: HashMap<&str, &Value> = selected
        .iter()
        .filter(|e| e["type"] == "context_edit")
        .filter_map(|e| Some((e["targetId"].as_str()?, e.get("replacement")?)))
        .collect();
    for (i, entry) in selected.into_iter().enumerate() {
        let edit = entry["id"].as_str().and_then(|id| edits.get(id).copied());
        sink(i, entry, edit);
    }
}

fn visit<'a>(branch: &[&'a Value], mut sink: impl FnMut(&'a Value, Option<Value>, Option<Value>)) {
    visit_selected(branch, |i, entry, edit| {
        if entry["type"] == "compaction" {
            if i == 0 {
                sink(
                    entry,
                    entry
                        .get("systemMessage")
                        .filter(|s| s.is_object())
                        .cloned(),
                    project_message(entry, None),
                );
            } else {
                sink(entry, None, None);
            }
        } else {
            sink(entry, None, project_message(entry, edit));
        }
    });
}

/// Project a root-to-leaf path, preserving entries that contribute no messages.
pub fn project<'a>(branch: &[&'a Value]) -> Vec<ProjectedEntry<'a>> {
    let mut entries = Vec::new();
    visit(branch, |source_entry, checkpoint, message| {
        let messages = checkpoint.into_iter().chain(message).collect();
        entries.push(ProjectedEntry {
            source_entry,
            messages,
        })
    });
    entries
}

/// Resolve settings from the entire selected branch, including summarized entries.
fn settings(branch: &[&Value]) -> (String, Option<Value>) {
    let thinking_level = branch
        .iter()
        .rev()
        .find(|e| e["type"] == "thinking_level_change")
        .and_then(|e| e["thinkingLevel"].as_str())
        .unwrap_or("off")
        .to_owned();
    let model = branch.iter().rev().copied().find_map(model_setting);
    (thinking_level, model)
}

pub fn build_session_context(branch: &[&Value]) -> SessionContext {
    let (thinking_level, model) = settings(branch);
    let mut messages = Vec::new();
    visit(branch, |_, checkpoint, message| {
        messages.extend(checkpoint);
        messages.extend(message);
    });
    SessionContext {
        messages,
        thinking_level,
        model,
    }
}

pub(super) fn model_setting(entry: &Value) -> Option<Value> {
    match entry["type"].as_str()? {
        "model_change" => Some(json!({
            "modelId": entry["modelId"],
            "provider": entry["provider"]
        })),
        "message" if entry["message"]["role"] == "assistant" => {
            let m = &entry["message"];
            Some(json!({"modelId": m["model"], "provider": m["provider"]}))
        }
        _ => None,
    }
}

impl SessionManager {
    /// Visit a proven continuation directly by offset. Only edits and
    /// compaction require the complete selection and its replacement map.
    fn visit_indexed<'a>(
        &'a self,
        previous: Option<usize>,
        mut sink: impl FnMut(usize, Option<&'a Value>, bool),
    ) -> Option<usize> {
        let (base, indices) = self.suffix(self.leaf, previous);
        if self.reusable_projection(&indices) {
            for index in indices {
                sink(index, None, false);
            }
            return base;
        }
        visit_selected(&self.branch_entries(), |i, source, edit| {
            let id = source["id"].as_str().expect("indexed record");
            sink(
                self.by_id[id],
                edit,
                i == 0 && source["type"] == "compaction",
            );
        });
        None
    }

    /// Produce owned model messages without a second pass for settings or
    /// allocating per-entry provenance. Only the returned bodies are copied.
    pub fn projected_messages(&self) -> Vec<Value> {
        let mut messages = Vec::new();
        self.visit_indexed(None, |index, edit, checkpoint| {
            let source = &self.entries[index];
            match self.links[index].kind {
                Kind::Message { direct: true, .. } if edit.is_none() => {
                    messages.push(source["message"].clone());
                }
                Kind::Message { .. } | Kind::Derived => {
                    messages.extend(project_message(source, edit));
                }
                Kind::Compaction if checkpoint => {
                    if source["systemMessage"].is_object() {
                        messages.push(source["systemMessage"].clone());
                    }
                    messages.extend(project_message(source, None));
                }
                _ => {}
            }
        });
        messages
    }

    /// Projection for a consumer that already holds a view of entries().
    /// Numbers refer to the original record and reuse its message when it has
    /// one. Only omitted, replaced or synthesized messages need an override.
    pub fn projection_indices(&self) -> Value {
        self.indexed_view(None, false)
    }

    /// Pass the previously returned leaf from this journal. A non-null base
    /// means append to that projection. Otherwise replace the entire view.
    pub fn projection_since(&self, previous: Option<usize>) -> Value {
        self.indexed_view(previous, true)
    }

    fn indexed_view(&self, previous: Option<usize>, include_cursor: bool) -> Value {
        let (thinking_level, model) = self.indexed_settings();
        let mut entries = Vec::new();
        let base = self.visit_indexed(previous, |index, edit, checkpoint| {
            let plain = match self.links[index].kind {
                Kind::Message { direct, .. } => direct && edit.is_none(),
                Kind::Compaction => !checkpoint,
                Kind::Derived => false,
                _ => true,
            };
            if plain {
                entries.push(index.into());
                return;
            }
            let source = &self.entries[index];
            let mut messages = Vec::new();
            if checkpoint && source["systemMessage"].is_object() {
                messages.push(source["systemMessage"].clone());
            }
            // The first compaction contributes an immutable checkpoint. As in
            // visit(), even malformed legacy edits cannot remove its summary.
            messages.extend(project_message(
                source,
                if checkpoint { None } else { edit },
            ));
            let mut output = json!({"index": index});
            output["messages"] = Value::Array(messages);
            entries.push(output);
        });
        let mut output =
            json!({"thinkingLevel": thinking_level, "model": model.and_then(model_setting)});
        output["entries"] = Value::Array(entries);
        if include_cursor {
            output["base"] = base.into();
            output["leaf"] = self.leaf.into();
        }
        output
    }
}

fn bash_text(m: &Value) -> String {
    let field = |key: &str| m[key].as_str().unwrap_or_default();
    let mut text = format!("Ran `{}`\n", field("command"));
    match field("output") {
        "" => text.push_str("(no output)"),
        s => {
            text.push_str("```\n");
            text.push_str(s);
            text.push_str("\n```");
        }
    }
    if m["cancelled"] == true {
        text.push_str("\n\n(command cancelled)");
    } else if let Some(code) = m["exitCode"].as_i64().filter(|i| *i != 0) {
        text.push_str(&format!("\n\nCommand exited with code {code}"));
    }
    if m["truncated"] == true {
        text.push_str("\n\n[Output truncated");
        if !field("fullOutputPath").is_empty() {
            text.push_str(". Full output: ");
            text.push_str(field("fullOutputPath"));
        } else if !field("fullOutputError").is_empty() {
            text.push_str(". Could not save the full output: ");
            text.push_str(field("fullOutputError"));
        }
        text.push(']');
    }
    text
}

fn model_message(message: &Value) -> Option<Value> {
    let summary = message["summary"].as_str().unwrap_or_default();
    let content = match message["role"].as_str()? {
        "system" | "user" | "assistant" | "toolResult" => return Some(message.clone()),
        "custom" if message["content"].is_string() => text_block(message["content"].clone()),
        "custom" => message["content"].clone(),
        "bashExecution" if message["excludeFromContext"] != true => text_block(bash_text(message)),
        "compactionSummary" => text_block(format!(
            "The conversation history before this point was compacted into the following summary:\n\n<summary>\n{summary}\n</summary>"
        )),
        "branchSummary" => text_block(format!(
            "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n{summary}</summary>"
        )),
        _ => return None,
    };
    let mut user = json!({"role": "user", "timestamp": message["timestamp"]});
    user["content"] = content;
    Some(user)
}

pub fn convert_to_llm(messages: &[Value]) -> Vec<Value> {
    messages.iter().filter_map(model_message).collect()
}
