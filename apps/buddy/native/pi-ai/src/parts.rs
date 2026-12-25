//! Ordered text and thought blocks with a shared index space for tool calls.
//! The agent owns the growing strings. Keep only the active block kind here.
use crate::Output;
use lexora_agent_core::ProviderEvent as Event;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Text,
    Thinking,
}

#[derive(Default)]
pub(crate) struct Parts {
    next: usize,
    active: Option<(Kind, usize)>,
}

impl Parts {
    pub(crate) fn close(&mut self, out: &mut Output) {
        if let Some((kind, content_index)) = self.active.take() {
            out.emit(match kind {
                Kind::Text => Event::TextEnd {
                    content_index,
                    content_signature: None,
                },
                Kind::Thinking => Event::ThinkingEnd {
                    content_index,
                    content_signature: None,
                },
            });
        }
    }

    pub(crate) fn tool(&mut self, out: &mut Output) -> usize {
        self.close(out);
        let index = self.next;
        self.next += 1;
        index
    }

    pub(crate) fn delta(
        &mut self,
        out: &mut Output,
        kind: Kind,
        delta: String,
        signature: Option<String>,
    ) {
        let content_index = match self.active {
            Some((active, index)) if active == kind => index,
            _ => {
                self.close(out);
                let content_index = self.next;
                self.next += 1;
                self.active = Some((kind, content_index));
                out.emit(match kind {
                    Kind::Text => Event::TextStart { content_index },
                    Kind::Thinking => Event::ThinkingStart { content_index },
                });
                content_index
            }
        };
        // Google can send a signature on the first part only. Apply it before
        // the visible delta, preserving it across later, unsigned fragments.
        if let Some(signature) = signature.filter(|s| !s.is_empty()) {
            out.emit(Event::BlockSignature {
                content_index,
                signature: signature.into(),
            });
        }
        out.emit(match kind {
            Kind::Text => Event::TextDelta {
                content_index,
                delta,
            },
            Kind::Thinking => Event::ThinkingDelta {
                content_index,
                delta,
            },
        });
    }
}
