//! Prepare a branch checkpoint using only its model-visible, edited transcript.
//! A successful summary is returned to the session owner for journal commit.
mod estimate;
mod prompt;
mod summary;

pub use estimate::{
    ContextUsageEstimate, calculate_context_tokens, estimate_context_tokens,
    estimate_projected_context_tokens, estimate_tokens, has_unknown_post_compaction_usage,
    last_assistant_usage,
};
pub use summary::{
    CompactionResult, compact, finish_summary, serialize_conversation, summary_messages,
    summary_prompt, summary_reply,
};

use crate::journal::{ProjectedEntry, project};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};

#[derive(Debug, Copy, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CompactionSettings {
    pub enabled: bool,
    pub reserve_tokens: u64,
    pub keep_recent_tokens: u64,
}

impl Default for CompactionSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            reserve_tokens: 16_384,
            keep_recent_tokens: 20_000,
        }
    }
}

pub fn should_compact(tokens: u64, window: u64, settings: CompactionSettings) -> bool {
    settings.enabled
        && (window < settings.reserve_tokens || tokens > window - settings.reserve_tokens)
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOperations {
    pub read_files: BTreeSet<String>,
    pub modified_files: BTreeSet<String>,
}

impl FileOperations {
    fn extend(&mut self, previous: &Value) {
        if previous["fromHook"] == true {
            return;
        }
        let details = &previous["details"];
        for (name, set) in [
            ("readFiles", &mut self.read_files),
            ("modifiedFiles", &mut self.modified_files),
        ] {
            set.extend(
                details[name]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned),
            );
        }
    }

    fn record(&mut self, message: &Value) {
        let calls = match message["role"].as_str() {
            Some("assistant") => &message["content"],
            Some("toolResult") => &message["nestedCalls"]["calls"],
            _ => return,
        };
        for call in calls.as_array().into_iter().flatten() {
            if message["role"] == "assistant" && call["type"] != "toolCall" {
                continue;
            }
            let Some(path) = call["arguments"]["path"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            match call["name"].as_str() {
                Some("read") => self.read_files.insert(path.to_owned()),
                Some("write" | "edit") => self.modified_files.insert(path.to_owned()),
                _ => continue,
            };
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preparation {
    pub first_kept_entry_id: String,
    pub messages_to_summarize: Vec<Value>,
    pub turn_prefix_messages: Vec<Value>,
    pub tokens_before: u64,
    pub previous_summary: Option<String>,
    pub file_ops: FileOperations,
    pub settings: CompactionSettings,
}

impl Preparation {
    pub fn is_split_turn(&self) -> bool {
        !self.turn_prefix_messages.is_empty()
    }
}

fn starts_turn(entry: &ProjectedEntry<'_>) -> bool {
    entry.source_entry["type"] != "compaction"
        && entry.messages.iter().any(|m| {
            matches!(
                m["role"].as_str(),
                Some("user" | "custom" | "bashExecution" | "branchSummary" | "compactionSummary")
            )
        })
}

fn can_start_tail(entry: &ProjectedEntry<'_>) -> bool {
    starts_turn(entry) || entry.messages.iter().any(|m| m["role"] == "assistant")
}

// Only an omitted assistant attempt can close a pending input. A replacement
// targeting the input itself still needs to be shown to the next request.
fn recovery_suffix(entries: &[ProjectedEntry<'_>]) -> bool {
    let mut attempts = false;
    let mut omitted = HashSet::new();
    for entry in entries {
        let src = entry.source_entry;
        if !entry.messages.is_empty() || src["type"] == "compaction" {
            return false;
        }
        match src["type"].as_str() {
            Some("message") => attempts |= src["message"]["role"] == "assistant",
            Some("custom_message") => {}
            Some("branch_summary") if src["summary"].as_str().is_some_and(|s| !s.is_empty()) => {}
            _ => continue,
        }
        if let Some(id) = src["id"].as_str() {
            omitted.insert(id);
        }
    }
    attempts
        && !entries.iter().any(|entry| {
            let src = entry.source_entry;
            src["type"] == "context_edit"
                && !src["replacement"].is_null()
                && src["targetId"]
                    .as_str()
                    .is_none_or(|s| !omitted.contains(s))
        })
}

/// Return the first kept entry and the optional start of a partially retained
/// turn. Never separate a tool result from the assistant call that caused it.
pub fn find_cut_point(
    entries: &[ProjectedEntry<'_>],
    keep_recent_tokens: u64,
) -> (usize, Option<usize>) {
    let mut total = 0_u64;
    let mut candidate = None;
    let mut hit = false;
    for (i, entry) in entries.iter().enumerate().rev() {
        if can_start_tail(entry) {
            candidate = Some(i);
        }
        let size = entry.messages.iter().map(estimate_tokens).sum::<u64>();
        total = total.saturating_add(size);
        if size > 0 && total >= keep_recent_tokens {
            hit = true;
            break;
        }
    }
    // An oversized terminal tool result can consume the entire budget before
    // we encounter the preceding assistant.
    let Some(mut cut) = candidate.or_else(|| entries.iter().rposition(can_start_tail)) else {
        return (0, None);
    };
    if hit && recovery_suffix(&entries[cut + 1..]) {
        cut += 1;
    }
    while cut > 0
        && entries[cut - 1].messages.is_empty()
        && entries[cut - 1].source_entry["type"] != "compaction"
    {
        cut -= 1;
    }
    let prefix = (!starts_turn(&entries[cut]))
        .then(|| entries[..cut].iter().rposition(starts_turn))
        .flatten();
    (cut, prefix)
}

/// Plan a manual or automatic compaction. The caller checks the automatic
/// threshold separately. No model is contacted if all visible messages fit.
pub fn prepare_compaction(branch: &[&Value], settings: CompactionSettings) -> Option<Preparation> {
    if branch.last()?["type"] == "compaction" {
        return None;
    }
    let entries = project(branch);
    let checkpoint = entries
        .first()
        .filter(|e| e.source_entry["type"] == "compaction" && !e.messages.is_empty())
        .map(|e| e.source_entry);
    let start = usize::from(checkpoint.is_some());
    let (cut, prefix) = find_cut_point(&entries[start..], settings.keep_recent_tokens);
    if cut == 0 {
        return None;
    }
    let first_kept_entry_id = entries.get(start + cut)?.source_entry["id"]
        .as_str()?
        .to_owned();
    let tokens_before = estimate::projected(&entries, branch).tokens;
    let mut file_ops = FileOperations::default();
    let previous_summary = checkpoint
        .and_then(|e| e["summary"].as_str())
        .map(str::to_owned);
    if let Some(prev) = checkpoint {
        file_ops.extend(prev);
    }
    let mut messages_to_summarize = Vec::new();
    let mut turn_prefix_messages = Vec::new();
    for (index, entry) in entries.into_iter().skip(start).take(cut).enumerate() {
        if entry.source_entry["type"] == "compaction" {
            continue;
        }
        let target = if prefix.is_some_and(|i| index >= i) {
            &mut turn_prefix_messages
        } else {
            &mut messages_to_summarize
        };
        for msg in entry.messages.into_iter().filter(|m| m["role"] != "system") {
            file_ops.record(&msg);
            target.push(msg);
        }
    }
    if messages_to_summarize.is_empty() && turn_prefix_messages.is_empty() {
        return None;
    }
    file_ops
        .read_files
        .retain(|path| !file_ops.modified_files.contains(path));
    Some(Preparation {
        first_kept_entry_id,
        messages_to_summarize,
        turn_prefix_messages,
        tokens_before,
        previous_summary,
        file_ops,
        settings,
    })
}
