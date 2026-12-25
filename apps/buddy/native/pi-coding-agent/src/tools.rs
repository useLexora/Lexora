//! Lexora supplies the authorized file, search and shell operations for a session.
//! None of these tool definitions opens files, inherits environment variables or
//! spawns a local command by default.
mod edit;
mod files;
mod search;
mod shell;
mod truncate;

pub use edit::{
    Diff, DisplayDiff, Edit, apply_edits, generate_diff, generate_diff_string,
    generate_unified_patch, linux_edit_details, prepare_edit_arguments,
};
pub use files::{FileOperations, FileSnapshot, file_tools, format_dimension_note, read_text_page};
pub use search::{SearchOperations, SearchQuery, SearchRow, search_tools};
pub use shell::{Shell, ShellExit, ShellOperations, ShellRequest, shell_tool};
pub use truncate::{
    Bound, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, Truncation, truncate_head, truncate_tail,
};

use lexora_agent_core::{Invocation, Tool, callback};
use serde_json::{Value, json};
use std::future::Future;

fn definition<F, Fut>(
    name: &str,
    description: &str,
    properties: Value,
    required: &[&str],
    execute: F,
) -> Tool
where
    F: Fn(Invocation) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, String>> + Send + 'static,
{
    let schema = json!({"type": "object", "properties": properties, "required": required});
    let mut tool = Tool::new(name, schema, callback(execute));
    tool.declaration["description"] = description.into();
    tool.declaration["constrainedSampling"] = json!({
        "type": "json_schema",
        "strict": "prefer"
    });
    tool
}

fn check(inv: &Invocation) -> Result<(), String> {
    if inv.signal.is_cancelled() {
        Err("Operation aborted".into())
    } else {
        Ok(())
    }
}

fn text_result(text: impl Into<String>, details: Value) -> Value {
    let mut result = json!({"content": [{"type": "text", "text": text.into()}]});
    if !details.is_null() && details.as_object().is_none_or(|m| !m.is_empty()) {
        result["details"] = details;
    }
    result
}

fn utf16_prefix(s: &str, units: usize) -> &str {
    let mut remaining = units;
    for (i, c) in s.char_indices() {
        let Some(n) = remaining.checked_sub(c.len_utf16()) else {
            return &s[..i];
        };
        remaining = n;
    }
    s
}
