//! One prompt owns its retries, queued input, and recovery until it settles.
use super::*;

impl AgentSession {
    pub async fn prompt(&self, text: &str) -> Result<History> {
        self.prompt_with_images(text, vec![]).await
    }

    pub async fn prompt_with_images(&self, text: &str, images: Messages) -> Result<History> {
        let mut blocks = vec![json!({"type": "text", "text": text})];
        blocks.extend(images);
        self.send(json!({"role": "user", "timestamp": now_ms(), "content": blocks}))
            .await
    }

    pub async fn send(&self, message: Value) -> Result<History> {
        if !matches!(message["role"].as_str(), Some("user" | "custom")) {
            return Err(SessionError::Runtime(
                "Expected user or custom input".into(),
            ));
        }
        let run = self.begin(Phase::Running)?;
        self.state.select(&self.agent)?;
        self.state
            .auto_compact(&self.agent, &run.1, Trigger::Threshold)
            .await?;
        let mut prompts = Vec::with_capacity(2);
        let desired = self
            .resources
            .render(&self.cwd, &self.model(), &self.active)
            .map_err(SessionError::Runtime)?;
        let systems = self
            .history()
            .iter()
            .filter(|m| m["role"] == "system")
            .cloned()
            .collect::<Vec<_>>();
        if let Some(patch) = section_patch(&systems, desired) {
            prompts.push(patch);
        }
        prompts.push(message);
        self.run_to_idle(Some(prompts), run).await
    }

    pub async fn continue_run(&self) -> Result<History> {
        let run = self.begin(Phase::Running)?;
        self.state.select(&self.agent)?;
        self.state
            .auto_compact(&self.agent, &run.1, Trigger::Threshold)
            .await?;
        self.run_to_idle(None, run).await
    }

    async fn run_to_idle(&self, input: Option<Messages>, guard: Guard<'_>) -> Result<History> {
        let result = self.drive(input, &guard.1).await;
        drop(guard);
        self.emit(SessionEvent::Settled);
        result
    }

    fn omit_attempt(&self) -> Result<()> {
        let entry = {
            let mut state = lock(&self.state.journal);
            let id = state
                .last_reply
                .take()
                .ok_or_else(|| SessionError::Runtime("No journal entry for recovery".into()))?;
            // agent-core never dispatches tools from aborted or failed replies.
            state.tree.append_context_edit(&id, None)?;
            state.tree.leaf_entry().cloned()
        };
        self.reload()?;
        if let Some(e) = entry {
            self.emit(SessionEvent::EntryAppended(&e));
        }
        Ok(())
    }

    async fn drive(
        &self,
        mut input: Option<Messages>,
        cancel: &CancellationToken,
    ) -> Result<History> {
        let mut attempts = 0;
        let mut overflow_retried = false;
        loop {
            if cancel.is_cancelled() {
                return Err(SessionError::Aborted);
            }
            {
                let mut log = lock(&self.state.journal);
                log.last_reply = None;
                log.completed_step = false;
            }
            let result = self
                .warmer
                .run(async {
                    if let Some(batch) = input.take() {
                        self.agent.prompt(Value::Array(batch)).await
                    } else {
                        self.agent.continue_run().await
                    }
                })
                .await;
            let (failure, completed_step) = {
                let mut log = lock(&self.state.journal);
                (log.failure.take(), log.completed_step)
            };
            if let Some(error) = failure {
                self.agent.clear_all_queues();
                self.reload()?;
                return Err(error.into());
            }
            result.map_err(SessionError::Runtime)?;
            let history = self.history();
            let last = history
                .last()
                .ok_or_else(|| SessionError::Runtime("Missing assistant reply".into()))?;
            let failed = last["stopReason"] == "error";
            let err = last["errorMessage"].as_str().unwrap_or_default();
            // A completed model step resets the budget even when a later step fails.
            if completed_step {
                if attempts > 0 {
                    self.emit(SessionEvent::RetryEnd {
                        attempts,
                        success: true,
                    });
                }
                attempts = 0;
                overflow_retried = false;
            }
            if self.state.compaction.enabled
                && !cancel.is_cancelled()
                && self.state.needs_recovery(last)
            {
                if overflow_retried {
                    self.emit(SessionEvent::CompactionEnd {
                        reason: CompactionReason::Overflow,
                        will_retry: false,
                        result: None,
                        error: Some(
                            "Context recovery exhausted after one compact-and-retry attempt",
                        ),
                        success: false,
                        aborted: false,
                    });
                } else {
                    // Omit first: the edit marks an oversized pending input as safe to summarize.
                    self.omit_attempt()?;
                    if self
                        .state
                        .auto_compact(&self.agent, cancel, Trigger::RetryOverflow)
                        .await?
                    {
                        overflow_retried = true;
                        continue;
                    }
                }
                return Ok(history);
            }
            let retry = *lock(&self.state.retry);
            if failed
                && !cancel.is_cancelled()
                && retryable_error(err)
                && let Some(delay) = retry.delay(attempts.saturating_add(1))
            {
                attempts = attempts.saturating_add(1);
                let wake = CancellationToken::new();
                {
                    let mut op = lock(&self.state.operation);
                    op.phase = Phase::Retrying;
                    op.wake_retry = Some(wake.clone());
                }
                self.emit(SessionEvent::RetryStart {
                    attempt: attempts,
                    limit: retry.max_retries,
                    delay_ms: delay.as_millis() as u64,
                    error: err,
                });
                self.omit_attempt()?;
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => {
                        self.emit(SessionEvent::RetryEnd { attempts, success: false });
                        return Err(SessionError::Aborted)
                    },
                    _ = wake.cancelled() => {},
                    _ = std::future::ready(()), if lock(&self.state.pending).is_some() => {},
                    _ = async {
                        if delay.is_zero() {
                            tokio::task::yield_now().await
                        } else {
                            tokio::time::sleep(delay).await
                        }
                    } => {},
                }
                {
                    let mut op = lock(&self.state.operation);
                    op.phase = Phase::Running;
                    op.wake_retry = None;
                }
                if self.state.select(&self.agent)? {
                    self.state
                        .auto_compact(&self.agent, cancel, Trigger::Threshold)
                        .await?;
                    input = Some(vec![
                        self.state.model_patch().map_err(SessionError::Runtime)?,
                    ]);
                }
                continue;
            }
            if attempts > 0 {
                self.emit(SessionEvent::RetryEnd {
                    attempts,
                    success: !failed && last["stopReason"] != "aborted",
                });
            }
            if self.state.compaction.enabled
                && !cancel.is_cancelled()
                && last["stopReason"] != "aborted"
            {
                let silent_overflow = {
                    let selected = lock(&self.state.selected);
                    let model = &selected.model;
                    last["stopReason"] == "stop"
                        && last["model"] == model["id"]
                        && last["provider"] == model["provider"]
                        && message_overflow(
                            last,
                            model["contextWindow"].as_u64().unwrap_or_default(),
                        )
                };
                if self
                    .state
                    .auto_compact(
                        &self.agent,
                        cancel,
                        if silent_overflow {
                            Trigger::CompletedOverflow
                        } else {
                            Trigger::Threshold
                        },
                    )
                    .await?
                {
                    if self.has_pending_input() {
                        continue;
                    }
                    return Ok(self.history());
                }
            }
            return Ok(history);
        }
    }

    pub fn can_compact(&self) -> bool {
        self.inspect(|tree| {
            compaction::prepare_compaction(&tree.branch_entries(), self.state.compaction).is_some()
        })
    }

    pub async fn compact(&self, instructions: Option<&str>) -> Result<CompactionResult> {
        let guard = self.begin(Phase::Compacting)?;
        self.state.select(&self.agent)?;
        self.state
            .compact_inner(&self.agent, &guard.1, instructions, Trigger::Manual)
            .await
    }
}
