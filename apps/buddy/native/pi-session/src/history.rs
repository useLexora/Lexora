use lexora_pi_coding_agent::{compaction, journal};
use napi::{Error, Result};
use napi_derive::napi;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn decode<T: DeserializeOwned>(data: &str) -> Result<T> {
    serde_json::from_str(data).map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn convert_history(messages: String) -> Result<String> {
    let history: Vec<Value> = decode(&messages)?;
    Ok(Value::Array(journal::convert_to_llm(&history)).to_string())
}

#[napi]
pub fn estimate_tokens(message: String) -> Result<f64> {
    Ok(compaction::estimate_tokens(&decode(&message)?) as f64)
}

#[napi]
pub fn prepare_summary(entries: String, settings: String) -> Result<Option<String>> {
    let entries: Vec<Value> = decode(&entries)?;
    let branch = entries.iter().collect::<Vec<_>>();
    prepare(&branch, decode(&settings)?)
}

pub(super) fn prepare(
    branch: &[&Value],
    settings: compaction::CompactionSettings,
) -> Result<Option<String>> {
    let Some(input) = compaction::prepare_compaction(branch, settings) else {
        return Ok(None);
    };
    let mut result = serde_json::to_value(&input).map_err(|e| Error::from_reason(e.to_string()))?;
    result["isSplitTurn"] = Value::Bool(input.is_split_turn());
    Ok(Some(result.to_string()))
}

#[napi]
pub fn retryable_error(message: String) -> bool {
    lexora_pi_coding_agent::retry::retryable_error(&message)
}

#[napi(object)]
pub struct Trigger {
    pub reason: String,
    pub omit: Option<String>,
}

// The normal append path reads only the leaf. Edits invalidate prior usage and a
// checkpoint invalidates the counts of any assistant retained in its tail.
pub(super) fn check_trigger(
    tree: &journal::SessionManager,
    model: &str,
    provider: &str,
    window: u64,
    max_output: u64,
    reserve_tokens: u64,
    recovery: bool,
) -> Option<Trigger> {
    let settings = compaction::CompactionSettings {
        reserve_tokens,
        ..Default::default()
    };
    let mut cursor = tree.leaf_entry();
    let mut edited = false;
    while let Some(entry) = cursor {
        let message = &entry["message"];
        match entry["type"].as_str() {
            Some("compaction") => break,
            Some("context_edit" | "custom_message") => edited = true,
            Some("message") if message["role"] == "assistant" => {
                let same = message["model"] == model && message["provider"] == provider;
                if recovery
                    && same
                    && !edited
                    && (lexora_pi_coding_agent::retry::message_overflow(message, window)
                        || message["stopReason"] == "length"
                            && message["usage"]["output"]
                                .as_u64()
                                .is_some_and(|output| output < max_output))
                {
                    let omit = (message["stopReason"] != "stop")
                        .then(|| entry["id"].as_str().map(str::to_owned))
                        .flatten();
                    return Some(Trigger {
                        reason: "overflow".to_owned(),
                        omit,
                    });
                }
                let direct = compaction::calculate_context_tokens(&message["usage"]);
                let tokens = if edited || message["stopReason"] == "error" || direct == 0 {
                    let branch = tree.branch_entries();
                    if compaction::has_unknown_post_compaction_usage(&branch) {
                        break;
                    }
                    compaction::estimate_projected_context_tokens(&branch).tokens
                } else {
                    direct
                };
                if window > 0 && compaction::should_compact(tokens, window, settings) {
                    return Some(Trigger {
                        reason: "threshold".to_owned(),
                        omit: None,
                    });
                }
                break;
            }
            Some("message") if message["role"] == "user" => break,
            Some("message") => edited = true,
            _ => {}
        }
        cursor = entry["parentId"].as_str().and_then(|id| tree.entry(id));
    }
    None
}

pub(super) fn branch_prompt(tree: &journal::SessionManager, data: &str) -> super::Result<String> {
    #[derive(Deserialize)]
    struct Target {
        target: String,
        window: u64,
        reserve: u64,
    }
    let Target {
        target,
        window,
        reserve,
    } = serde_json::from_str(data)?;
    let branch = tree.branch_entries();
    let next = tree.branch_from(&target)?;
    let common = branch
        .iter()
        .zip(next)
        .take_while(|(old, new)| std::ptr::eq(**old, *new))
        .count();
    let mut messages = Vec::new();
    let mut remaining = window.saturating_sub(reserve);
    for message in journal::project(&branch[common..])
        .into_iter()
        .rev()
        .flat_map(|entry| entry.messages.into_iter().rev())
    {
        // Include the assistant tool call and its arguments, never raw tool output.
        if message["role"] == "toolResult" {
            continue;
        }
        let tokens = compaction::estimate_tokens(&message);
        if tokens > remaining && !messages.is_empty() {
            break;
        }
        remaining = remaining.saturating_sub(tokens);
        messages.push(message);
    }
    if messages.is_empty() {
        return super::encode(None::<()>);
    }
    messages.reverse();
    let body = format!(
        "Summarize the user's goals, progress, decisions, and next steps from this abandoned branch. Preserve exact file paths.\n\n<conversation>\n{}\n</conversation>",
        compaction::serialize_conversation(&journal::convert_to_llm(&messages))
    );
    super::encode(json!({ "messages": compaction::summary_messages(body) }))
}

#[napi]
pub struct NativeSummary(compaction::Preparation);

#[napi]
impl NativeSummary {
    #[napi(constructor)]
    pub fn new(preparation: String) -> Result<Self> {
        decode(&preparation).map(Self)
    }

    #[napi]
    pub fn requests(&self, instructions: Option<String>) -> String {
        let plan = &self.0;
        let mut contexts = Vec::with_capacity(2);
        for (messages, prefix) in [
            (&plan.messages_to_summarize, false),
            (&plan.turn_prefix_messages, true),
        ] {
            if !messages.is_empty() {
                let body = compaction::summary_prompt(
                    messages,
                    prefix,
                    plan.previous_summary.as_deref(),
                    instructions.as_deref(),
                );
                contexts.push(json!({ "messages": compaction::summary_messages(body) }));
            }
        }
        Value::Array(contexts).to_string()
    }

    #[napi]
    pub fn finish(&self, responses: String) -> Result<String> {
        let mut responses = decode::<Vec<Value>>(&responses)?.into_iter();
        let mut reply = |label: &str| {
            let message = responses
                .next()
                .ok_or_else(|| Error::from_reason("Missing summary response"))?;
            compaction::summary_reply(message, label).map_err(Error::from_reason)
        };
        let history = (!self.0.messages_to_summarize.is_empty())
            .then(|| reply("Summarization"))
            .transpose()?;
        let prefix = self
            .0
            .is_split_turn()
            .then(|| reply("Turn prefix summarization"))
            .transpose()?;
        if responses.next().is_some() {
            return Err(Error::from_reason("Unexpected summary response"));
        }
        let result =
            compaction::finish_summary(&self.0, history, prefix).map_err(Error::from_reason)?;
        serde_json::to_string(&result).map_err(|e| Error::from_reason(e.to_string()))
    }
}

#[napi]
pub fn branch_text(reply: String) -> Result<String> {
    let (summary, _) = compaction::summary_reply(decode(&reply)?, "Branch summarization")
        .map_err(Error::from_reason)?;
    Ok(format!(
        "The user explored a different conversation branch before returning here.\nSummary of that exploration:\n\n{summary}"
    ))
}
