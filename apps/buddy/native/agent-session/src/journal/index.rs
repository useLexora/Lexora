//! Immutable offsets for navigation and incremental projection. Index entries
//! are published together with their records, never for staged drafts.
use super::{JournalError, Result, SessionManager};
use serde_json::{Value, json};
use std::num::NonZeroUsize;

// Store one-based offsets internally so None costs no extra word. Public
// offsets are always zero-based and exclude the session header.
#[derive(Clone, Copy)]
struct Offset(NonZeroUsize);

impl Offset {
    fn new(index: usize) -> Self {
        Self(NonZeroUsize::new(index + 1).expect("offset into a Vec"))
    }

    fn get(self) -> usize {
        self.0.get() - 1
    }
}

// Distinguish the cases needed for navigation and provider projection once,
// while checking a record. No message bodies or arbitrary extension keys are
// duplicated in the index.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Metadata,
    Custom,
    Label,
    Thinking,
    Model,
    Message { assistant: bool, direct: bool },
    Derived,
    Edit,
    Compaction,
}

impl Kind {
    pub(super) fn parse(entry: &Value) -> Result<Self> {
        let invalid = JournalError::Invalid("invalid entry type or message");
        Ok(match entry["type"].as_str() {
            None | Some("" | "session") => return Err(invalid),
            Some("message") => {
                let message = &entry["message"];
                let role = message["role"].as_str().ok_or(invalid)?;
                Self::Message {
                    assistant: role == "assistant",
                    direct: !message["content"].is_null(),
                }
            }
            Some("custom_message" | "branch_summary") => Self::Derived,
            Some("custom") => Self::Custom,
            Some("label") => Self::Label,
            Some("thinking_level_change") => Self::Thinking,
            Some("model_change") => Self::Model,
            Some("context_edit") => Self::Edit,
            Some("compaction") => Self::Compaction,
            _ => Self::Metadata,
        })
    }
}

pub(super) struct Link {
    parent: Option<Offset>,
    thinking: Option<Offset>,
    model: Option<Offset>,
    pub(super) kind: Kind,
    forward_edit: bool,
}

impl SessionManager {
    pub(super) fn link(&self, parent: Option<usize>, kind: Kind, entry: &Value) -> Link {
        let inherited = parent.map(|i| &self.links[i]);
        let here = Offset::new(self.entries.len());
        let mut link = Link {
            parent: parent.map(Offset::new),
            thinking: inherited.and_then(|p| p.thinking),
            model: inherited.and_then(|p| p.model),
            kind,
            forward_edit: inherited.is_some_and(|p| p.forward_edit),
        };
        match kind {
            Kind::Thinking => link.thinking = Some(here),
            Kind::Model
            | Kind::Message {
                assistant: true, ..
            } => link.model = Some(here),
            Kind::Edit => {
                // Legacy snapshots can contain edits to records not yet
                // present. A future append may become their target.
                link.forward_edit |= entry["targetId"]
                    .as_str()
                    .is_some_and(|id| !self.by_id.contains_key(id));
            }
            _ => {}
        }
        link
    }

    /// Include sibling branches when discovering whether the journal is new.
    pub fn has_messages(&self) -> bool {
        self.links
            .iter()
            .any(|link| matches!(link.kind, Kind::Message { .. }))
    }

    /// Custom state lives across branches. Preserve append order and exclude
    /// rendered custom messages, even when they use the same custom type.
    pub fn custom_indices(&self, kind: &str) -> Vec<usize> {
        self.links
            .iter()
            .enumerate()
            .filter_map(|(i, link)| {
                (link.kind == Kind::Custom && self.entries[i]["customType"] == kind).then_some(i)
            })
            .collect()
    }

    pub(super) fn indexed_settings(&self) -> (&str, Option<&Value>) {
        let leaf = self.leaf.map(|i| &self.links[i]);
        let thinking = leaf
            .and_then(|p| p.thinking)
            .and_then(|i| self.entries[i.get()]["thinkingLevel"].as_str())
            .unwrap_or("off");
        let model = leaf.and_then(|p| p.model).map(|i| &self.entries[i.get()]);
        (thinking, model)
    }

    pub(super) fn ancestors(&self, leaf: Option<usize>) -> impl Iterator<Item = usize> + '_ {
        std::iter::successors(leaf, |&index| self.links[index].parent.map(Offset::get))
    }

    // A previous leaf is usable only if it is on the actual selected path.
    // Imported siblings can occupy arbitrary offsets between two ancestors.
    pub(super) fn suffix(
        &self,
        leaf: Option<usize>,
        previous: Option<usize>,
    ) -> (Option<usize>, Vec<usize>) {
        let mut result = Vec::new();
        let mut base = None;
        for i in self.ancestors(leaf) {
            if previous == Some(i) {
                base = previous;
                break;
            }
            result.push(i);
        }
        result.reverse();
        (base, result)
    }

    pub(super) fn reusable_projection(&self, suffix: &[usize]) -> bool {
        !self.leaf.is_some_and(|i| self.links[i].forward_edit)
            && suffix
                .iter()
                .all(|&i| !matches!(self.links[i].kind, Kind::Edit | Kind::Compaction))
    }

    /// Incremental branch view for an observer of this journal. A null base
    /// denotes a full replacement. An unknown origin selects an empty path.
    pub fn ancestor_suffix(&self, from: Option<&str>, previous: Option<usize>) -> Value {
        let leaf = match from {
            None => self.leaf,
            Some(id) => self.entry_index(id),
        };
        let (base, indices) = self.suffix(leaf, previous);
        json!({"base": base, "leaf": leaf, "indices": indices})
    }
}
