use super::{
    DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, Edit, apply_edits, check, definition,
    prepare_edit_arguments, text_result, truncate_head, utf16_prefix,
};
use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use lexora_agent_core::{Invocation, Tool};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};
use tokio::sync::Mutex;

/// The host decodes text and handles MIME detection, resizing and visual
/// analysis before returning an image or an already materialized result.
pub enum FileSnapshot {
    Text {
        text: String,
        etag: String,
    },
    Image {
        bytes: Vec<u8>,
        mime_type: String,
        note: String,
    },
    Materialized(Value),
}

/// Resolve names relative to the authorized working directory. Implementations
/// must verify the invocation's lease and compare an edit's ETag atomically
/// when writing. A plain write has no ETag and may create parent directories.
#[async_trait]
pub trait FileOperations: Send + Sync {
    async fn read(
        &self,
        inv: &Invocation,
        path: &str,
        for_edit: bool,
    ) -> Result<FileSnapshot, String>;
    async fn write(
        &self,
        inv: &Invocation,
        path: &str,
        content: &str,
        expected_etag: Option<&str>,
    ) -> Result<(), String>;
}

#[derive(Deserialize)]
struct ReadInput {
    path: String,
    offset: Option<usize>,
    cursor: Option<usize>,
    limit: Option<usize>,
}

fn line_start(text: &str, line: usize) -> Option<usize> {
    if line == 0 {
        return Some(0);
    }
    text.match_indices('\n').nth(line - 1).map(|(i, _)| i + 1)
}

/// Buddy's snapshot reader uses one-based offsets with a UTF-16 continuation
/// cursor for lines exceeding the provider's byte budget.
pub fn read_text_page(
    text: &str,
    offset: usize,
    cursor: Option<usize>,
    limit: Option<usize>,
) -> Result<Value, String> {
    if limit == Some(0) {
        return Err("Expected a positive line limit".into());
    }
    let offset = offset.max(1);
    let start = line_start(text, offset - 1)
        .ok_or_else(|| format!("Offset {offset} is beyond end of file"))?;
    let first = text[start..].split('\n').next().unwrap_or_default();
    let skip = cursor.unwrap_or(0);
    let chars = utf16_prefix(first, skip);
    if chars.encode_utf16().count() != skip {
        return Err(if chars.len() == first.len() {
            "READ_CURSOR_OUT_OF_RANGE"
        } else {
            "READ_CURSOR_INSIDE_SURROGATE_PAIR"
        }
        .into());
    }
    let start = start + chars.len();
    let remaining = &text[start..];
    let boundary = limit.and_then(|n| line_start(remaining, n)).map(|n| n - 1);
    let selected = &remaining[..boundary.unwrap_or(remaining.len())];
    let truncated = truncate_head(selected, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES);
    let mut details = json!({});
    let (page, next) = if truncated.first_line_exceeds_limit {
        let part = &selected[..selected.floor_char_boundary(DEFAULT_MAX_BYTES)];
        (
            part,
            json!({"offset": offset, "cursor": skip + part.encode_utf16().count()}),
        )
    } else if truncated.truncated {
        details["truncation"] = json!(truncated);
        let next = if truncated.content.len() + 1 >= remaining.len() && !remaining.ends_with('\n') {
            Value::Null
        } else {
            json!({"offset": offset + truncated.output_lines, "cursor": 0})
        };
        (truncated.content, next)
    } else if boundary.is_some() {
        (
            selected,
            json!({"offset": offset + limit.unwrap_or_default(), "cursor": 0}),
        )
    } else {
        (selected, Value::Null)
    };
    let first_unit = text[..start].encode_utf16().count();
    let metadata = json!({
        "state": "current",
        "range": {
            "unit": "utf16",
            "start": first_unit,
            "end": first_unit + page.encode_utf16().count()
        },
        "complete": next.is_null(),
        "next": next
    });
    let mut output = page.to_owned();
    if cursor.is_none() && !truncated.first_line_exceeds_limit && !next.is_null() {
        let lines = text.split('\n').count();
        let after = next["offset"].as_u64().unwrap_or_default() as usize;
        if truncated.truncated {
            let bytes = if truncated.truncated_by == Some(super::Bound::Bytes) {
                " (50.0KB limit)"
            } else {
                ""
            };
            output.push_str(&format!(
                "\n\n[Showing lines {offset}-{} of {lines}{bytes}. Use offset={after} to continue.]",
                after - 1
            ));
        } else {
            output.push_str(&format!(
                "\n\n[{} more lines in file. Use offset={after} to continue.]",
                lines + 1 - after
            ));
        }
    }
    output.push_str(&format!("\n\n[read {metadata}]"));
    details["textMaterial"] = metadata;
    let mut result = text_result(&output, details);
    result["structuredContent"] = output.into();
    Ok(result)
}

async fn read(ops: Arc<dyn FileOperations>, inv: Invocation) -> Result<Value, String> {
    check(&inv)?;
    let args: ReadInput = serde_json::from_value(inv.args.clone()).map_err(|e| e.to_string())?;
    let snapshot = tokio::select! {
        biased;
        _ = inv.signal.cancelled() => return Err("Operation aborted".into()),
        data = ops.read(&inv, &args.path, false) => data?
    };
    check(&inv)?;
    match snapshot {
        FileSnapshot::Text { text, .. } => {
            read_text_page(&text, args.offset.unwrap_or(1), args.cursor, args.limit)
        }
        FileSnapshot::Materialized(value) => Ok(value),
        FileSnapshot::Image {
            bytes,
            mime_type,
            note,
        } => {
            let data = STANDARD.encode(bytes);
            let note = if note.is_empty() {
                format!("Read image file [{mime_type}]")
            } else {
                note
            };
            Ok(json!({
                "content": [
                    {"type": "text", "text": note},
                    {"type": "image", "mimeType": mime_type, "data": data}
                ],
                "structuredContent": {
                    "type": "image",
                    "mimeType": mime_type,
                    "data": data,
                    "note": note
                }
            }))
        }
    }
}

type Locks = Arc<Mutex<HashMap<String, Weak<Mutex<()>>>>>;
async fn mutate(
    ops: Arc<dyn FileOperations>,
    locks: Locks,
    inv: Invocation,
    edit: bool,
) -> Result<Value, String> {
    check(&inv)?;
    let path = inv.args["path"].as_str().ok_or("Expected path")?;
    let lock = {
        let mut map = locks.lock().await;
        map.retain(|_, item| item.strong_count() > 0);
        map.get(path).and_then(Weak::upgrade).unwrap_or_else(|| {
            let lock = Arc::new(Mutex::new(()));
            map.insert(path.to_owned(), Arc::downgrade(&lock));
            lock
        })
    };
    let _guard = tokio::select! {
        biased;
        _ = inv.signal.cancelled() => return Err("Operation aborted".into()),
        guard = lock.lock() => guard
    };
    check(&inv)?;
    let result = if edit {
        let edits: Vec<Edit> =
            serde_json::from_value(inv.args["edits"].clone()).map_err(|e| e.to_string())?;
        if edits.is_empty() {
            return Err("edits must contain at least one replacement".into());
        }
        let snapshot = ops.read(&inv, path, true).await?;
        check(&inv)?;
        let FileSnapshot::Text { text, etag } = snapshot else {
            return Err("Expected editable text".into());
        };
        if etag.is_empty() {
            return Err("FILE_LEASE_INVALID".into());
        }
        let (content, diff) = apply_edits(path, &text, &edits)?;
        check(&inv)?;
        ops.write(&inv, path, &content, Some(&etag)).await?;
        text_result(
            format!("Successfully replaced {} block(s) in {path}.", edits.len()),
            json!(diff),
        )
    } else {
        let content = inv.args["content"].as_str().ok_or("Expected content")?;
        ops.write(&inv, path, content, None).await?;
        text_result(format!("Successfully wrote to {path}"), Value::Null)
    };
    // Keep the queue locked until an in-flight host mutation has settled.
    check(&inv)?;
    Ok(result)
}

/// Instantiate a single queue shared by write and edit for this host.
pub fn file_tools(ops: Arc<dyn FileOperations>) -> [Tool; 3] {
    let readers = ops.clone();
    let writers = ops.clone();
    let locks = Locks::default();
    let write_locks = locks.clone();
    let read = definition(
        "read",
        "Read text or an image. Use the next offset and UTF-16 cursor to continue a long page.",
        json!({
            "path": {"type": "string"},
            "offset": {"type": "integer", "minimum": 0},
            "cursor": {"type": "integer", "minimum": 0},
            "limit": {"type": "integer", "minimum": 1},
            "imagePurpose": {"type": "string", "enum": ["understand", "extract", "document"]},
            "imageQuestion": {"type": "string", "maxLength": 8192}
        }),
        &["path"],
        move |inv| read(readers.clone(), inv),
    );
    let write = definition(
        "write",
        "Create a file or replace its entire contents.",
        json!({"path": {"type": "string"}, "content": {"type": "string"}}),
        &["path", "content"],
        move |inv| mutate(writers.clone(), write_locks.clone(), inv, false),
    );
    let mut edit = definition(
        "edit",
        "Replace unique, disjoint text ranges in the original file in a single operation.",
        json!({
            "path": {"type": "string"},
            "edits": {
                "type": "array",
                "minItems": 1,
                "items": {
                    "type": "object",
                    "properties": {"oldText": {"type": "string"}, "newText": {"type": "string"}},
                    "required": ["oldText", "newText"]
                }
            }
        }),
        &["path", "edits"],
        move |inv| mutate(ops.clone(), locks.clone(), inv, true),
    );
    edit.prepare = Some(Arc::new(|v| Ok(prepare_edit_arguments(v))));
    [read, write, edit]
}

/// The image host supplies the sizes and resize flag after conversion. Pi
/// describes one uniform scale based on width, even with rounded pixel heights.
pub fn format_dimension_note(
    original: (u32, u32),
    displayed: (u32, u32),
    was_resized: bool,
) -> Option<String> {
    let (ow, oh) = original;
    let (w, h) = displayed;
    if !was_resized || [ow, oh, w, h].contains(&0) {
        return None;
    }
    let scale = f64::from(ow) / f64::from(w);
    // toFixed rounds exact halfway cases up. These occur at odd eighths
    // when formatting a binary floating-point number to two decimal places.
    let rounded = if (scale * 4.).fract() == 0.5 {
        (scale * 100.).round() / 100.
    } else {
        scale
    };
    Some(format!(
        "[Image: original {ow}x{oh}, displayed at {w}x{h}. Multiply coordinates by {rounded:.2} to map to original image.]"
    ))
}
