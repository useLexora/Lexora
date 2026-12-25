//! Streaming JSON argument previews shared by native and proxy providers.
use serde_json::{Value, json};

// Tool argument previews are updated in place. Keep the open path and incomplete tokens
// per call, never the raw JSON on the visible block. The server's final toolCall wins.
#[derive(Default)]
pub(crate) struct Arguments {
    started: bool,
    done: bool,
    path: Vec<Slot>,
    key: Option<String>,
    quoted: Option<Quoted>,
    scalar: String,
    preview: Option<Slot>,
}

enum Slot {
    Key(String),
    Index(usize),
}

impl Slot {
    fn get<'a>(&self, parent: &'a mut Value) -> &'a mut Value {
        match self {
            Self::Key(key) => &mut parent[key],
            Self::Index(index) => &mut parent[*index],
        }
    }

    fn insert(parent: &mut Value, key: Option<String>, value: Value) -> Option<Self> {
        if let Some(items) = parent.as_array_mut() {
            items.push(value);
            return Some(Self::Index(items.len() - 1));
        }
        let key = key?;
        parent[&key] = value;
        Some(Self::Key(key))
    }
}

impl Arguments {
    fn container<'a>(&self, root: &'a mut Value) -> &'a mut Value {
        self.path.iter().fold(root, |parent, slot| slot.get(parent))
    }

    pub(crate) fn append(&mut self, root: &mut Value, delta: &str) {
        // Most chunks inside a long tool string contain no JSON syntax.
        // Append them directly to the preview, retaining split-escape handling.
        if let Some(Quoted {
            slot: Some(slot),
            escape,
            high: None,
            ..
        }) = &self.quoted
            && escape.is_empty()
            && !delta.contains(['"', '\\'])
            && let Value::String(text) = slot.get(self.container(root))
        {
            text.push_str(delta);
            return;
        }
        // An incomplete literal may turn into a different number or an invalid token.
        if let Some(slot) = self.preview.take() {
            let parent = self.container(root);
            match slot {
                Slot::Index(_) => {
                    parent.as_array_mut().unwrap().pop();
                }
                Slot::Key(key) => {
                    parent.as_object_mut().unwrap().remove(&key);
                }
            }
        }
        for ch in delta.chars() {
            if self.done {
                break;
            }
            if let Some(quoted) = &mut self.quoted {
                if quoted.push(ch) {
                    let mut quoted = self.quoted.take().unwrap();
                    if quoted.slot.is_some() {
                        quoted.flush(self.container(root));
                    } else {
                        self.key = Some(quoted.text);
                    }
                }
                continue;
            }
            if !self.started {
                if !ch.is_whitespace() {
                    self.started = ch == '{';
                    self.done = !self.started;
                }
                continue;
            }
            if !ch.is_whitespace() && !matches!(ch, '"' | ',' | ':' | '[' | ']' | '{' | '}') {
                self.scalar.push(ch);
                continue;
            }
            let parent = self.container(root);
            if !self.scalar.is_empty() {
                let key = self.key.take();
                if let Some(value) = scalar_value(&self.scalar, false) {
                    Slot::insert(parent, key, value);
                }
                self.scalar.clear();
            }
            match ch {
                '"' => {
                    let slot = Slot::insert(parent, self.key.take(), Value::String(String::new()));
                    self.quoted = Some(Quoted {
                        slot,
                        ..Default::default()
                    });
                }
                '[' | '{' => {
                    // Match serde_json's bounded recursion when previewing untrusted arguments.
                    if self.path.len() >= 127 {
                        self.done = true;
                        break;
                    }
                    let value = if ch == '{' { json!({}) } else { json!([]) };
                    if let Some(slot) = Slot::insert(parent, self.key.take(), value) {
                        self.path.push(slot);
                    } else {
                        self.done = true;
                    }
                }
                '}' | ']' => {
                    self.key = None;
                    self.done = self.path.pop().is_none();
                }
                ',' => self.key = None,
                _ => {}
            }
        }
        let parent = self.container(root);
        if let Some(quoted) = &mut self.quoted {
            quoted.flush(parent);
        } else if !self.scalar.is_empty()
            && self.scalar.len() <= 64
            && let Some(value) = scalar_value(&self.scalar, true)
        {
            self.preview = Slot::insert(parent, self.key.clone(), value);
        }
    }
}

fn scalar_value(token: &str, pending: bool) -> Option<Value> {
    let mut token = token;
    if pending {
        for (literal, value) in [
            ("true", Value::Bool(true)),
            ("false", Value::Bool(false)),
            ("null", Value::Null),
        ] {
            if literal.starts_with(token) {
                return Some(value);
            }
        }
        if let Some(base) = token.trim_end_matches(['+', '-']).strip_suffix(['e', 'E']) {
            token = base;
        }
    }
    serde_json::from_str(token).ok()
}

#[derive(Default)]
struct Quoted {
    // No slot means this is the next object key.
    slot: Option<Slot>,
    text: String,
    escape: String,
    high: Option<u16>,
}

impl Quoted {
    fn flush(&mut self, parent: &mut Value) {
        if let Some(slot) = &self.slot
            && let Value::String(value) = slot.get(parent)
        {
            value.push_str(&self.text);
            self.text.clear();
        }
    }

    fn finish_high(&mut self) {
        if self.high.take().is_some() {
            self.text.push(char::REPLACEMENT_CHARACTER);
        }
    }

    // Only an unescaped closing quote ends the string. Hold split escapes across deltas.
    fn push(&mut self, ch: char) -> bool {
        if self.escape == "\\" {
            if ch == 'u' {
                self.escape.push(ch);
                return false;
            }
            self.finish_high();
            self.escape.clear();
            let decoded = match ch {
                '"' | '\\' | '/' => ch,
                'b' => '\x08',
                'f' => '\x0c',
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                _ => {
                    self.text.push('\\');
                    ch
                }
            };
            self.text.push(decoded);
            return false;
        }
        if !self.escape.is_empty() {
            if ch.is_ascii_hexdigit() {
                self.escape.push(ch);
                if self.escape.len() == 6 {
                    let unit = u16::from_str_radix(&self.escape[2..], 16).unwrap();
                    self.escape.clear();
                    if (0xd800..=0xdbff).contains(&unit) {
                        self.finish_high();
                        self.high = Some(unit);
                    } else {
                        for decoded in
                            char::decode_utf16(self.high.take().into_iter().chain([unit]))
                        {
                            self.text
                                .push(decoded.unwrap_or(char::REPLACEMENT_CHARACTER));
                        }
                    }
                }
                return false;
            }
            self.finish_high();
            self.text.push_str(&self.escape);
            self.escape.clear();
        }
        if ch == '\\' {
            self.escape.push(ch);
            return false;
        }
        self.finish_high();
        if ch == '"' {
            return true;
        }
        self.text.push(ch);
        false
    }
}
