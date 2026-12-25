//! Split a live turn only at the two boundaries owned by the host:
//! publishing the opening messages, and settling the final response.
//! A plain response has no outstanding callbacks once returned. A tool
//! response still passes through reconciliation before any tool can run.
use super::{Peer, Reply, Snapshot};
use crate::session::{Additions, Records};
use lexora_agent_core::{
    Message, Messages, SharedContext, SharedUpdate, TurnOpening, check_continue, declare_tools,
    pi_attribution, run_opened_turn,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::mem;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Entry {
    #[default]
    Prompt,
    Next,
    Reconcile,
}

#[derive(Deserialize)]
struct Opening {
    #[serde(default)]
    entry: Entry,
    context: Snapshot,
    additions: Option<Additions>,
    prompts: Option<Messages>,
    identity: Option<Value>,
}

pub(crate) fn begin(records: &mut Records, input: &str) -> Reply {
    let input: Opening = serde_json::from_str(input).map_err(|e| e.to_string())?;
    if let Some(added) = input.additions {
        records.extend(added);
    }
    let messages = records.commit(input.context.messages)?;
    let mut events = Vec::with_capacity(3 + input.prompts.as_ref().map_or(0, Vec::len));
    if matches!(input.entry, Entry::Prompt) {
        events.push(json!({ "type": "agent_start" }));
    }
    if !matches!(input.entry, Entry::Reconcile) {
        events.push(json!({ "type": "turn_start" }));
        if let Some(prompts) = input.prompts {
            let prompts = records.opening_prompts(prompts)?;
            let tools = records.history(input.context.tools)?;
            for input in declare_tools(
                &messages,
                tools.typed().iter().map(Message::as_value),
                prompts,
            ) {
                let event = if let Some(index) = input.as_u64() {
                    json!({ "type": "message_end", "reference": index })
                } else if input["role"] == "system" {
                    records.system_event(&Message::from(input))
                } else {
                    let mut event = json!({ "type": "message_end" });
                    event["message"] = input;
                    event
                };
                events.push(event);
            }
        } else {
            check_continue(&SharedContext {
                messages,
                tools: Vec::new(),
            })?;
        }
    }
    let mut identity = input
        .identity
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if identity.get("attribution").is_none() {
        identity["attribution"] = pi_attribution();
    }
    Ok(Value::Object(
        [
            ("events".to_owned(), Value::Array(events)),
            ("identity".to_owned(), identity),
        ]
        .into_iter()
        .collect(),
    ))
}

#[derive(Deserialize)]
struct Submission {
    context: Snapshot,
    model: Value,
    options: Value,
    sequential: bool,
    additions: Option<Additions>,
    plan: Option<Value>,
    steering: Option<Messages>,
    #[serde(default)]
    cancelled: bool,
}

fn is_complete_text(message: &Value) -> bool {
    message["role"] == "assistant"
        && message["stopReason"] == "stop"
        && message["content"].as_array().is_some_and(|blocks| {
            blocks
                .iter()
                .all(|block| matches!(block["type"].as_str(), Some("text" | "thinking")))
        })
}

pub(crate) async fn resume(peer: Peer, encoded: String) -> Reply {
    let input: Submission = serde_json::from_str(&encoded).map_err(|e| e.to_string())?;
    drop(encoded);
    if input.cancelled {
        peer.signal.cancel();
    }
    let messages = {
        let mut records = peer.records.lock().unwrap();
        if let Some(added) = input.additions {
            records.extend(added);
        }
        records.commit(input.context.messages)?
    };
    // Construct tool closures only if a response needs the full agent loop.
    // The provider history (including its effective tool schemas) is already
    // projected from the committed system and user entries.
    let (opening, plan) = match (input.steering, input.plan) {
        (Some(pending), None) if !pending.is_empty() => (TurnOpening::Steering(pending), None),
        (None, Some(mut plan)) => {
            if plan.get("projection").is_some() && !peer.signal.is_cancelled() {
                // Preserve the core's cancellation contract even when a
                // host transport or subscriber has stopped responding.
                let request = async {
                    let (response, native) = peer.request(plan).await?;
                    match response {
                        Ok(message) if is_complete_text(&message) => Ok((true, message)),
                        other => peer
                            .accept_response(other, native)
                            .await
                            .map(|msg| (false, msg)),
                    }
                };
                let (terminal, message) = tokio::select! {
                    biased;
                    _ = peer.signal.cancelled() => (false, Value::Null),
                    result = request => result?,
                };
                if terminal {
                    return Ok(Value::Object(
                        [("terminal".to_owned(), message)].into_iter().collect(),
                    ));
                }
                plan = Value::Object([("message".to_owned(), message)].into_iter().collect());
            }
            (TurnOpening::Prepared(SharedUpdate::default()), Some(plan))
        }
        _ => return Err("Expected one prepared request or steering input".into()),
    };
    let tools = peer.executable_tools(input.context.tools)?;
    let context = SharedContext { messages, tools };
    let config = peer.config(input.model, input.options, input.sequential, plan);
    run_opened_turn(opening, context, config, peer.clone(), peer.signal.clone()).await?;
    let events = mem::take(&mut *peer.events.lock().unwrap());
    Ok(Value::Object(
        [("events".to_owned(), Value::Array(events))]
            .into_iter()
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tools_and_failed_responses_require_reconciliation() {
        let mut msg = json!({
            "role": "assistant",
            "stopReason": "stop",
            "content": [{ "type": "thinking" }, { "type": "text" }]
        });
        assert!(is_complete_text(&msg));
        msg["content"][1]["type"] = "toolCall".into();
        assert!(!is_complete_text(&msg));
        msg["content"] = json!([]);
        msg["stopReason"] = "error".into();
        assert!(!is_complete_text(&msg));
    }

    #[test]
    fn opening_keeps_non_system_references_and_checks_them_before_publication() {
        let mut records = Records::default();
        let input = json!({
            "context": { "messages": [], "tools": [{ "name": "tool", "parameters": {} }] },
            "additions": { "values": [
                { "role": "system", "content": "initial" },
                { "role": "user", "content": "large input" }
            ], "bytes": 100 },
            "prompts": [0, 1, 1]
        });
        let output = begin(&mut records, &input.to_string()).unwrap();
        let events = &output["events"];
        assert_eq!(events[2]["message"]["toolsAdded"][0]["name"], "tool");
        assert_eq!(events[3], json!({ "type": "message_end", "reference": 1 }));
        assert_eq!(events[4], events[3]);
        let invalid = json!({ "context": { "messages": [], "tools": [] }, "prompts": [999] });
        assert!(begin(&mut records, &invalid.to_string()).is_err());
    }

    #[test]
    fn opening_publishes_the_actual_loadout_and_single_user_once() {
        let mut records = Records::default();
        let input = json!({
            "context": {
                "messages": [],
                "tools": [{ "name": "test", "description": "tool", "parameters": {} }]
            },
            "prompts": [{ "role": "user", "content": "prompt" }]
        });
        let result = begin(&mut records, &input.to_string()).unwrap();
        let events = result["events"].as_array().unwrap();
        assert_eq!(events.len(), 4);
        assert_eq!(events[0]["type"], "agent_start");
        assert_eq!(events[1]["type"], "turn_start");
        assert_eq!(events[2]["message"]["toolsAdded"][0]["name"], "test");
        assert_eq!(events[3]["message"]["content"], "prompt");
        assert_eq!(result["identity"]["attribution"], pi_attribution());
    }
}
