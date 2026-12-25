use crate::{History, Messages, SharedContext, Tool, now_ms};
use serde_json::{Map, Value, json};

fn declaration(input: &Value) -> Value {
    let mut v = json!({
        "name": input["name"],
        "description": input["description"],
        "parameters": input["parameters"]
    });
    if let Some(sampling) = input.get("constrainedSampling") {
        v["constrainedSampling"] = sampling.clone();
    }
    v
}

// Compare the wire fields directly. Rebuilding both JSON schemas just to
// decide whether to emit a tool change is costly on every unchanged turn.
fn same_declaration(a: &Value, b: &Value) -> bool {
    a["name"] == b["name"]
        && a["description"] == b["description"]
        && a.get("constrainedSampling") == b.get("constrainedSampling")
        && a["parameters"] == b["parameters"]
}

pub fn initial_system_message(prompt: &str, tools: &[Tool]) -> Option<Value> {
    if prompt.is_empty() && tools.is_empty() {
        return None;
    }
    let mut msg = json!({ "role": "system", "content": prompt, "timestamp": 0 });
    if !tools.is_empty() {
        msg["toolsAdded"] =
            Value::Array(tools.iter().map(|t| declaration(&t.declaration)).collect());
    }
    Some(msg)
}

fn apply_tools(tools: &mut Map<String, Value>, msg: &Value) {
    for removed in msg["toolsRemoved"].as_array().into_iter().flatten() {
        if let Some(name) = removed["name"].as_str() {
            tools.shift_remove(name);
        }
    }
    for tool in msg["toolsAdded"].as_array().into_iter().flatten() {
        if let Some(name) = tool["name"].as_str() {
            tools.insert(name.to_owned(), tool.clone());
        }
    }
}

fn fold_tools<'a>(messages: impl Iterator<Item = &'a Value>) -> Messages {
    let mut tools = Map::new();
    for msg in messages.filter(|m| m["role"] == "system") {
        apply_tools(&mut tools, msg);
    }
    tools.into_values().collect()
}

pub fn current_tools(messages: &[Value]) -> Messages {
    fold_tools(messages.iter())
}

#[derive(Default)]
struct SystemPrompt {
    content: String,
    sections: Map<String, Value>,
    timestamp: Option<u64>,
}

fn append_part(content: &mut String, part: &str) {
    if !part.is_empty() {
        if !content.is_empty() {
            content.push_str("\n\n");
        }
        content.push_str(part);
    }
}

impl SystemPrompt {
    fn push(&mut self, message: &Value) {
        self.timestamp
            .get_or_insert_with(|| message["timestamp"].as_u64().unwrap_or_default());
        match &message["content"] {
            Value::String(s) => append_part(&mut self.content, s),
            Value::Array(a) => {
                let text = a
                    .iter()
                    .filter(|x| x["type"] == "text")
                    .filter_map(|x| x["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                append_part(&mut self.content, &text);
            }
            _ => {}
        }
        for (k, v) in message["sections"].as_object().into_iter().flatten() {
            if v.is_null() {
                self.sections.shift_remove(k);
            } else {
                self.sections.insert(k.clone(), v.clone());
            }
        }
    }

    fn render(mut self) -> String {
        for text in self.sections.values().filter_map(Value::as_str) {
            append_part(&mut self.content, text);
        }
        self.content
    }
}

fn fold_system<'a>(systems: impl Iterator<Item = &'a Value>) -> (SystemPrompt, Messages) {
    let mut prompt = SystemPrompt::default();
    let mut tools = Map::new();
    for system in systems {
        prompt.push(system);
        apply_tools(&mut tools, system);
    }
    (prompt, tools.into_values().collect())
}

impl History {
    /// Project system instructions and active tools in one pass over the
    /// system index, without materializing a contiguous copy of the history.
    pub fn system_prompt_and_tools(&self) -> (String, Messages) {
        let (prompt, tools) = fold_system(self.systems());
        (prompt.render(), tools)
    }
}

pub fn current_system_message(messages: &[Value]) -> Option<Value> {
    let (prompt, tools) = fold_system(messages.iter().filter(|v| v["role"] == "system"));
    let mut m = json!({ "role": "system", "content": null, "timestamp": prompt.timestamp? });
    m["content"] = prompt.content.into();
    if !prompt.sections.is_empty() {
        m["sections"] = Value::Object(prompt.sections);
    }
    if !tools.is_empty() {
        m["toolsAdded"] = Value::Array(tools);
    }
    Some(m)
}

pub fn current_system_prompt(messages: &[Value]) -> String {
    let mut prompt = SystemPrompt::default();
    for message in messages.iter().filter(|v| v["role"] == "system") {
        prompt.push(message);
    }
    prompt.render()
}

#[cfg(test)]
mod tests;

// Tool intent on the last pending system message is replaced by the actual executable loadout.
pub(crate) fn declare(context: &SharedContext, pending: Messages) -> Messages {
    declare_tools(
        &context.messages,
        context.tools.iter().map(|tool| &tool.declaration),
        pending,
    )
}

/// Apply the executable tool loadout before publishing input. A split-phase
/// driver has declarations at this point but need not build executable tools.
pub fn declare_tools<'a>(
    messages: &History,
    tools: impl Iterator<Item = &'a Value> + Clone,
    mut pending: Messages,
) -> Messages {
    let index = pending.iter().rposition(|m| m["role"] == "system");
    let baseline = pending
        .iter()
        .enumerate()
        .filter_map(|(i, m)| (Some(i) != index).then_some(m));
    let previous = fold_tools(messages.systems().chain(baseline));
    let removed: Messages = previous
        .iter()
        .filter(|prior| !tools.clone().any(|tool| same_declaration(prior, tool)))
        .map(|p| json!({ "name": p["name"] }))
        .collect();
    let added: Messages = tools
        .filter(|current| {
            !previous
                .iter()
                .any(|prior| same_declaration(prior, current))
        })
        .map(declaration)
        .collect();
    if added.is_empty()
        && removed.is_empty()
        && index.is_none_or(|i| {
            ["toolsAdded", "toolsRemoved"]
                .iter()
                .all(|k| pending[i][*k].as_array().is_none_or(Vec::is_empty))
        })
    {
        return pending;
    }
    let i = index.unwrap_or_else(|| {
        pending.insert(
            0,
            json!({ "role": "system", "content": "", "timestamp": now_ms() }),
        );
        0
    });
    let obj = pending[i].as_object_mut().expect("system message");
    obj.shift_remove("toolsAdded");
    obj.shift_remove("toolsRemoved");
    if !removed.is_empty() {
        pending[i]["toolsRemoved"] = Value::Array(removed);
    }
    if !added.is_empty() {
        pending[i]["toolsAdded"] = Value::Array(added);
    }
    pending
}
