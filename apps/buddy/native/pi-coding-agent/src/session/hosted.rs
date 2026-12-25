//! Desktop session driver. The extension host awaits JS callbacks and returns
//! observations to this state machine. One owner controls both run and cursor.
use crate::journal::SessionManager;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Idle,
    Preparing,
    Streaming,
    Retrying,
    Checking,
    Boundary,
    Settling,
    Closed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Prepare,
    Prompt,
    Retry,
    Check,
    Continue,
    Boundary,
    Finish,
    Notify,
    Idle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input {
    Begin,
    Prepared,
    PreparationFailed,
    Response { retry_limit: u32 },
    RetryElapsed(bool),
    Checked { pending: bool },
    Boundary { resume: bool },
    Finish,
    Settled,
}

pub struct HostedAgentSession {
    journal: SessionManager,
    stage: Stage,
    aborted: bool,
    retries: u32,
    overflow_recovery: bool,
}

impl HostedAgentSession {
    pub fn new(journal: SessionManager) -> Self {
        Self {
            journal,
            stage: Stage::Idle,
            aborted: false,
            retries: 0,
            overflow_recovery: false,
        }
    }

    pub fn journal(&self) -> &SessionManager {
        &self.journal
    }

    pub fn journal_mut(&mut self) -> &mut SessionManager {
        &mut self.journal
    }

    pub fn attempt(&self) -> u32 {
        self.retries
    }

    pub fn reset_retries(&mut self) {
        self.retries = 0;
    }

    pub fn overflow_recovery(&self) -> bool {
        self.overflow_recovery
    }

    pub fn set_overflow_recovery(&mut self, value: bool) {
        self.overflow_recovery = value;
    }

    pub fn active(&self) -> bool {
        !matches!(self.stage, Stage::Idle | Stage::Settling | Stage::Closed)
    }

    pub fn settling(&self) -> bool {
        self.stage == Stage::Settling
    }

    pub fn aborted(&self) -> bool {
        self.aborted
    }

    pub fn abort(&mut self) {
        if self.active() {
            self.aborted = true;
        }
    }

    pub fn close(&mut self) {
        self.abort();
        self.stage = Stage::Closed;
    }

    pub fn advance(&mut self, input: Input) -> Result<Action, &'static str> {
        use Input as I;
        use Stage as S;
        let (next, action) = match (self.stage, input) {
            (S::Idle, I::Begin) => {
                self.aborted = false;
                self.retries = 0;
                (S::Preparing, Action::Prepare)
            }
            (S::Closed, _) => return Err("Session closed"),
            (_, I::Begin) => return Err("Session already active"),
            (S::Preparing, I::PreparationFailed) => (S::Idle, Action::Idle),
            // Even if aborted during setup, deliver agent_start. The host's
            // cancelled signal prevents the first model request.
            (S::Preparing, I::Prepared) => (S::Streaming, Action::Prompt),
            (_, I::Finish) if self.active() => (S::Settling, Action::Notify),
            (S::Settling, I::Settled) => (S::Idle, Action::Idle),
            (S::Streaming, I::Response { .. })
            | (S::Retrying, I::RetryElapsed(_))
            | (S::Checking, I::Checked { .. })
            | (S::Boundary, I::Boundary { .. })
                if self.aborted =>
            {
                (self.stage, Action::Finish)
            }
            (S::Streaming, I::Response { retry_limit }) if self.retries < retry_limit => {
                self.retries += 1;
                (S::Retrying, Action::Retry)
            }
            (S::Streaming, I::Response { .. }) | (S::Retrying, I::RetryElapsed(false)) => {
                (S::Checking, Action::Check)
            }
            (S::Retrying, I::RetryElapsed(true))
            | (S::Checking, I::Checked { pending: true })
            | (S::Boundary, I::Boundary { resume: true }) => (S::Streaming, Action::Continue),
            (S::Checking, I::Checked { pending: false }) => (S::Boundary, Action::Boundary),
            (S::Boundary, I::Boundary { resume: false }) => (S::Boundary, Action::Finish),
            _ => return Err("Out-of-order session callback"),
        };
        self.stage = next;
        Ok(action)
    }
}

#[cfg(test)]
mod tests {
    use super::{Action as A, HostedAgentSession, Input as I, SessionManager};
    fn session() -> HostedAgentSession {
        HostedAgentSession::new(SessionManager::in_memory("/"))
    }

    #[test]
    fn single_owner_and_deferred_settlement() {
        let mut session = session();
        assert_eq!(session.advance(I::Begin), Ok(A::Prepare));
        assert!(session.advance(I::Begin).is_err());
        assert_eq!(session.advance(I::Prepared), Ok(A::Prompt));
        assert!(session.advance(I::Prepared).is_err());
        assert_eq!(
            session.advance(I::Response { retry_limit: 0 }),
            Ok(A::Check)
        );
        assert_eq!(
            session.advance(I::Checked { pending: false }),
            Ok(A::Boundary)
        );
        assert_eq!(
            session.advance(I::Boundary { resume: true }),
            Ok(A::Continue)
        );
        assert_eq!(session.advance(I::Finish), Ok(A::Notify));
        assert!(!session.active());
        assert!(session.settling());
        assert!(session.advance(I::Begin).is_err());
        assert_eq!(session.advance(I::Settled), Ok(A::Idle));
        session.close();
        assert!(session.advance(I::Begin).is_err());
    }

    #[test]
    fn retry_budget_is_reserved_once_and_reset_by_success() {
        let mut s = session();
        s.advance(I::Begin).unwrap();
        s.advance(I::Prepared).unwrap();
        let response = I::Response { retry_limit: 1 };
        assert_eq!(s.advance(response), Ok(A::Retry));
        assert!(s.advance(response).is_err());
        assert_eq!(s.attempt(), 1);
        assert_eq!(s.advance(I::RetryElapsed(true)), Ok(A::Continue));
        assert_eq!(s.advance(response), Ok(A::Check));
        s.reset_retries();
        assert_eq!(s.advance(I::Checked { pending: true }), Ok(A::Continue));
        assert_eq!(s.advance(response), Ok(A::Retry));
        s.abort();
        assert_eq!(s.advance(I::RetryElapsed(true)), Ok(A::Finish));
    }

    #[test]
    fn failed_preparation_and_listener_cancellation_do_not_leak_to_next_run() {
        let mut s = session();
        s.advance(I::Begin).unwrap();
        s.abort();
        s.advance(I::PreparationFailed).unwrap();
        s.advance(I::Begin).unwrap();
        assert!(!s.aborted());
        s.advance(I::Prepared).unwrap();
        s.advance(I::Response { retry_limit: 0 }).unwrap();
        s.advance(I::Checked { pending: false }).unwrap();
        s.abort();
        assert_eq!(s.advance(I::Boundary { resume: true }), Ok(A::Finish));
        s.advance(I::Finish).unwrap();
        assert!(s.aborted());
        s.advance(I::Settled).unwrap();
        s.advance(I::Begin).unwrap();
        assert!(!s.aborted());
    }
}
