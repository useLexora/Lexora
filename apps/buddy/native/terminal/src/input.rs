use std::{
    io::Write,
    sync::{Condvar, Mutex, MutexGuard},
};

use anyhow::{Result, ensure};

#[derive(Default)]
struct Pending {
    bytes: Vec<u8>,
    closed: bool,
}

#[derive(Default)]
pub struct InputQueue {
    pending: Mutex<Pending>,
    available: Condvar,
}

impl InputQueue {
    fn lock(&self) -> MutexGuard<'_, Pending> {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn push(&self, data: &str) -> Result<()> {
        let mut pending = self.lock();
        ensure!(
            pending.bytes.len() + data.len() <= 16 * 1024 * 1024,
            "terminal input backlog exceeded 16 MiB"
        );
        pending.bytes.extend_from_slice(data.as_bytes());
        self.available.notify_one();
        Ok(())
    }

    pub fn close(&self) {
        self.lock().closed = true;
        self.available.notify_one();
    }

    pub fn write_to(&self, mut writer: impl Write) -> Result<()> {
        let mut bytes = Vec::new();
        loop {
            let mut pending = self
                .available
                .wait_while(self.lock(), |p| p.bytes.is_empty() && !p.closed)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if pending.closed {
                return Ok(());
            }
            std::mem::swap(&mut pending.bytes, &mut bytes);
            drop(pending);
            writer.write_all(&bytes)?;
            bytes.clear();
        }
    }
}
