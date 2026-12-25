use super::{DEFAULT_MAX_BYTES, check, definition, text_result, truncate_head, utf16_prefix};
use async_trait::async_trait;
use futures::{StreamExt, stream::BoxStream};
use lexora_agent_core::{Invocation, Tool};
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchQuery {
    List,
    Find {
        glob: String,
        fetch: usize,
    },
    Grep {
        pattern: String,
        glob: Option<String>,
        literal: bool,
        ignore_case: bool,
        context: usize,
    },
}

#[derive(Debug)]
pub enum SearchRow {
    Entry {
        path: String,
        directory: bool,
    },
    Line {
        path: String,
        line: usize,
        text: String,
        matched: bool,
    },
}

/// Resolve the authorized root and supply relative paths. The host owns file
/// traversal, ignore rules, glob and regex matching. Grep emits lines in file
/// order with overlapping context windows merged. Dropping the stream must
/// stop the search. User strings are data, never interpolated shell arguments.
#[async_trait]
pub trait SearchOperations: Send + Sync {
    async fn scan(
        &self,
        inv: &Invocation,
        path: &str,
        query: SearchQuery,
    ) -> Result<BoxStream<'static, Result<SearchRow, String>>, String>;
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Find,
    List,
    Grep,
}

#[derive(Default)]
struct Rows {
    count: usize,
    bytes: usize,
    content: String,
}

impl Rows {
    fn push(&mut self, line: &str) {
        let sep = usize::from(self.count > 0);
        if self.bytes <= DEFAULT_MAX_BYTES {
            if sep > 0 {
                self.content.push('\n')
            }
            // Keep a complete line when possible and one extra byte's
            // worth of text to distinguish "exactly fits" from clipped.
            let remaining = DEFAULT_MAX_BYTES.saturating_sub(self.content.len());
            let end = line.ceil_char_boundary(line.len().min(remaining + 1));
            self.content.push_str(&line[..end]);
        }
        self.count += 1;
        self.bytes += line.len() + sep;
    }

    fn finish(self, kind: Kind, limit: usize, over: bool, clipped: bool) -> Value {
        if self.count == 0 {
            return text_result(
                match kind {
                    Kind::List => "(empty directory)",
                    Kind::Find => "No files found matching pattern",
                    Kind::Grep => "No matches found",
                },
                Value::Null,
            );
        }
        let mut cut = truncate_head(&self.content, usize::MAX, DEFAULT_MAX_BYTES);
        cut.total_bytes = self.bytes;
        cut.total_lines = self.count;
        let mut text = cut.content.to_owned();
        let mut details = json!({});
        let mut notices = vec![];
        if over {
            let (key, noun) = match kind {
                Kind::Find => ("resultLimitReached", "results"),
                Kind::List => ("entryLimitReached", "entries"),
                Kind::Grep => ("matchLimitReached", "matches"),
            };
            details[key] = limit.into();
            notices.push(format!("{limit} {noun} limit reached"));
        }
        if cut.truncated {
            details["truncation"] = json!(cut);
            notices.push("50.0KB limit reached".into());
        }
        if clipped {
            details["linesTruncated"] = true.into();
            notices
                .push("Some lines truncated to 500 chars. Use read tool to see full lines".into());
        }
        if !notices.is_empty() {
            text.push_str(&format!("\n\n[{}]", notices.join(". ")))
        }
        text_result(text, details)
    }
}

fn glob(pattern: &str) -> String {
    if let Some(neg) = pattern.strip_prefix('!') {
        format!("!{}", neg.trim_start_matches("./"))
    } else {
        pattern.trim_start_matches("./").to_owned()
    }
}

async fn execute(
    inv: Invocation,
    ops: Arc<dyn SearchOperations>,
    kind: Kind,
) -> Result<Value, String> {
    check(&inv)?;
    let args = &inv.args;
    let default = match kind {
        Kind::List => 500,
        Kind::Find => 1000,
        Kind::Grep => 100,
    };
    let limit = args["limit"]
        .as_f64()
        .map(|n| (n as usize).max(1))
        .unwrap_or(default);
    let context = args["context"].as_f64().unwrap_or(0.) as usize;
    let path = args["path"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(".");
    let pattern = || args["pattern"].as_str().ok_or("Expected pattern");
    let query = match kind {
        Kind::List => SearchQuery::List,
        Kind::Find => SearchQuery::Find {
            glob: pattern()?.trim_start_matches("./").into(),
            fetch: limit.saturating_add(1),
        },
        Kind::Grep => SearchQuery::Grep {
            pattern: pattern()?.into(),
            glob: args["glob"].as_str().map(glob),
            literal: args["literal"] == true,
            ignore_case: args["ignoreCase"] == true,
            context,
        },
    };
    let mut stream = tokio::select! {
        biased;
        _ = inv.signal.cancelled() => return Err("Operation aborted".into()),
        result = ops.scan(&inv, path, query) => result?
    };
    let mut rows = Rows::default();
    let mut entries = vec![];
    let mut over = false;
    let mut clipped = false;
    let mut matches = 0;
    let mut last = None::<(String, usize)>;
    loop {
        let row = tokio::select! {
            biased;
            _ = inv.signal.cancelled() => return Err("Operation aborted".into()),
            row = stream.next() => row
        };
        let Some(row) = row else { break };
        match row? {
            SearchRow::Entry {
                mut path,
                directory,
            } if kind != Kind::Grep => {
                if kind == Kind::List {
                    if directory && !path.ends_with('/') {
                        path.push('/');
                    }
                    entries.push(path);
                } else {
                    if rows.count == limit {
                        over = true;
                        break;
                    }
                    rows.push(path.trim_start_matches("./"));
                }
            }
            SearchRow::Line {
                path,
                line,
                text,
                matched,
            } if kind == Kind::Grep => {
                let mut direct = matched;
                if let Some((file, end)) = &last {
                    over |= matched;
                    if file != &path || line > *end {
                        if over {
                            break;
                        }
                        continue;
                    }
                    direct = false;
                } else if matched {
                    matches += 1;
                    if matches == limit {
                        last = Some((path.clone(), line.saturating_add(context)));
                    }
                }
                let separator = if direct { ':' } else { '-' };
                let text = text.strip_suffix('\n').unwrap_or(&text);
                let text = text.strip_suffix('\r').unwrap_or(text);
                let display = utf16_prefix(text, 500);
                let suffix = if display.len() < text.len() {
                    clipped = true;
                    "... [truncated]"
                } else {
                    ""
                };
                rows.push(&format!(
                    "{path}{separator}{line}{separator} {display}{suffix}"
                ));
                if over && last.as_ref().is_some_and(|(_, end)| line >= *end) {
                    break;
                }
            }
            _ => return Err("Unexpected result from search provider".into()),
        }
    }
    if kind == Kind::List {
        entries.sort_by_cached_key(|s| s.to_lowercase());
        over = entries.len() > limit;
        for entry in entries.iter().take(limit) {
            rows.push(entry)
        }
    }
    if kind == Kind::Grep && matches == 0 {
        return Ok(text_result("No matches found", Value::Null));
    }
    Ok(rows.finish(kind, limit, over, clipped))
}

pub fn search_tools(ops: Arc<dyn SearchOperations>) -> [Tool; 3] {
    let mut base = json!({"path": {"type": "string"}, "limit": {"type": "number"}});
    let list = ops.clone();
    let find = ops.clone();
    let ls = definition(
        "ls",
        "List entries including hidden files, with a slash after directories.",
        base.clone(),
        &[],
        move |inv| execute(inv, list.clone(), Kind::List),
    );
    base["pattern"] = json!({"type": "string"});
    let find = definition(
        "find",
        "Find relative paths using a glob pattern.",
        base.clone(),
        &["pattern"],
        move |inv| execute(inv, find.clone(), Kind::Find),
    );
    base["context"] = json!({"type": "number"});
    base["glob"] = json!({"type": "string"});
    base["ignoreCase"] = json!({"type": "boolean"});
    base["literal"] = json!({"type": "boolean"});
    let grep = definition(
        "grep",
        "Search files for regex or literal matches with optional surrounding lines.",
        base,
        &["pattern"],
        move |inv| execute(inv, ops.clone(), Kind::Grep),
    );
    [find, grep, ls]
}
