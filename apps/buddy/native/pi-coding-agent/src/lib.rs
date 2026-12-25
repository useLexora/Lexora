//! Headless Pi sessions for Lexora Buddy. The host supplies model credentials,
//! approved resources and tool operations. See LICENSE.pi for attribution.
#![forbid(unsafe_code)]

pub mod compaction;
pub mod journal;
pub mod resources;
pub mod retry;
pub mod runtime;
pub mod session;
pub mod tools;
pub mod warming;

pub use journal::SessionManager;
pub use session::{
    AgentSession, CompactionReason, Observer, Phase, Queue, SessionError, SessionEvent,
    SessionOptions,
};
