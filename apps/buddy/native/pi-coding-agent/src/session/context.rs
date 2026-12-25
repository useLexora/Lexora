//! Request boundaries and durable compaction of the current branch.
use super::*;

impl RunContext {
    pub(super) fn emit(&self, event: SessionEvent<'_>) {
        if let Some(listener) = &self.observer {
            listener(event)
        }
    }

    pub(super) fn inspect<R>(&self, read: impl FnOnce(&SessionManager) -> R) -> R {
        read(&lock(&self.journal).tree)
    }

    pub(super) fn model(&self) -> Value {
        lock(&self.selected).model.clone()
    }

    pub(super) fn needs_recovery(&self, last: &Value) -> bool {
        if !matches!(last["stopReason"].as_str(), Some("error" | "length")) {
            return false;
        }
        let selected = lock(&self.selected);
        let model = &selected.model;
        if last["model"] != model["id"] || last["provider"] != model["provider"] {
            return false;
        }
        let window = model["contextWindow"].as_u64().unwrap_or_default();
        let max_output = model["maxTokens"].as_u64().unwrap_or_default();
        message_overflow(last, window)
            || (last["stopReason"] == "length"
                && last["usage"]["output"]
                    .as_u64()
                    .is_some_and(|output| output < max_output))
    }

    pub(super) fn model_patch(&self) -> std::result::Result<Value, String> {
        let sections = Resources::default().render("", &self.model(), &[])?;
        Ok(json!({
            "role": "system",
            "content": "",
            "timestamp": now_ms(),
            "sections": sections
        }))
    }

    pub(super) fn select(&self, agent: &Agent) -> Result<bool> {
        let Some(selection) = lock(&self.pending).take() else {
            return Ok(false);
        };
        let model = &selection.model;
        let level = &selection.thinking;
        {
            let mut selected = lock(&self.selected);
            let mut log = lock(&self.journal);
            if *model != selected.model {
                log.tree.append_model_change(
                    model["provider"].as_str().unwrap_or_default(),
                    model["id"].as_str().unwrap_or_default(),
                )?;
            }
            if *level != selected.thinking {
                log.tree.append_thinking_level_change(level)?;
            }
            agent.set_model(model.clone());
            agent.set_thinking_level(level);
            *selected = Selection {
                model: model.clone(),
                thinking: level.clone(),
            };
        }
        self.emit(SessionEvent::ModelSelected {
            model,
            thinking_level: level,
        });
        Ok(true)
    }

    pub(super) async fn next_turn(
        &self,
        agent: &Agent,
        mut turn: Turn,
        prepare: Option<lexora_agent_core::Callback<Turn, TurnUpdate>>,
    ) -> std::result::Result<TurnUpdate, String> {
        let changed = self.select(agent).map_err(|e| e.to_string())?;
        let compacted = self
            .auto_compact(agent, &turn.signal, Trigger::Threshold)
            .await
            .map_err(|e| e.to_string())?;
        if compacted {
            turn.context.messages = agent.history().to_vec();
        }
        let mut update = if let Some(callback) = prepare {
            callback(turn).await?
        } else {
            TurnUpdate::default()
        };
        if compacted && update.context.is_none() {
            update.context = Some(lexora_agent_core::Context {
                messages: agent.history().to_vec(),
                tools: agent.state().tools,
            });
        }
        if changed {
            update.messages.insert(0, self.model_patch()?);
            let selected = lock(&self.selected);
            update.model.get_or_insert_with(|| selected.model.clone());
            update
                .thinking_level
                .get_or_insert_with(|| selected.thinking.clone());
        }
        Ok(update)
    }

    pub(super) fn context_usage(&self) -> Option<ContextUsageEstimate> {
        self.inspect(|tree| {
            let branch = tree.branch_entries();
            (!compaction::has_unknown_post_compaction_usage(&branch))
                .then(|| compaction::estimate_projected_context_tokens(&branch))
        })
    }

    fn over_threshold(&self, window: u64) -> bool {
        // On an ordinary turn the newest assistant already reports the full
        // context. Avoid projecting and copying every historical message twice.
        let direct = self.inspect(|tree| {
            let leaf = tree.leaf_entry()?;
            let msg = &leaf["message"];
            if leaf["type"] == "message"
                && msg["role"] == "assistant"
                && !matches!(msg["stopReason"].as_str(), Some("error" | "aborted"))
            {
                let tokens = compaction::calculate_context_tokens(&msg["usage"]);
                (tokens > 0).then_some(tokens)
            } else {
                None
            }
        });
        direct
            .or_else(|| self.context_usage().map(|u| u.tokens))
            .is_some_and(|tokens| compaction::should_compact(tokens, window, self.compaction))
    }

    pub(super) async fn auto_compact(
        &self,
        agent: &Agent,
        cancel: &CancellationToken,
        trigger: Trigger,
    ) -> Result<bool> {
        let settings = self.compaction;
        if !settings.enabled {
            return Ok(false);
        }
        if matches!(trigger, Trigger::Threshold) {
            let Some(window) = lock(&self.selected).model["contextWindow"]
                .as_u64()
                .filter(|n| *n > 0)
            else {
                return Ok(false);
            };
            if agent.history().is_empty() || !self.over_threshold(window) {
                return Ok(false);
            }
        }
        lock(&self.operation).phase = Phase::Compacting;
        let result = self.compact_inner(agent, cancel, None, trigger).await;
        lock(&self.operation).phase = Phase::Running;
        match result {
            // Automatic summarization is best-effort. Persistence and explicit
            // cancellation still propagate to the owner of the active operation.
            Err(SessionError::Empty | SessionError::Runtime(_)) => Ok(false),
            other => other.map(|_| true),
        }
    }

    pub(super) async fn compact_inner(
        &self,
        agent: &Agent,
        cancel: &CancellationToken,
        instructions: Option<&str>,
        trigger: Trigger,
    ) -> Result<CompactionResult> {
        let prepared = self
            .inspect(|tree| compaction::prepare_compaction(&tree.branch_entries(), self.compaction))
            .ok_or(SessionError::Empty)?;
        let config = &self.config;
        let stream = config
            .delta_stream
            .as_ref()
            .ok_or_else(|| SessionError::Runtime("Compaction requires a native provider".into()))?;
        let mut request = Request {
            model: self.model(),
            options: config.options.clone(),
            messages: History::default(),
            signal: cancel.child_token(),
            on_payload: config.on_payload.clone(),
            on_response: config.on_response.clone(),
            on_provider_stream_event: config.on_provider_stream_event.clone(),
        };
        request.options["reasoning"] = lock(&self.selected).thinking.clone().into();
        let reason = trigger.reason();
        self.emit(SessionEvent::CompactionStart {
            automatic: reason != CompactionReason::Manual,
            reason,
        });
        let policy = *lock(&self.retry);
        let generate = async {
            if let Some(key) = &config.get_api_key
                && let Some(token) = key(self.model()["provider"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned())
                .await
                .map_err(SessionError::Runtime)?
            {
                request.options["apiKey"] = token.into();
            }
            compaction::compact(&prepared, request, stream, instructions, &policy)
                .await
                .map_err(SessionError::Runtime)
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(SessionError::Aborted),
            r = generate => r,
        }
        .and_then(|mut result| {
            if cancel.is_cancelled() {
                return Err(SessionError::Aborted);
            }
            lock(&self.journal).tree.append_compaction(
                &result.summary,
                Some(&result.first_kept_entry_id),
                result.tokens_before,
                Some(result.details.clone()),
                Some(result.usage.clone()),
            )?;
            let messages = self.inspect(|tree| tree.build_context())?.messages;
            result.estimated_tokens_after =
                Some(messages.iter().map(compaction::estimate_tokens).sum());
            agent.set_messages(messages);
            Ok(result)
        });
        let error = result.as_ref().err().map(ToString::to_string);
        self.emit(SessionEvent::CompactionEnd {
            reason,
            will_retry: result.is_ok() && matches!(trigger, Trigger::RetryOverflow),
            result: result.as_ref().ok(),
            error: error.as_deref(),
            success: result.is_ok(),
            aborted: cancel.is_cancelled(),
        });
        result
    }
}
