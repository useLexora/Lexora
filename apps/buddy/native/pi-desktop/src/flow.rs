//! Bound the live deltas of one provider, without a reply for each batch.
//! Once a window is full, stop polling its source until the consumer drains it.
//! The caller's cancellation select also covers the wait for that reply.
use crate::Peer;
use futures::{
    FutureExt, StreamExt,
    stream::{self, BoxStream, Fuse},
};
use lexora_agent_core::{ProviderEvent, StopReason};
use serde::Deserialize;
use std::num::NonZeroUsize;

#[derive(Clone, Copy, Deserialize)]
pub struct Window {
    events: NonZeroUsize,
    bytes: NonZeroUsize,
}

#[derive(Default)]
struct Sent {
    events: usize,
    bytes: usize,
}

impl Sent {
    fn accepts(&self, limit: Window, bytes: usize) -> bool {
        // An indivisible event larger than the byte budget occupies a whole
        // window. It cannot sit behind another event or block forever.
        self.events == 0
            || (self.events < limit.events.get()
                && self.bytes.saturating_add(bytes) <= limit.bytes.get())
    }

    fn record(&mut self, bytes: usize) {
        self.events += 1;
        self.bytes += bytes;
    }
}

type Events = BoxStream<'static, ProviderEvent>;

struct Forwarder {
    source: Fuse<Events>,
    peer: Peer,
    window: Option<Window>,
    sent: Sent,
    batch_size: usize,
    held: Option<ProviderEvent>,
    wire: Vec<u8>,
}

// A record is tag:u8, index:u32le, byte length:u32le, then UTF-8.
// Only infrequent structured events use JSON. Charge the previous JSON byte
// size even on the binary path, so no sender can exceed its negotiated window.
fn encode_delta(target: &mut Vec<u8>, event: &ProviderEvent) -> Result<usize, String> {
    use ProviderEvent::*;
    let (tag, index, data, name) = match event {
        TextDelta {
            content_index,
            delta,
        } => (1, *content_index, delta, "text_delta"),
        ThinkingDelta {
            content_index,
            delta,
        } => (2, *content_index, delta, "thinking_delta"),
        ToolCallDelta {
            content_index,
            delta,
        } => (3, *content_index, delta, "toolcall_delta"),
        _ => {
            let start = target.len();
            target.extend_from_slice(&[0; 9]);
            serde_json::to_writer(&mut *target, event).map_err(|e| e.to_string())?;
            let length = target.len() - start - 9;
            let len = u32::try_from(length).map_err(|_| "Structured event too large")?;
            target[start + 5..start + 9].copy_from_slice(&len.to_le_bytes());
            return Ok(length);
        }
    };
    let index = u32::try_from(index).map_err(|_| "Invalid content index")?;
    let len = u32::try_from(data.len()).map_err(|_| "Delta too large")?;
    target.push(tag);
    target.extend_from_slice(&index.to_le_bytes());
    target.extend_from_slice(&len.to_le_bytes());
    target.extend_from_slice(data.as_bytes());
    let escaped = data
        .bytes()
        .map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 8 | 12 => 2,
            0..=31 => 6,
            _ => 1,
        })
        .sum::<usize>();
    Ok(br#"{"type":"","contentIndex":,"delta":""}"#.len()
        + name.len()
        + (index.checked_ilog10().unwrap_or(0) as usize + 1)
        + escaped)
}

impl Forwarder {
    async fn batch(&mut self) -> Result<Vec<ProviderEvent>, String> {
        let mut batch = Vec::new();
        self.wire.clear();
        while batch.len() < self.batch_size {
            // Flush on Pending. Only wait for input if nothing is ready.
            let next = if let Some(event) = self.held.take() {
                Some(event)
            } else if batch.is_empty() {
                self.source.next().await
            } else {
                self.source.next().now_or_never().flatten()
            };
            let Some(event) = next else { break };
            if matches!(
                event,
                ProviderEvent::Finish { .. }
                    | ProviderEvent::Done { .. }
                    | ProviderEvent::Error { .. }
            ) {
                // The terminal result travels separately and needs no credit.
                batch.push(event);
                break;
            }

            let mark = self.wire.len();
            let bytes = encode_delta(&mut self.wire, &event)?;
            if let Some(window) = self.window {
                if !self.sent.accepts(window, bytes) {
                    if !batch.is_empty() {
                        self.wire.truncate(mark);
                        self.held = Some(event);
                        break;
                    }
                    self.peer.call("drain", ()).await?;
                    self.sent = Sent::default();
                }
                self.sent.record(bytes);
            }
            batch.push(event);
            if let Some(limit) = self.window
                && (self.sent.events == limit.events.get() || self.sent.bytes >= limit.bytes.get())
            {
                break;
            }
        }
        if !self.wire.is_empty() {
            (self.peer.receive)(crate::Frame::Deltas(std::mem::take(&mut self.wire)))?;
        }
        Ok(batch)
    }
}

pub fn forward(source: Events, peer: Peer, window: Option<Window>, raw: bool) -> Events {
    let state = Forwarder {
        source: source.fuse(),
        peer,
        window,
        sent: Sent::default(),
        // A raw provider hook is a barrier between events.
        batch_size: if raw { 1 } else { 64 },
        held: None,
        wire: Vec::new(),
    };
    stream::unfold(state, |mut state| async move {
        let batch = match state.batch().await {
            Ok(batch) if batch.is_empty() => return None,
            Ok(batch) => batch,
            Err(error) => vec![ProviderEvent::Finish {
                reason: StopReason::Error,
                usage: None,
                provider_thinking_level: None,
                error_message: Some(error),
            }],
        };
        Some((stream::iter(batch), state))
    })
    .flatten()
    .boxed()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_deltas_preserve_index_utf8_and_original_byte_budget() {
        use ProviderEvent::*;
        let text = "你\n\r\t\x01\x08\x0c\\\"🌳";
        for event in [
            TextDelta {
                content_index: 0,
                delta: text.into(),
            },
            ThinkingDelta {
                content_index: 12,
                delta: text.into(),
            },
            ToolCallDelta {
                content_index: 123,
                delta: text.into(),
            },
            TextStart { content_index: 1 },
        ] {
            let mut wire = vec![0xff];
            let bytes = encode_delta(&mut wire, &event).unwrap();
            assert_eq!(bytes, serde_json::to_vec(&event).unwrap().len());
            assert_eq!(
                u32::from_le_bytes(wire[6..10].try_into().unwrap()) as usize,
                wire.len() - 10
            );
            if wire[1] != 0 {
                assert_eq!(&wire[10..], text.as_bytes());
                assert_eq!(
                    u32::from_le_bytes(wire[2..6].try_into().unwrap()),
                    [0, 12, 123][wire[1] as usize - 1]
                );
            }
        }
    }

    #[test]
    fn count_and_serialized_byte_budgets_both_apply() {
        let limit: Window = serde_json::from_str(r#"{"events":2,"bytes":10}"#).unwrap();
        let mut sent = Sent::default();
        sent.record(4);
        assert!(!sent.accepts(limit, 7));
        assert!(sent.accepts(limit, 6));
        sent.record(1);
        assert!(!sent.accepts(limit, 1));
    }

    #[test]
    fn oversized_events_need_an_empty_window_and_keep_it_exclusive() {
        let limit: Window = serde_json::from_str(r#"{"events":32,"bytes":10}"#).unwrap();
        let mut sent = Sent::default();
        assert!(sent.accepts(limit, 11));
        sent.record(11);
        assert!(!sent.accepts(limit, 1));
        assert!(!sent.accepts(limit, 11));
    }

    #[test]
    fn rejects_zero_sized_windows() {
        assert!(serde_json::from_str::<Window>(r#"{"events":0,"bytes":1}"#).is_err());
        assert!(serde_json::from_str::<Window>(r#"{"events":1,"bytes":0}"#).is_err());
    }
}
