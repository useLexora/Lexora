//! The visible text borrows its source, even for a partially retained tail.
use serde::Serialize;

pub const DEFAULT_MAX_BYTES: usize = 50 * 1024;
pub const DEFAULT_MAX_LINES: usize = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Bound {
    Lines,
    Bytes,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Truncation<'a> {
    pub content: &'a str,
    pub truncated: bool,
    pub truncated_by: Option<Bound>,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub output_lines: usize,
    pub output_bytes: usize,
    pub last_line_partial: bool,
    pub first_line_exceeds_limit: bool,
    pub max_lines: usize,
    pub max_bytes: usize,
}

fn truncate(s: &str, max_lines: usize, max_bytes: usize, tail: bool) -> Truncation<'_> {
    let lines = s.split_terminator('\n');
    let total_lines = lines.clone().count();
    let mut r = Truncation {
        content: s,
        truncated: total_lines > max_lines || s.len() > max_bytes,
        truncated_by: None,
        total_lines,
        total_bytes: s.len(),
        output_lines: total_lines,
        output_bytes: s.len(),
        last_line_partial: false,
        first_line_exceeds_limit: false,
        max_lines,
        max_bytes,
    };
    if !r.truncated {
        return r;
    }
    let body = s.strip_suffix('\n').unwrap_or(s);
    let mut bytes = 0;
    let mut count = 0;
    let mut blank = true;
    let mut lines = lines;
    r.truncated_by = Some(Bound::Lines);
    while count < max_lines {
        let Some(line) = (if tail {
            lines.next_back()
        } else {
            lines.next()
        }) else {
            break;
        };
        let separator = usize::from(count > 0);
        if bytes + separator + line.len() > max_bytes {
            r.truncated_by = Some(Bound::Bytes);
            if !tail {
                r.first_line_exceeds_limit = count == 0;
            } else if count == 0
                || (blank && !line.trim().is_empty() && max_bytes > bytes + separator)
            {
                let left = max_bytes.saturating_sub(bytes + separator);
                bytes += separator + line.len()
                    - line.ceil_char_boundary(line.len().saturating_sub(left));
                count += 1;
                r.last_line_partial = true;
                if count == max_lines {
                    r.truncated_by = Some(Bound::Lines);
                }
            }
            break;
        }
        blank &= line.trim().is_empty();
        bytes += separator + line.len();
        count += 1;
    }
    r.content = if tail {
        &body[body.len() - bytes..]
    } else {
        &body[..bytes]
    };
    r.output_lines = count;
    r.output_bytes = bytes;
    r
}

pub fn truncate_head(text: &str, max_lines: usize, max_bytes: usize) -> Truncation<'_> {
    truncate(text, max_lines, max_bytes, false)
}

pub fn truncate_tail(text: &str, max_lines: usize, max_bytes: usize) -> Truncation<'_> {
    truncate(text, max_lines, max_bytes, true)
}
