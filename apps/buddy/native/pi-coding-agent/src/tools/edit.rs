//! Resolve every edit against one snapshot, before requesting a single host write.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use similar::{ChangeTag, TextDiff};
use std::{borrow::Cow, fmt::Write, ops::Range};
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    pub old_text: String,
    pub new_text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    pub diff: String,
    pub patch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_changed_line: Option<usize>,
}

pub fn prepare_edit_arguments(mut args: Value) -> Value {
    let Some(map) = args.as_object_mut() else {
        return args;
    };
    let pair = |v: &Value| v["oldText"].is_string() && v["newText"].is_string();
    if let Some(edits) = map.get_mut("edits") {
        if let Some(input) = edits.as_str()
            && let Ok(parsed) = serde_json::from_str::<Value>(input)
            && (parsed.is_array() || pair(&parsed))
        {
            *edits = parsed;
        }
        if pair(edits) {
            *edits = Value::Array(vec![edits.take()]);
        }
    }
    if map.get("oldText").is_some_and(Value::is_string)
        && map.get("newText").is_some_and(Value::is_string)
    {
        let edit = json!({
            "oldText": map.remove("oldText"),
            "newText": map.remove("newText")
        });
        let edits = map.entry("edits").or_insert_with(|| json!([]));
        if let Some(list) = edits.as_array_mut() {
            list.push(edit);
        }
    }
    args
}

fn lf(s: &str) -> Cow<'_, str> {
    if s.contains('\r') {
        Cow::Owned(s.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        Cow::Borrowed(s)
    }
}

fn fuzzy(s: &str) -> Cow<'_, str> {
    if s.is_ascii() && s.split('\n').all(|line| line.trim_end() == line) {
        return Cow::Borrowed(s);
    }
    let mut result = String::with_capacity(s.len());
    for (i, line) in s.split('\n').enumerate() {
        if i > 0 {
            result.push('\n');
        }
        result.extend(line.trim_end().nfkc().map(|c| match c {
            '\u{2018}'..='\u{201b}' => '\'',
            '\u{201c}'..='\u{201f}' => '"',
            '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
            _ => c,
        }));
    }
    Cow::Owned(result)
}

#[derive(Debug)]
struct Replacement {
    range: Range<usize>,
    text: String,
    index: usize,
}

fn changes(base: &str, path: &str, edits: &[Edit]) -> Result<Vec<Replacement>, String> {
    if edits.is_empty() {
        return Err("edits must contain at least one replacement".into());
    }
    let normalized = fuzzy(base);
    let wide = edits
        .iter()
        .any(|e| !base.contains(lf(&e.old_text).as_ref()));
    let search = if wide { normalized.as_ref() } else { base };
    let mut matches = Vec::with_capacity(edits.len());
    for (index, edit) in edits.iter().enumerate() {
        let old = lf(&edit.old_text);
        if old.is_empty() {
            return Err(format!(
                "edits[{index}].oldText must not be empty in {path}"
            ));
        }
        let needle = fuzzy(&old);
        let candidate = if search.contains(old.as_ref()) {
            old.as_ref()
        } else {
            needle.as_ref()
        };
        let Some(start) = search.find(candidate).filter(|_| !candidate.is_empty()) else {
            return Err(if edits.len() == 1 {
                format!(
                    "Could not find the exact text in {path}. The old text must match exactly including all whitespace and newlines."
                )
            } else {
                format!(
                    "Could not find edits[{index}] in {path}. The oldText must match exactly including all whitespace and newlines."
                )
            });
        };
        let count = if needle.is_empty() {
            search.matches(candidate).count()
        } else {
            normalized.matches(needle.as_ref()).count()
        };
        if count > 1 {
            return Err(format!(
                "Found {count} occurrences of edits[{index}] in {path}. Each oldText must be unique."
            ));
        }
        matches.push(Replacement {
            range: start..start + candidate.len(),
            text: lf(&edit.new_text).into_owned(),
            index,
        });
    }
    matches.sort_unstable_by_key(|m| m.range.start);
    for pair in matches.windows(2) {
        if pair[0].range.end > pair[1].range.start {
            return Err(format!(
                "edits[{}] and edits[{}] overlap in {path}",
                pair[0].index, pair[1].index
            ));
        }
    }
    if wide {
        Ok(widen(base, search, &matches))
    } else {
        Ok(matches)
    }
}

// Unicode normalization can change byte offsets. Map affected lines back to the
// original instead of copying the normalized version of every untouched line.
fn widen(base: &str, normalized: &str, matches: &[Replacement]) -> Vec<Replacement> {
    let starts = |s: &str| {
        std::iter::once(0)
            .chain(s.match_indices('\n').map(|(i, _)| i + 1))
            .chain(std::iter::once(s.len()))
            .collect::<Vec<_>>()
    };
    let original = starts(base);
    let norm = starts(normalized);
    let mut widened = Vec::new();
    let mut i = 0;
    while i < matches.len() {
        let from = norm.partition_point(|n| *n <= matches[i].range.start) - 1;
        let mut end = norm.partition_point(|n| *n < matches[i].range.end);
        let mut cursor = norm[from];
        let mut text = String::new();
        while let Some(m) = matches.get(i).filter(|m| m.range.start < norm[end]) {
            end = end.max(norm.partition_point(|n| *n < m.range.end));
            text.push_str(&normalized[cursor..m.range.start]);
            text.push_str(&m.text);
            cursor = m.range.end;
            i += 1;
        }
        text.push_str(&normalized[cursor..norm[end]]);
        widened.push(Replacement {
            range: original[from]..original[end],
            text,
            index: i - 1,
        });
    }
    widened
}

fn restore(original: &str, replacements: &[Replacement]) -> String {
    let mut crlf = original.match_indices("\r\n").map(|(i, _)| i).peekable();
    let mut extra = 0;
    let mut position = |offset: usize| {
        while crlf.next_if(|&at| at < offset + extra).is_some() {
            extra += 1;
        }
        offset + extra
    };
    let mut result = String::with_capacity(original.len());
    let mut push = |part: &str| {
        if result.ends_with('\r') && part.starts_with('\n') {
            result.push('\n');
        }
        result.push_str(part);
    };
    let mut cursor = 0;
    for m in replacements {
        let start = position(m.range.start);
        push(&original[cursor..start]);
        let lf = original[start..]
            .find('\n')
            .map(|i| i + start)
            .or_else(|| original[..start].rfind('\n'));
        match lf {
            Some(i) if original[..i].ends_with('\r') => push(&m.text.replace('\n', "\r\n")),
            None if original.contains('\r') => push(&m.text.replace('\n', "\r")),
            _ => push(&m.text),
        }
        cursor = position(m.range.end);
    }
    push(&original[cursor..]);
    result
}

/// Return the bytes to write and a patch of the LF-normalized, BOM-free document.
pub fn apply_edits(path: &str, original: &str, edits: &[Edit]) -> Result<(String, Diff), String> {
    let (bom, input) = original
        .strip_prefix('\u{feff}')
        .map_or(("", original), |s| ("\u{feff}", s));
    let base = lf(input);
    let replacements = changes(&base, path, edits)?;
    let mut updated = String::with_capacity(base.len());
    let mut cursor = 0;
    for m in &replacements {
        updated.push_str(&base[cursor..m.range.start]);
        updated.push_str(&m.text);
        cursor = m.range.end;
    }
    updated.push_str(&base[cursor..]);
    if updated == base {
        return Err(format!(
            "No changes made to {path}. The replacements produced identical content."
        ));
    }
    let diff = generate_diff(path, &base, &updated)?;
    if matches!(base, Cow::Owned(_)) {
        updated = restore(input, &replacements);
    }
    updated.insert_str(0, bom);
    Ok((updated, diff))
}

fn len_lines(s: &str) -> usize {
    s.as_bytes().iter().filter(|&&c| c == b'\n').count()
}

const CONTEXT: usize = 4;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayDiff {
    pub diff: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_changed_line: Option<usize>,
}

fn patch_header(path: &str) -> Result<String, String> {
    if path.contains(['\r', '\n', '\0']) {
        return Err("Invalid patch path".into());
    }
    Ok(format!("--- {path}\n+++ {path}\n"))
}

/// A file-header-only patch with four lines of context. Inputs are raw file
/// contents. This preserves BOMs, CRLFs and the absence of a final line feed.
pub fn generate_unified_patch(path: &str, old: &str, new: &str) -> Result<String, String> {
    let mut patch = patch_header(path)?;
    render(old, new, None, Some(&mut patch));
    Ok(patch)
}

/// Pi's display diff uses 1-based line numbers with a shared number width.
pub fn generate_diff_string(old: &str, new: &str) -> DisplayDiff {
    let mut diff = String::new();
    let first_changed_line = render(old, new, Some(&mut diff), None);
    DisplayDiff {
        diff,
        first_changed_line,
    }
}

/// Generate both representations from a single set of hunks.
pub fn generate_diff(path: &str, old: &str, new: &str) -> Result<Diff, String> {
    let mut patch = patch_header(path)?;
    let mut diff = String::new();
    let first_changed_line = render(old, new, Some(&mut diff), Some(&mut patch));
    Ok(Diff {
        diff,
        patch,
        first_changed_line,
    })
}

/// Lexora's Linux workspace skips details for large files. JavaScript string
/// lengths count UTF-16 units and split("\n") includes the final empty line.
pub fn linux_edit_details(path: &str, old: &str, new: &str) -> Result<Option<Diff>, String> {
    const MAX_UNITS: usize = 64 * 1024;
    if old.len().saturating_add(new.len()) > 3 * MAX_UNITS
        || old
            .encode_utf16()
            .chain(new.encode_utf16())
            .nth(MAX_UNITS)
            .is_some()
        || len_lines(old) + len_lines(new) + 2 > 4000
    {
        return Ok(None);
    }
    generate_diff(path, old, new).map(Some)
}

// Skip unchanged whole lines beyond the context window before running Myers.
fn render(
    old: &str,
    new: &str,
    mut display: Option<&mut String>,
    mut patch: Option<&mut String>,
) -> Option<usize> {
    if old == new {
        return None;
    }
    let mut first_changed_line = None;
    let width = if display.is_some() {
        (1 + len_lines(old).max(len_lines(new))).to_string().len()
    } else {
        0
    };
    let mut offset: usize = 0;
    let mut start = 0;
    for (a, b) in old.split_inclusive('\n').zip(new.split_inclusive('\n')) {
        if a != b {
            break;
        }
        offset += 1;
        start += a.len();
    }
    let mut old_end = old.len();
    let mut new_end = new.len();
    let mut suffix = 0;
    for (a, b) in old[start..]
        .split_inclusive('\n')
        .rev()
        .zip(new[start..].split_inclusive('\n').rev())
    {
        if a != b {
            break;
        }
        suffix += 1;
        old_end -= a.len();
        new_end -= b.len();
    }
    for _ in 0..offset.min(CONTEXT) {
        start = old[..start - 1].rfind('\n').map_or(0, |n| n + 1);
    }
    for _ in 0..suffix.min(CONTEXT) {
        let bytes = old[old_end..]
            .find('\n')
            .map_or(old.len() - old_end, |i| i + 1);
        old_end += bytes;
        new_end += bytes;
    }
    offset = offset.saturating_sub(CONTEXT);
    // jsdiff treats lone CR as data. TextDiff::from_lines also splits at CR.
    let before: Vec<_> = old[start..old_end].split_inclusive('\n').collect();
    let after: Vec<_> = new[start..new_end].split_inclusive('\n').collect();
    let changes = TextDiff::from_slices(&before, &after);
    for group in changes.grouped_ops(CONTEXT) {
        let (Some(first), Some(last)) = (group.first(), group.last()) else {
            continue;
        };
        if let Some(diff) = display.as_deref_mut()
            && (offset > 0 || !diff.is_empty())
        {
            writeln!(diff, " {:width$} ...", "").unwrap();
        }
        let old_start = first.old_range().start;
        let new_start = first.new_range().start;
        let old_count = last.old_range().end - old_start;
        let new_count = last.new_range().end - new_start;
        let mut left = old_start + offset + 1;
        let mut right = new_start + offset + 1;
        if let Some(patch) = patch.as_deref_mut() {
            writeln!(
                patch,
                "@@ -{},{old_count} +{},{new_count} @@",
                left - usize::from(old_count == 0),
                right - usize::from(new_count == 0)
            )
            .unwrap();
        }
        for change in group.iter().flat_map(|op| changes.iter_changes(op)) {
            if change.tag() != ChangeTag::Equal {
                first_changed_line.get_or_insert(right);
            }
            let (sign, num) = match change.tag() {
                ChangeTag::Delete => ('-', left),
                ChangeTag::Insert => ('+', right),
                ChangeTag::Equal => (' ', left),
            };
            if sign != '+' {
                left += 1;
            }
            if sign != '-' {
                right += 1;
            }
            let value = change.value();
            if let Some(diff) = display.as_deref_mut() {
                writeln!(
                    diff,
                    "{sign}{num:width$} {}",
                    value.strip_suffix('\n').unwrap_or(value)
                )
                .unwrap();
            }
            if let Some(patch) = patch.as_deref_mut() {
                patch.push(sign);
                patch.push_str(value);
                if !value.ends_with('\n') {
                    patch.push_str("\n\\ No newline at end of file\n");
                }
            }
        }
    }
    if let Some(diff) = display {
        if suffix > CONTEXT && !diff.is_empty() {
            writeln!(diff, " {:width$} ...", "").unwrap();
        }
        diff.pop();
    }
    first_changed_line
}
