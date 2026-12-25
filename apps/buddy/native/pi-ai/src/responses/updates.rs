//! Inline system changes are anchored to retained user/assistant turns.
//! This leaves original or synthetic results next to their tool calls.
use super::{Api, history::short_id, input::tool_definition};
use crate::Context;
use lexora_agent_core::{Request, current_tools};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};

fn added(msg: &Value) -> &[Value] {
    msg["toolsAdded"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn removed(msg: &Value) -> impl Iterator<Item = &str> {
    msg["toolsRemoved"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v["name"].as_str())
}

fn system_text(msg: &Value, initial: bool) -> Vec<String> {
    let mut parts = Vec::new();
    let content = &msg["content"];
    let text = match content.as_str() {
        Some(s) => s.to_owned(),
        None => content
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["type"] == "text")
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
    };
    if !text.is_empty() {
        parts.push(text);
    }
    for (name, section) in msg["sections"].as_object().into_iter().flatten() {
        match (initial, section.as_str()) {
            (true, Some(s)) if !s.is_empty() => parts.push(s.to_owned()),
            (true, _) => {}
            (false, Some(s)) => {
                parts.push(format!("Updated system prompt section \"{name}\":\n\n{s}"))
            }
            (false, None) => parts.push(format!("Removed system prompt section \"{name}\".")),
        }
    }
    parts
}

struct Anchor<'a> {
    before_turn: usize,
    source: usize,
    msg: &'a Value,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Fold,
    Changes,
    Search,
}

pub(super) struct Updates<'a> {
    queue: VecDeque<Anchor<'a>>,
    role: &'static str,
    api: Api,
    compat: &'a Value,
    mode: Mode,
    folded: usize,
    unavailable: Vec<&'a str>,
    declared: bool,
    turn: usize,
    pub(super) offset: usize,
}

impl<'a> Updates<'a> {
    pub(super) fn new(
        req: &'a Request,
        ctx: &Context,
        body: &mut Value,
        input: &mut Vec<Value>,
    ) -> Result<Self, String> {
        let api = Api::of(req);
        let compat = &req.model["compat"];
        let role = if req.model["reasoning"] == true && compat["supportsDeveloperRole"] != false {
            "developer"
        } else {
            "system"
        };
        let mut queue = VecDeque::new();
        let mut mode = Mode::Fold;
        if compat["supportsMidConvoSystemMessages"] == true {
            mode = if compat["supportsAdditionalTools"] == true {
                Mode::Changes
            } else if compat["supportsToolSearch"] == true {
                Mode::Search
            } else {
                Mode::Fold
            };
            let mut before_turn = 0;
            for (source, msg) in req.messages.iter().enumerate() {
                match msg["role"].as_str() {
                    Some("system") => queue.push_back(Anchor {
                        before_turn,
                        source,
                        msg,
                    }),
                    Some("user") => before_turn += 1,
                    Some("assistant")
                        if !matches!(msg["stopReason"].as_str(), Some("error" | "aborted")) =>
                    {
                        before_turn += 1
                    }
                    _ => {}
                }
            }
        } else if !ctx.system.is_empty() {
            input.push(json!({ "role": role, "content": ctx.system }));
        }
        let mut folded = 0;
        let prefix;
        let tools: &[Value] = match mode {
            Mode::Fold => &ctx.tools,
            Mode::Changes => &[],
            Mode::Search => {
                // Search can only add declarations. Fold the prefix through
                // the last removal or redeclaration into request-level tools.
                let mut seen = HashSet::new();
                for a in &queue {
                    let mut fold = a.source == 0 || removed(a.msg).next().is_some();
                    for tool in added(a.msg) {
                        fold |= !seen.insert(tool["name"].as_str().unwrap_or_default());
                    }
                    if fold {
                        folded = a.source + 1;
                    }
                }
                let systems: Vec<_> = queue
                    .iter()
                    .take_while(|a| a.source < folded)
                    .map(|a| a.msg.clone())
                    .collect();
                prefix = current_tools(&systems);
                &prefix
            }
        };
        if !tools.is_empty() {
            body["tools"] = Value::Array(
                tools
                    .iter()
                    .map(|t| tool_definition(t, compat, api))
                    .collect::<Result<_, _>>()?,
            );
        }
        Ok(Self {
            queue,
            role,
            api,
            compat,
            mode,
            folded,
            unavailable: vec![],
            declared: false,
            turn: 0,
            offset: 0,
        })
    }

    pub(super) fn next_turn(&mut self, input: &mut Vec<Value>, idx: usize) -> Result<(), String> {
        while self
            .queue
            .front()
            .is_some_and(|a| a.before_turn == self.turn)
        {
            let anchor = self.queue.pop_front().expect("matching system turn");
            let initial = anchor.source == 0;
            let mut parts = system_text(anchor.msg, initial);
            if self.mode != Mode::Fold && anchor.source >= self.folded {
                self.declare(input, anchor.msg, idx + self.offset, &mut parts)?;
            }
            if !parts.is_empty() {
                input.push(json!({ "role": self.role, "content": parts.join("\n\n") }));
            }
            self.offset += usize::from(!initial);
        }
        self.turn += 1;
        Ok(())
    }

    fn declare(
        &mut self,
        input: &mut Vec<Value>,
        msg: &'a Value,
        idx: usize,
        parts: &mut Vec<String>,
    ) -> Result<(), String> {
        let names: Vec<_> = added(msg)
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        self.unavailable.retain(|name| !names.contains(name));
        if !names.is_empty() {
            let mut tools = added(msg)
                .iter()
                .map(|t| tool_definition(t, self.compat, self.api))
                .collect::<Result<Vec<_>, _>>()?;
            let mut item = if self.mode == Mode::Changes {
                if self.declared {
                    let mut notice = String::from(
                        "This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.",
                    );
                    if !self.unavailable.is_empty() {
                        notice.push_str(&format!(
                            "\nStill unavailable: {}.",
                            self.unavailable.join(", ")
                        ));
                    }
                    input.push(json!({ "role": self.role, "content": notice }));
                }
                self.declared = true;
                json!({ "type": "additional_tools", "role": "developer" })
            } else {
                let id = format!(
                    "pi_tool_load_{}",
                    short_id(&format!("system:{idx}:{}", names.join(",")))
                );
                input.push(json!({
                    "type": "tool_search_call",
                    "call_id": id,
                    "execution": "client",
                    "status": "completed",
                    "arguments": { "query": names.join(" "), "limit": names.len() }
                }));
                for t in &mut tools {
                    t["defer_loading"] = true.into();
                }
                json!({
                    "type": "tool_search_output",
                    "call_id": id,
                    "execution": "client",
                    "status": "completed"
                })
            };
            item["tools"] = Value::Array(tools);
            input.push(item);
        }
        let removals: Vec<_> = removed(msg).filter(|n| !names.contains(n)).collect();
        if !removals.is_empty() {
            parts.push(format!(
                "The following tools are no longer available. Do not call them:\n- {}",
                removals.join("\n- ")
            ));
            for name in removals {
                if !self.unavailable.contains(&name) {
                    self.unavailable.push(name);
                }
            }
        }
        Ok(())
    }
}
