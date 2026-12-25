//! Pure tool transformations over snapshots already authorized by the host.
//! File access and mutation leases stay with the host's resource coordinator.
use lexora_pi_coding_agent::{resources, tools};
use napi::{Error, Result};
use napi_derive::napi;

#[napi(object)]
pub struct TextEdit {
    pub old_text: String,
    pub new_text: String,
}

#[napi(object)]
pub struct ToolDiff {
    pub diff: String,
    pub patch: String,
    pub first_changed_line: Option<u32>,
}

impl From<tools::Diff> for ToolDiff {
    fn from(value: tools::Diff) -> Self {
        Self {
            diff: value.diff,
            patch: value.patch,
            first_changed_line: value.first_changed_line.and_then(|n| n.try_into().ok()),
        }
    }
}

#[napi(object)]
pub struct EditedText {
    pub text: String,
    pub details: ToolDiff,
}

#[napi]
pub fn edit_text(path: String, original: String, edits: Vec<TextEdit>) -> Result<EditedText> {
    let edits = edits
        .into_iter()
        .map(|e| tools::Edit {
            old_text: e.old_text,
            new_text: e.new_text,
        })
        .collect::<Vec<_>>();
    let (text, details) =
        tools::apply_edits(&path, &original, &edits).map_err(Error::from_reason)?;
    Ok(EditedText {
        text,
        details: details.into(),
    })
}

#[napi]
pub fn linux_edit_diff(
    path: String,
    original: String,
    updated: String,
) -> Result<Option<ToolDiff>> {
    tools::linux_edit_details(&path, &original, &updated)
        .map(|optional| optional.map(Into::into))
        .map_err(Error::from_reason)
}

#[napi(object)]
pub struct OutputTail {
    pub content: String,
    pub truncated: bool,
}

#[napi]
pub fn output_tail(text: String, max_bytes: u32) -> OutputTail {
    let tail = tools::truncate_tail(&text, tools::DEFAULT_MAX_LINES, max_bytes as usize);
    OutputTail {
        content: tail.content.to_owned(),
        truncated: tail.truncated,
    }
}

#[napi(object)]
pub struct TextPage {
    pub text: String,
    pub details: String,
}

#[napi]
pub fn read_text_page(
    text: String,
    offset: f64,
    cursor: Option<f64>,
    limit: Option<f64>,
) -> Result<TextPage> {
    let mut page = tools::read_text_page(
        &text,
        offset as usize,
        cursor.map(|n| n as usize),
        limit.map(|n| n as usize),
    )
    .map_err(Error::from_reason)?;
    let serde_json::Value::String(text) = page["structuredContent"].take() else {
        return Err(Error::from_reason("Invalid text page"));
    };
    Ok(TextPage {
        text,
        details: page["details"].to_string(),
    })
}

#[napi(object)]
pub struct SkillFile {
    pub metadata: String,
    pub body: String,
}

#[napi]
pub fn parse_skill(text: String) -> Result<SkillFile> {
    let (metadata, body) = resources::parse_frontmatter(&text).map_err(Error::from_reason)?;
    Ok(SkillFile {
        metadata: serde_json::to_string(&metadata)
            .map_err(|error| Error::from_reason(error.to_string()))?,
        body,
    })
}
