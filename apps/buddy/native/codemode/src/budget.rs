use std::cell::Cell;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::json;

use super::{Result, finish};

fn timeout(limit: Duration) -> ! {
    finish(json!({
        "type": "timeout",
        "message": format!("Script exceeded its {} ms compute budget", limit.as_millis()),
    }))
}

// Count only guest execution, including compilation and microtasks. The parent
// independently enforces the wall-clock deadline and kills us on cancellation.
pub struct Budget {
    limit: Duration,
    remaining: Cell<Duration>,
    deadline: Cell<Instant>,
    control: Sender<Option<Instant>>,
}

impl Budget {
    pub fn new(limit: Duration) -> Self {
        // A watchdog covers native builtins that do not poll QuickJS interrupts.
        let (control, events) = mpsc::channel::<Option<Instant>>();
        thread::spawn(move || {
            while let Ok(Some(deadline)) = events.recv() {
                let wait = deadline.saturating_duration_since(Instant::now());
                match events.recv_timeout(wait) {
                    Ok(None) => continue,
                    Err(RecvTimeoutError::Timeout) => timeout(limit),
                    _ => break,
                }
            }
        });
        Self {
            limit,
            remaining: Cell::new(limit),
            deadline: Cell::new(Instant::now()),
            control,
        }
    }

    pub fn resume(&self) -> Result<()> {
        let deadline = Instant::now()
            .checked_add(self.remaining.get())
            .ok_or("Invalid compute timeout")?;
        self.deadline.set(deadline);
        self.control.send(Some(deadline))?;
        Ok(())
    }

    // Check at every bridge crossing too. If the watchdog thread is scheduled
    // late, an expired script still cannot start another tool or commit writes.
    pub fn check(&self) -> Duration {
        let remaining = self
            .deadline
            .get()
            .saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            timeout(self.limit);
        }
        remaining
    }

    pub fn pause(&self) -> Result<()> {
        self.remaining.set(self.check());
        self.control.send(None)?;
        Ok(())
    }
}
