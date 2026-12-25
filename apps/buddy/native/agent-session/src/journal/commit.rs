//! Transaction boundary for a journal backed by the host's SQLite connection.
//! Borrowing the manager until commit prevents interleaving a second write or
//! selecting another parent while the database validates the expected count.
use super::{JournalError, Result, SessionManager};
use serde_json::Value;
use std::collections::HashSet;

pub enum ExternalChange<'a> {
    Append(Value),
    /// A linear series of ordinary drafts. Context edits, branch changes and
    /// compaction use their own operations against a committed selection.
    AppendBatch(Vec<Value>),
    Summary {
        parent: Option<&'a str>,
        draft: Value,
    },
    Import(Vec<Value>),
}

#[must_use = "persist the records and commit, or drop the batch on failure"]
pub struct PendingCommit<'a> {
    journal: &'a mut SessionManager,
    entries: Vec<Value>,
    select_last: bool,
}

impl PendingCommit<'_> {
    pub fn entries(&self) -> &[Value] {
        &self.entries
    }

    pub fn expected_count(&self) -> usize {
        self.journal.entries.len()
    }

    /// Call only after the database transaction has committed. Dropping this
    /// value without calling commit leaves all observable journal state intact.
    pub fn commit(self) {
        let select = self.select_last && !self.entries.is_empty();
        self.journal.publish_import(self.entries);
        if select {
            self.journal.leaf = Some(self.journal.entries.len() - 1);
        }
    }
}

impl SessionManager {
    fn prepare_batch(&self, mut drafts: Vec<Value>) -> Result<Vec<Value>> {
        let mut parent = self.leaf_id();
        // Borrow the new IDs from the batch itself. The live indices stay
        // unchanged even if the last draft fails validation.
        let mut staged = HashSet::with_capacity(drafts.len());
        for entry in &mut drafts {
            if !matches!(
                entry["type"].as_str(),
                Some(
                    "message"
                        | "custom"
                        | "custom_message"
                        | "model_change"
                        | "thinking_level_change"
                        | "usage"
                )
            ) {
                return Err(JournalError::Invalid("unsupported batch entry"));
            }
            *entry = self.validate_draft(entry.take())?;
            self.assign_identity(entry, parent, |id| staged.contains(id));
            let id = entry["id"].as_str().expect("assigned id");
            staged.insert(id);
            parent = Some(id);
        }
        Ok(drafts)
    }

    pub fn stage_external(&mut self, change: ExternalChange<'_>) -> Result<PendingCommit<'_>> {
        if self.file.is_some() {
            return Err(JournalError::Invalid(
                "external writes require a memory journal",
            ));
        }
        let (entries, select_last) = match change {
            ExternalChange::Append(draft) => {
                let entry = self.prepare_at(self.leaf, self.validate_draft(draft)?)?;
                (vec![entry], true)
            }
            ExternalChange::AppendBatch(drafts) => (self.prepare_batch(drafts)?, true),
            ExternalChange::Summary { parent, draft } => {
                let (parent, draft) = self.summary_draft(parent, draft)?;
                (vec![self.prepare_at(parent, draft)?], true)
            }
            ExternalChange::Import(entries) => {
                self.prepare_import(&entries)?;
                (entries, false)
            }
        };
        Ok(PendingCommit {
            journal: self,
            entries,
            select_last,
        })
    }
}
