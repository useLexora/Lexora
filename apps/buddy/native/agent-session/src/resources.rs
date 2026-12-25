//! Lexora supplies approved metadata, bounded context files and in-process tools.
//! There is no implicit discovery of extensions, skills, or project configuration.
use lexora_agent_core::{Tool, current_system_message, now_ms};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{borrow::Cow, collections::HashSet, fmt::Write};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    pub description: String,
    pub file_path: String,
    #[serde(default, alias = "disable-model-invocation")]
    pub disable_model_invocation: bool,
}

/// Parse content provided by the host. Reading the skill file requires host approval.
pub fn parse_frontmatter(text: &str) -> Result<(Map<String, Value>, String), String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let normalized = if text.contains('\r') {
        Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        Cow::Borrowed(text)
    };
    if let Some(rest) = normalized.strip_prefix("---\n") {
        let mut offset = 0;
        for line in rest.split_inclusive('\n') {
            if line.trim_end() == "---" {
                let yaml = &rest[..offset];
                let values = serde_yaml_ng::from_str::<Option<Map<String, Value>>>(yaml)
                    .map_err(|e| format!("Invalid skill metadata: {e}"))?
                    .unwrap_or_default();
                return Ok((values, rest[offset + line.len()..].trim().to_owned()));
            }
            offset += line.len();
        }
    }
    Ok((Map::new(), normalized.into_owned()))
}

fn xml(s: &str) -> Cow<'_, str> {
    if !s.contains(['&', '<', '>', '"', '\'']) {
        return Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    Cow::Owned(out)
}

#[derive(Clone, Default)]
pub struct Resources {
    pub system_prompt: String,
    pub context_files: Vec<(String, String)>,
    pub skills: Vec<Skill>,
    /// Ordered custom sections supplied by the host. Empty strings remove a section.
    pub sections: Vec<(String, String)>,
    /// Executable by another tool, but not directly visible to the model.
    pub hidden_tools: HashSet<String>,
}

impl Resources {
    fn skills_prompt(&self, tools: &[Tool]) -> Option<String> {
        if self.skills.is_empty() {
            return None;
        }
        let mut readers = ["read", "bash"]
            .into_iter()
            .filter(|name| tools.iter().any(|t| t.declaration["name"] == *name))
            .peekable();
        readers.peek()?;
        let hint = match readers.find(|&n| !self.hidden_tools.contains(n)) {
            Some("read") => {
                "Use the read tool to load a skill's file when the task matches its description."
            }
            Some("bash") => {
                "Use bash to load a skill's file when the task matches its description."
            }
            _ => "Load a skill's file when the task matches its description.",
        };
        let mut visible = self
            .skills
            .iter()
            .filter(|s| !s.disable_model_invocation)
            .peekable();
        visible.peek()?;
        let mut text = format!(
            "The following skills provide specialized instructions for specific tasks.\n{hint}\nResolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.\n\n<available_skills>"
        );
        for s in visible {
            write!(
                text,
                "\n  <skill>\n    <name>{}</name>\n    <description>{}</description>\n    <location>{}</location>\n  </skill>",
                xml(&s.name),
                xml(&s.description),
                xml(&s.file_path),
            ).expect("writing to String");
        }
        text.push_str("\n</available_skills>");
        Some(text)
    }

    pub fn render(
        &self,
        cwd: &str,
        model: &Value,
        tools: &[Tool],
    ) -> Result<Map<String, Value>, String> {
        let mut sections = Map::new();
        if !self.system_prompt.is_empty() {
            sections.insert("preamble".into(), self.system_prompt.clone().into());
        }
        let mut insert = |key: &str, text: &str| {
            if !text.is_empty() {
                sections.insert(key.to_owned(), format!("<{key}>\n{text}\n</{key}>").into());
            }
        };
        if !self.context_files.is_empty() {
            let mut context = String::from("Project-specific instructions and guidelines:");
            for (path, content) in &self.context_files {
                write!(
                    context,
                    "\n\n<project_instructions path=\"{}\">\n{content}\n</project_instructions>",
                    xml(path)
                )
                .expect("writing to String");
            }
            insert("project_context", &context);
        }
        if let Some(hint) = self.skills_prompt(tools) {
            insert("skills", &hint);
        }
        if let (Some(id), Some(provider)) = (model["id"].as_str(), model["provider"].as_str()) {
            let name = model["name"].as_str().unwrap_or(id);
            let detail = if name == id {
                String::new()
            } else {
                format!("id: {id}, ")
            };
            insert(
                "model",
                &format!("You are powered by the model {name} ({detail}provider: {provider})."),
            );
        }
        insert("cwd", &cwd.replace('\\', "/"));
        for (key, text) in &self.sections {
            if key == "preamble"
                || !key.starts_with(|c: char| c.is_ascii_lowercase())
                || !key.bytes().all(|c| {
                    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_')
                })
            {
                return Err(format!("Invalid system prompt section name: {key}"));
            }
            insert(key, text);
        }
        Ok(sections)
    }
}

/// Only changed sections are journaled. Removed sections become null tombstones.
pub fn section_patch(previous: &[Value], mut desired: Map<String, Value>) -> Option<Value> {
    if let Some(system) = current_system_message(previous)
        && let Some(old) = system["sections"].as_object()
    {
        for (k, v) in old {
            match desired.get(k) {
                Some(new) if new == v => {
                    desired.shift_remove(k);
                }
                None => {
                    desired.insert(k.clone(), Value::Null);
                }
                _ => {}
            }
        }
    }
    if desired.is_empty() {
        return None;
    }
    let mut message = json!({"role": "system", "content": "", "timestamp": now_ms()});
    message["sections"] = Value::Object(desired);
    Some(message)
}

pub(crate) fn hide_declarations(messages: &mut [Value], hidden: &HashSet<String>) {
    if hidden.is_empty() {
        return;
    }
    for msg in messages.iter_mut().filter(|m| m["role"] == "system") {
        for field in ["toolsAdded", "toolsRemoved"] {
            if let Some(items) = msg.get_mut(field).and_then(Value::as_array_mut) {
                items.retain(|t| !t["name"].as_str().is_some_and(|n| hidden.contains(n)));
                if items.is_empty() {
                    msg.as_object_mut()
                        .expect("object with tool declarations")
                        .shift_remove(field);
                }
            }
        }
    }
}
