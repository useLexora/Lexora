use super::{
    io::{digest, entry_names, open_regular},
    protocol::{Error, Result, SearchOptions},
    resources::{Root, contains, path_key, public_path, relative},
};
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io::Read,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const MAX_HITS: usize = 300;
const MAX_SIZE: u64 = 1024 * 1024;

fn patterns(value: &str) -> Option<GlobSet> {
    let mut set = GlobSetBuilder::new();
    let mut depth = 0_u32;
    for item in value.split(|c| {
        if c == '{' {
            depth += 1;
        }
        if c == '}' {
            depth = depth.saturating_sub(1);
        }
        c == ',' && depth == 0
    }) {
        let part = item.trim().trim_end_matches('/');
        if part.is_empty() {
            continue;
        }
        let path = if let Some(path) = part.strip_prefix("./").or_else(|| part.strip_prefix('/')) {
            path.to_owned()
        } else if part.starts_with("**/") {
            part.to_owned()
        } else {
            format!("**/{part}")
        };
        for expr in [&path, &format!("{path}/**")] {
            set.add(
                GlobBuilder::new(expr)
                    .literal_separator(true)
                    .case_insensitive(cfg!(windows))
                    .build()
                    .ok()?,
            );
        }
    }
    set.build().ok()
}

fn local_rules(root: &Root, parent: &str) -> Option<Gitignore> {
    let mut builder = GitignoreBuilder::new(root.path.join(parent));
    let mut any = false;
    for name in [".gitignore", ".ignore"] {
        let path = if parent.is_empty() {
            name.to_owned()
        } else {
            format!("{parent}/{name}")
        };
        let Ok(file) = open_regular(&root.dir, Path::new(&path)) else {
            continue;
        };
        let mut rules = String::new();
        if file.take(MAX_SIZE + 1).read_to_string(&mut rules).is_err()
            || rules.len() > MAX_SIZE as usize
        {
            continue;
        }
        for line in rules.lines() {
            if builder.add_line(None, line).is_ok() {
                any = true;
            }
        }
    }
    if any { builder.build().ok() } else { None }
}

fn preserve_case(found: &str, value: String) -> String {
    if found.is_empty() || !found.chars().any(char::is_alphabetic) {
        return value;
    }
    if found.to_uppercase() == found {
        return value.to_uppercase();
    }
    if found.to_lowercase() == found {
        return value.to_lowercase();
    }
    let mut chars = found.chars();
    if chars.next().is_some_and(char::is_uppercase) && !chars.any(char::is_uppercase) {
        let mut replacement = value.chars();
        if let Some(first) = replacement.next() {
            return format!(
                "{}{}",
                first.to_uppercase(),
                replacement.as_str().to_lowercase()
            );
        }
    }
    value
}

struct Search<'a> {
    pattern: Regex,
    options: &'a SearchOptions,
    hits: Vec<Value>,
    cancelled: &'a AtomicBool,
    deadline: Instant,
}

impl Search<'_> {
    fn stopped(&self) -> bool {
        self.hits.len() >= MAX_HITS
            || self.cancelled.load(Ordering::Relaxed)
            || Instant::now() > self.deadline
    }

    fn find_in_text(&mut self, path: &str, text: &str) -> Result<()> {
        if !self.options.regexp && !self.pattern.is_match(text) {
            return Ok(());
        }
        let mut base = 0;
        let mut etag = None;
        for (index, raw) in text.split_inclusive('\n').enumerate() {
            if index % 256 == 0 && self.stopped() {
                break;
            }
            let line = raw.strip_suffix('\n').unwrap_or(raw);
            let line = line.strip_suffix('\r').unwrap_or(line);
            let mut prior = 0;
            let mut column = 0;
            for captures in self.pattern.captures_iter(line) {
                let found = captures.get(0).unwrap();
                let before = &line[..found.start()];
                let word = |c: char| c.is_alphanumeric() || c == '_';
                if self.options.whole_word
                    && (before.chars().next_back().is_some_and(word)
                        || line[found.end()..].chars().next().is_some_and(word))
                {
                    continue;
                }
                column += line[prior..found.start()].encode_utf16().count();
                prior = found.start();
                let offset = before
                    .char_indices()
                    .rev()
                    .nth(59)
                    .map_or(0, |(idx, _)| idx);
                let length = found.as_str().encode_utf16().count();
                let snippet = line[offset..].chars().take(200).collect::<String>();
                let mut hit = json!({ "path":path, "line":index+1, "column":column+1, "length":length, "text":snippet, "offset":before[offset..].encode_utf16().count() });
                if let Some(replacement) = &self.options.replacement {
                    let mut value = String::new();
                    if self.options.regexp {
                        if found.len() > 4096 && replacement.contains('$') {
                            return Err(Error::Unsupported);
                        }
                        captures.expand(replacement, &mut value);
                    } else {
                        value.push_str(replacement);
                    }
                    if self.options.preserve_case {
                        value = preserve_case(found.as_str(), value);
                    }
                    if value.len() > 4096 {
                        return Err(Error::Unsupported);
                    }
                    hit["edit"] = json!({"etag":etag.get_or_insert_with(||digest(text.as_bytes())), "start":base + column, "text":value});
                }
                self.hits.push(hit);
                if self.stopped() {
                    return Ok(());
                }
            }
            if self.options.replacement.is_some() {
                base += raw.encode_utf16().count();
            }
        }
        Ok(())
    }
}

pub fn search(root: &Root, options: &SearchOptions, cancelled: &AtomicBool) -> Result<Value> {
    root.check()?;
    if options.query.len() > 1024 || options.query.is_empty() {
        return Err(Error::Invalid);
    }
    let expression = if options.regexp {
        options.query.clone()
    } else {
        regex::escape(&options.query)
    };
    let pattern = RegexBuilder::new(&expression)
        .case_insensitive(!options.case_sensitive)
        .size_limit(2 * 1024 * 1024)
        .build();
    let (Ok(pattern), Some(include), Some(exclude)) = (
        pattern,
        patterns(&options.include),
        patterns(&options.exclude),
    ) else {
        return Ok(json!({"hits": [], "limited":false, "invalid":true}));
    };
    let root_key = path_key(&root.path);
    let mut excluded = HashSet::new();
    for path in &options.excluded {
        let path = Path::new(path);
        let canonical = path.canonicalize().ok().map(public_path);
        for candidate in std::iter::once(path).chain(canonical.as_deref()) {
            let key = path_key(candidate);
            if contains(&key, &root_key) {
                return Ok(json!({ "hits": [], "limited": false }));
            }
            if contains(&root_key, &key) {
                excluded.insert(key);
            }
        }
    }
    let paths = options.paths.as_ref().map(|paths| {
        let mut allowed = HashSet::new();
        for path in paths {
            allowed.insert(path.as_str());
            for (i, _) in path.match_indices('/') {
                allowed.insert(&path[..i]);
            }
        }
        allowed
    });
    let mut directories = vec![(String::new(), Vec::<Arc<Gitignore>>::new())];
    let mut scan = Search {
        pattern,
        options,
        hits: Vec::new(),
        cancelled,
        deadline: Instant::now() + Duration::from_secs(8),
    };
    let mut bytes = Vec::new();
    let mut limited = false;
    let mut visited = 0;
    'scan: while let Some((parent, mut rules)) = directories.pop() {
        if !options.disregard_ignore
            && let Some(local) = local_rules(root, &parent)
        {
            rules.push(Arc::new(local));
        }
        let path = Path::new(if parent.is_empty() { "." } else { &parent });
        let Ok(entries) = entry_names(root, path) else {
            continue;
        };
        for name in entries.flatten() {
            if cancelled.load(Ordering::Relaxed) || root.revoked.load(Ordering::SeqCst) {
                return Err(Error::Cancelled);
            }
            visited += 1;
            if visited > 250_000 || scan.stopped() {
                limited = true;
                break 'scan;
            }
            let Ok(name) = name.into_string() else {
                continue;
            };
            if matches!(name.as_str(), ".git" | ".hg" | ".svn")
                || (!options.disregard_ignore
                    && matches!(
                        name.as_str(),
                        "node_modules"
                            | ".pnpm-store"
                            | ".output"
                            | "target"
                            | "dist"
                            | ".cache"
                            | ".next"
                    ))
            {
                continue;
            }
            let path = if parent.is_empty() {
                name
            } else {
                format!("{parent}/{name}")
            };
            if paths
                .as_ref()
                .is_some_and(|paths| !paths.contains(path.as_str()))
                || exclude.is_match(&path)
            {
                continue;
            }
            let Ok(local) = relative(&path) else { continue };
            if !excluded.is_empty() && excluded.contains(&path_key(&root.path.join(&local))) {
                continue;
            }
            let Ok(metadata) = root.dir.symlink_metadata(&local) else {
                continue;
            };
            if !rules.is_empty() {
                let absolute = root.path.join(&local);
                if rules
                    .iter()
                    .rev()
                    .map(|rule| rule.matched(&absolute, metadata.is_dir()))
                    .find(|m| !m.is_none())
                    .is_some_and(|m| m.is_ignore())
                {
                    continue;
                }
            }
            if metadata.is_dir() {
                directories.push((path, rules.clone()));
                continue;
            }
            if !metadata.is_file() || (!include.is_empty() && !include.is_match(&path)) {
                continue;
            }
            if options.names {
                if scan.pattern.is_match(&path) {
                    scan.hits.push(json!({"path": path}));
                }
            } else {
                if metadata.len() > MAX_SIZE {
                    continue;
                }
                let Ok(file) = open_regular(&root.dir, &local) else {
                    continue;
                };
                bytes.clear();
                if file.take(MAX_SIZE + 1).read_to_end(&mut bytes).is_err()
                    || bytes.len() > MAX_SIZE as usize
                    || bytes.contains(&0)
                {
                    continue;
                }
                let Ok(text) = std::str::from_utf8(&bytes) else {
                    continue;
                };
                scan.find_in_text(&path, text)?;
            }
            if scan.stopped() {
                limited = true;
                break 'scan;
            }
        }
    }
    root.check()?;
    scan.hits
        .sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    Ok(json!({"hits":scan.hits, "limited":limited}))
}
