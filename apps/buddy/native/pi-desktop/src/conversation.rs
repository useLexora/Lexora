//! A live conversation takes ownership of one restored projection. The
//! extension host persists opening events before starting the model. Only
//! a successfully completed turn may pass its references to the next one.
use crate::{Control, Engine, Reply, Run, Task, agent, session::Records};
use serde_json::Value;
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, Mutex},
};

type Transcript = Arc<Mutex<Records>>;
type Owner = Arc<Mutex<State>>;

enum State {
    Idle(Transcript),
    Prepared(Transcript),
    Running(Run),
    Closed,
}

/// One per live session. The service shares the engine, not the transcript.
pub struct Conversation {
    engine: Engine,
    owner: Owner,
}

impl Engine {
    /// Consume the one-shot restore key before any extension or tool runs.
    /// A missing key lets the host rebuild from the authoritative journal.
    pub fn open_conversation(&self, previous: Option<&str>) -> Option<Conversation> {
        let records = match previous {
            Some(key) => self.cache.lock().unwrap().take(key)?,
            None => Records::default(),
        };
        Some(Conversation {
            engine: self.clone(),
            owner: Arc::new(Mutex::new(State::Idle(Arc::new(Mutex::new(records))))),
        })
    }
}

impl Conversation {
    /// Synchronous opening has no callbacks. A malformed input or failed
    /// declaration must never leave a partially interned dictionary usable.
    pub fn begin(&self, input: &str) -> Reply {
        let mut state = self.owner.lock().unwrap();
        let State::Idle(records) = &*state else {
            return Err("Buddy conversation is busy or closed".into());
        };
        let result = catch_unwind(AssertUnwindSafe(|| {
            let input = serde_json::from_str(input).map_err(|e| e.to_string())?;
            agent::begin(&mut records.lock().unwrap(), input)
        }))
        .unwrap_or_else(|_| Err("Buddy conversation opening failed".into()));
        *state = if result.is_ok() {
            State::Prepared(records.clone())
        } else {
            State::Closed
        };
        result
    }

    pub fn start(
        &self,
        input: String,
        receive: impl Fn(crate::Frame) -> Result<(), String> + Send + Sync + 'static,
    ) -> Result<Run, String> {
        let control = Arc::<Control>::default();
        let turn = self.claim(&control)?;
        self.engine
            .spawn(control.clone(), Task::Turn(turn), input, Arc::new(receive));
        Ok(Run(control))
    }

    fn claim(&self, control: &Arc<Control>) -> Result<ActiveTurn, String> {
        let mut state = self.owner.lock().unwrap();
        let State::Prepared(records) = &*state else {
            return Err("Buddy conversation has no prepared turn".into());
        };
        let turn = ActiveTurn {
            owner: self.owner.clone(),
            records: records.clone(),
        };
        *state = State::Running(Run(control.clone()));
        Ok(turn)
    }

    pub fn close(&self) {
        let state = std::mem::replace(&mut *self.owner.lock().unwrap(), State::Closed);
        if let State::Running(run) = state {
            run.disconnect();
        }
    }
}

impl Drop for Conversation {
    fn drop(&mut self) {
        self.close();
    }
}

pub(super) struct ActiveTurn {
    owner: Owner,
    pub(super) records: Transcript,
}

impl ActiveTurn {
    pub(super) fn finish(&self, reply: Reply) -> Reply {
        let mut state = self.owner.lock().unwrap();
        let previous = std::mem::replace(&mut *state, State::Closed);
        let mut value = reply?;
        let result = value.as_object_mut().ok_or("Invalid Buddy turn result")?;
        let retained = matches!(previous, State::Running(run) if !run.0.signal.is_cancelled())
            && self.records.lock().is_ok_and(|records| records.reusable());
        if retained {
            *state = State::Idle(self.records.clone());
        }
        result.insert("retained".into(), Value::Bool(retained));
        Ok(value)
    }

    // A failed terminal callback cannot safely acknowledge the new dictionary.
    pub(super) fn undelivered(&self) {
        let mut state = self.owner.lock().unwrap();
        if matches!(&*state, State::Idle(records) if Arc::ptr_eq(records, &self.records)) {
            *state = State::Closed;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{Additions, MAX_BYTES};
    use serde_json::json;
    use std::{sync::mpsc, time::Duration};

    const OPEN: &str =
        r#"{"context":{"messages":[],"tools":[]},"prompts":[{"role":"user","content":"hi"}]}"#;
    const REQUEST: &str = r#"{"context":{"messages":[{"role":"user","content":"hi"}],"tools":[]},"model":{},"options":{},"sequential":false,"plan":{"message":{"role":"assistant","content":[],"stopReason":"stop"}}}"#;
    const TIMEOUT: Duration = Duration::from_secs(5);

    fn session() -> Conversation {
        Engine::new().unwrap().open_conversation(None).unwrap()
    }

    #[test]
    fn opening_consumes_one_restored_prefix_and_survives_cache_eviction() {
        let engine = Engine::new().unwrap();
        let message = json!({ "role": "user", "content": "长期会话" });
        engine
            .cache
            .lock()
            .unwrap()
            .insert("key".into(), Records::restored(vec![message.clone()], 50));
        assert!(engine.open_conversation(Some("missing")).is_none());
        let session = engine.open_conversation(Some("key")).unwrap();
        assert!(engine.open_conversation(Some("key")).is_none());
        for i in 0..16 {
            engine
                .cache
                .lock()
                .unwrap()
                .insert(i.to_string(), Records::default());
        }
        let state = session.owner.lock().unwrap();
        let State::Idle(records) = &*state else {
            panic!("expected a live conversation");
        };
        assert_eq!(
            records.lock().unwrap().history(vec![json!(0)]).unwrap()[0],
            message
        );
    }

    #[test]
    fn each_opening_and_completion_is_consumed_once() {
        let session = session();
        assert!(session.start(REQUEST.into(), |_| Ok(())).is_err());
        let opening = session.begin(OPEN).unwrap();
        assert!(opening["events"].as_array().is_some_and(|v| !v.is_empty()));
        assert!(session.begin(OPEN).is_err());
        let control = Arc::default();
        let turn = session.claim(&control).unwrap();
        assert!(session.begin(OPEN).is_err());
        assert!(session.claim(&Arc::default()).is_err());
        let result = turn.finish(Ok(json!({ "events": [] }))).unwrap();
        assert_eq!(result, json!({ "retained": true, "events": [] }));
        assert!(session.claim(&Arc::default()).is_err());
        session.begin(OPEN).unwrap();
        session.close();
        session.close();
        assert!(session.claim(&Arc::default()).is_err());
        assert!(session.begin(OPEN).is_err());
    }

    #[test]
    fn close_unblocks_callbacks_and_cannot_revive_a_running_session() {
        let session = session();
        session.begin(OPEN).unwrap();
        let control = Arc::<Control>::default();
        let turn = session.claim(&control).unwrap();
        let mut waiting = control.pending.lock().unwrap().register(1).unwrap();
        session.close();
        assert!(control.signal.is_cancelled());
        assert!(matches!(
            waiting.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Closed)
        ));
        assert_eq!(turn.finish(Ok(json!({}))).unwrap()["retained"], false);
        assert!(session.begin(OPEN).is_err());
    }

    #[test]
    fn cancelled_or_oversized_turns_cannot_reuse_partial_references() {
        for cancelled in [true, false] {
            let session = session();
            session.begin(OPEN).unwrap();
            let control = Arc::default();
            let turn = session.claim(&control).unwrap();
            if cancelled {
                Run(control).cancel();
            } else {
                turn.records.lock().unwrap().extend(Additions {
                    values: vec![],
                    bytes: MAX_BYTES + 1,
                });
            }
            assert_eq!(turn.finish(Ok(json!({}))).unwrap()["retained"], false);
            assert!(session.begin(OPEN).is_err());
        }
    }

    #[test]
    fn failed_or_undelivered_turns_invalidate_only_their_own_conversation() {
        let engine = Engine::new().unwrap();
        let malformed = engine.open_conversation(None).unwrap();
        assert!(malformed.begin("{").is_err());
        assert!(malformed.begin(OPEN).is_err());
        let invalid = engine.open_conversation(None).unwrap();
        invalid.begin(OPEN).unwrap();
        let (send, recv) = mpsc::channel();
        let _run = invalid
            .start("{".into(), move |response| {
                let crate::Frame::Control(response) = response else {
                    panic!("unexpected delta")
                };
                send.send(response).unwrap();
                Ok(())
            })
            .unwrap();
        let frame: Value = serde_json::from_str(&recv.recv_timeout(TIMEOUT).unwrap()).unwrap();
        assert!(frame["error"].is_string());
        assert!(invalid.begin(OPEN).is_err());
        let other = engine.open_conversation(None).unwrap();
        other.begin(OPEN).unwrap();
        let turn = other.claim(&Arc::default()).unwrap();
        assert_eq!(turn.finish(Ok(json!({}))).unwrap()["retained"], true);
        turn.undelivered();
        assert!(other.begin(OPEN).is_err());
    }

    #[test]
    fn consecutive_turns_share_an_engine_without_new_cache_leases() {
        let session = session();
        for _ in 0..2 {
            session.begin(OPEN).unwrap();
            let (send, recv) = mpsc::channel();
            let run = session
                .start(REQUEST.into(), move |response| {
                    let crate::Frame::Control(response) = response else {
                        panic!("unexpected delta")
                    };
                    send.send(response).unwrap();
                    Ok(())
                })
                .unwrap();
            let first: Value = serde_json::from_str(&recv.recv_timeout(TIMEOUT).unwrap()).unwrap();
            assert_eq!(first["method"], "finishTurn", "{first}");
            let id = first["call"].as_u64().unwrap() as u32;
            run.reply(id, Ok(json!({ "pending": [] })));
            let terminal: Value =
                serde_json::from_str(&recv.recv_timeout(TIMEOUT).unwrap()).unwrap();
            assert_eq!(terminal["value"]["retained"], true, "{terminal}");
            assert_eq!(terminal["value"]["events"][0]["type"], "agent_end");
        }
    }
}
