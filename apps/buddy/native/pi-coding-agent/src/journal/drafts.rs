//! Boundary for entries drafted by host extensions. The journal owns identity,
//! timestamps, parent selection and system state at compaction boundaries.
use super::{JournalError, Result, SessionManager};
use serde_json::Value;

fn required<'a>(entry: &'a Value, key: &'static str) -> Result<&'a str> {
    entry[key].as_str().ok_or(JournalError::Invalid(key))
}

impl SessionManager {
    pub(super) fn validate_kept_entry(&self, id: &str) -> Result<()> {
        let kept = self.index(id)?;
        if !self.ancestors(self.leaf).any(|i| i == kept) {
            return Err(JournalError::Invalid(
                "retained entry outside active branch",
            ));
        }
        Ok(())
    }

    /// Append one SDK-shaped draft. Additional fields such as usage, fromHook
    /// and extension details are retained. Entry identity cannot be injected.
    pub fn append_draft(&mut self, draft: Value) -> Result<String> {
        self.append_at(self.leaf, self.validate_draft(draft)?, false)
    }

    /// Append and sync under one exclusive lock. Journal entries, labels and
    /// the cursor become visible only after the sync succeeds.
    pub fn append_durable(&mut self, draft: Value) -> Result<String> {
        self.append_at(self.leaf, self.validate_draft(draft)?, true)
    }

    pub(super) fn validate_draft(&self, mut draft: Value) -> Result<Value> {
        match required(&draft, "type")? {
            "message" => {
                if !matches!(
                    draft["message"]["role"].as_str(),
                    Some(
                        "user" | "assistant" | "toolResult" | "system" | "custom" | "bashExecution"
                    )
                ) {
                    return Err(JournalError::Invalid("unsupported message role"));
                }
            }
            "thinking_level_change" => {
                required(&draft, "thinkingLevel")?;
            }
            "model_change" => {
                required(&draft, "provider")?;
                required(&draft, "modelId")?;
            }
            "usage" => {
                required(&draft, "kind")?;
                required(&draft, "provider")?;
                required(&draft, "model")?;
                if !draft["usage"].is_object() {
                    return Err(JournalError::Invalid("missing usage"));
                }
            }
            "custom" | "custom_message" => {
                required(&draft, "customType")?;
                if draft["type"] == "custom_message"
                    && !(draft["display"].is_boolean()
                        && (draft["content"].is_string() || draft["content"].is_array()))
                {
                    return Err(JournalError::Invalid("invalid custom message"));
                }
            }
            "context_edit" => {
                let replacement = draft
                    .get_mut("replacement")
                    .ok_or(JournalError::Invalid("missing context edit replacement"))?;
                let content = if replacement.is_null() {
                    None
                } else {
                    Some(
                        replacement
                            .get_mut("content")
                            .ok_or(JournalError::Invalid("missing context edit content"))?
                            .take(),
                    )
                };
                return self.context_edit(required(&draft, "targetId")?, content);
            }
            "label" => {
                self.index(required(&draft, "targetId")?)?;
                if !draft["label"].is_null() && !draft["label"].is_string() {
                    return Err(JournalError::Invalid("invalid label"));
                }
            }
            "session_info" => {
                let name = required(&draft, "name")?
                    .trim()
                    .split(['\r', '\n'])
                    .filter(|line| !line.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                draft["name"] = name.into();
            }
            "compaction" => {
                required(&draft, "summary")?;
                if !draft["tokensBefore"].is_number() {
                    return Err(JournalError::Invalid("invalid token count"));
                }
                if !draft["firstKeptEntryId"].is_null() {
                    self.validate_kept_entry(required(&draft, "firstKeptEntryId")?)?;
                }
                // Only append_at can derive this checkpoint from the active branch.
                draft
                    .as_object_mut()
                    .expect("typed draft")
                    .shift_remove("systemMessage");
            }
            "branch_summary" => {
                required(&draft, "summary")?;
                required(&draft, "fromId")?;
            }
            _ => return Err(JournalError::Invalid("unsupported entry type")),
        }
        Ok(draft)
    }

    /// Commit a branch switch and its summary as one operation. A failed write
    /// leaves the existing cursor in place.
    pub fn branch_with_summary(&mut self, parent: Option<&str>, draft: Value) -> Result<String> {
        let (parent, draft) = self.summary_draft(parent, draft)?;
        self.append_at(parent, draft, false)
    }

    pub(super) fn summary_draft(
        &self,
        parent: Option<&str>,
        mut draft: Value,
    ) -> Result<(Option<usize>, Value)> {
        required(&draft, "summary")?;
        let parent = parent.map(|id| self.index(id)).transpose()?;
        draft["type"] = "branch_summary".into();
        draft["fromId"] = self.leaf_id().unwrap_or("root").into();
        Ok((parent, draft))
    }
}
