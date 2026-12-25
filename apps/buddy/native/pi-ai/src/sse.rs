//! Incremental Pi SSE framing. Only a completed line is decoded as UTF-8.
use memchr::memchr2;
use std::{borrow::Cow, mem, str};

const DEFAULT_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub raw: Vec<String>,
}

#[derive(Debug, Default)]
struct Fields {
    event: Option<String>,
    data: String,
    has_data: bool,
    raw: Vec<String>,
}

impl Fields {
    fn line(&mut self, line: &str, capture: bool) {
        if capture {
            self.raw.push(line.to_owned());
        }
        let (name, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match name {
            "data" => {
                if self.has_data {
                    self.data.push('\n');
                }
                self.has_data = true;
                self.data.push_str(value);
            }
            "event" => self.event = Some(value.to_owned()),
            _ => {}
        }
    }

    fn flush(&mut self) -> Option<SseEvent> {
        let fields = mem::take(self);
        if !fields.has_data && fields.event.as_deref().is_none_or(str::is_empty) {
            return None;
        }
        Some(SseEvent {
            event: fields.event,
            data: fields.data,
            raw: fields.raw,
        })
    }
}

pub(crate) struct Frame<'a> {
    pub data: Cow<'a, str>,
    name: Option<String>,
    raw: Vec<String>,
}

/// The standalone decoder includes raw lines for diagnostics. The provider path
/// instead borrows the common single-line payload directly from the HTTP buffer.
pub struct SseDecoder {
    partial: Vec<u8>,
    fields: Fields,
    skip_lf: bool,
    first: bool,
    size: usize,
    limit: usize,
}

impl Default for SseDecoder {
    fn default() -> Self {
        Self::new(DEFAULT_LIMIT)
    }
}

impl SseDecoder {
    pub fn new(max_event_bytes: usize) -> Self {
        Self {
            partial: Vec::new(),
            fields: Fields::default(),
            skip_lf: false,
            first: true,
            size: 0,
            limit: max_event_bytes,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<SseEvent>, String> {
        self.collect(bytes, false)
    }

    /// Pi also accepts a final frame without an empty line.
    pub fn end(&mut self) -> Result<Vec<SseEvent>, String> {
        self.collect(&[], true)
    }

    fn collect(&mut self, mut input: &[u8], eof: bool) -> Result<Vec<SseEvent>, String> {
        let mut events = vec![];
        while let Some(frame) = self.next(&mut input, eof, true)? {
            events.push(SseEvent {
                event: frame.name,
                data: frame.data.into_owned(),
                raw: frame.raw,
            });
        }
        Ok(events)
    }

    pub(crate) fn next<'a>(
        &mut self,
        input: &mut &'a [u8],
        eof: bool,
        capture: bool,
    ) -> Result<Option<Frame<'a>>, String> {
        loop {
            if self.skip_lf && !input.is_empty() {
                if input[0] == b'\n' {
                    *input = &input[1..];
                }
                self.skip_lf = false;
            }
            if input.is_empty() && !eof {
                return Ok(None);
            }
            let end = memchr2(b'\r', b'\n', input);
            let len = end.unwrap_or(input.len());
            // Bound both the unfinished line and a stream of individually short fields.
            let before = self.size;
            self.size = self.size.saturating_add(len);
            if self.size > self.limit {
                return Err("SSE event exceeds the byte limit".into());
            }
            let (line, tail) = input.split_at(len);
            if end.is_none() && !eof {
                self.partial.extend_from_slice(line);
                *input = &[];
                return Ok(None);
            }
            if let Some((&delimiter, rest)) = tail.split_first() {
                self.skip_lf = delimiter == b'\r';
                *input = rest;
            } else {
                *input = &[];
            }

            if !line.is_empty() || !self.partial.is_empty() {
                self.size = self.size.saturating_add(1);
                if self.size > self.limit {
                    return Err("SSE event exceeds the byte limit".into());
                }
                // No partial line, metadata, or second data line. No frame allocation.
                if !capture
                    && before == 0
                    && !self.skip_lf
                    && input.starts_with(b"\n")
                    && let Some(data) = line.strip_prefix(b"data:")
                {
                    let data = data.strip_prefix(b" ").unwrap_or(data);
                    let data = str::from_utf8(data).map_err(|_| "Invalid UTF-8 in SSE event")?;
                    *input = &input[1..];
                    self.first = false;
                    self.size = 0;
                    return Ok(Some(Frame {
                        data: Cow::Borrowed(data),
                        name: None,
                        raw: vec![],
                    }));
                }
                let fragmented = !self.partial.is_empty();
                let bytes = if fragmented {
                    self.partial.extend_from_slice(line);
                    self.partial.as_slice()
                } else {
                    line
                };
                let bytes = if mem::take(&mut self.first) {
                    bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes)
                } else {
                    bytes
                };
                let text = str::from_utf8(bytes).map_err(|_| "Invalid UTF-8 in SSE event")?;
                let blank = text.is_empty();
                if !blank {
                    self.fields.line(text, capture);
                }
                self.partial.clear();
                if !blank && end.is_some() {
                    continue;
                }
            } else {
                self.first = false;
            }
            self.size = 0;
            if let Some(event) = self.fields.flush() {
                return Ok(Some(Frame {
                    data: Cow::Owned(event.data),
                    name: event.event,
                    raw: event.raw,
                }));
            }
            if input.is_empty() {
                return Ok(None);
            }
        }
    }
}
