use crate::Output;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
pub(super) struct Chunk {
    pub id: Option<String>,
    pub model: Option<String>,
    pub error: Option<Value>,
    pub usage: Option<Usage>,
    pub choices: Option<Vec<Choice>>,
}

#[derive(Deserialize)]
pub(super) struct Choice {
    pub usage: Option<Usage>,
    pub finish_reason: Option<String>,
    pub native_finish_reason: Option<String>,
    pub delta: Option<Delta>,
}

#[derive(Deserialize)]
pub(super) struct Delta {
    pub content: Option<String>,
    pub reasoning_content: Option<String>,
    pub reasoning: Option<String>,
    pub reasoning_text: Option<String>,
    pub reasoning_opaque: Option<String>,
    pub reasoning_details: Option<Vec<Value>>,
    pub tool_calls: Option<Vec<CallDelta>>,
}

#[derive(Deserialize)]
pub(super) struct CallDelta {
    pub index: Option<usize>,
    pub id: Option<String>,
    pub function: Option<Function>,
    pub custom: Option<Custom>,
}

#[derive(Deserialize)]
pub(super) struct Function {
    pub name: Option<String>,
    pub arguments: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Custom {
    pub name: Option<String>,
    pub input: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Usage {
    prompt_tokens: Option<u64>,
    completion_tokens: Option<u64>,
    total_tokens: Option<u64>,
    prompt_tokens_details: Option<Prompt>,
    completion_tokens_details: Option<Completion>,
    reasoning_tokens: Option<u64>,
    cached_tokens: Option<u64>,
    prompt_cache_hit_tokens: Option<u64>,
    cost: Option<f64>,
    is_byok: Option<bool>,
    cost_details: Option<Value>,
}

#[derive(Deserialize, Serialize, Default)]
struct Prompt {
    cached_tokens: Option<u64>,
    cache_write_tokens: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Completion {
    reasoning_tokens: Option<u64>,
}

impl Usage {
    fn billed(&self) -> Option<f64> {
        let base = self.cost.filter(|x| *x >= 0.)?;
        if !self.is_byok? {
            return Some(base);
        }
        let d = self.cost_details.as_ref()?;
        let cost = |k: &str| d[k].as_f64().filter(|x| *x >= 0.);
        let upstream = if d.get("upstream_inference_cost")?.is_null() {
            cost("upstream_inference_prompt_cost")? + cost("upstream_inference_completions_cost")?
        } else {
            cost("upstream_inference_cost")?
        };
        Some(base + upstream)
    }

    pub fn apply(self, out: &mut Output, router: bool) {
        if out.diagnostics_only {
            out.callbacks
                .push_back(serde_json::json!({ "usage": self }));
        }
        if router && let Some(n) = self.billed() {
            out.reported_cost(n);
        }
        let details = self.prompt_tokens_details.unwrap_or_default();
        let read = details
            .cached_tokens
            .or(self.prompt_cache_hit_tokens)
            .or(self.cached_tokens)
            .unwrap_or_default();
        let write = details.cache_write_tokens.unwrap_or_default();
        let prompt = self.prompt_tokens.unwrap_or_default();
        let input = prompt.saturating_sub(read).saturating_sub(write);
        let nested = self
            .completion_tokens_details
            .and_then(|u| u.reasoning_tokens);
        let thinking = nested.or(self.reasoning_tokens).unwrap_or_default();
        let mut output = self.completion_tokens.unwrap_or_default();
        // Lexora's correction applies only when the provider's total proves
        // that reasoning was counted separately from completion_tokens.
        if thinking > 0
            && nested.is_some()
            && self.prompt_tokens.is_some()
            && self.completion_tokens.is_some()
            && read.saturating_add(write) <= prompt
            && self.total_tokens.is_some()
            && prompt
                .checked_add(output)
                .and_then(|v| v.checked_add(thinking))
                == self.total_tokens
        {
            output = output.saturating_add(thinking);
        }
        out.usage(input, output, read, write);
        out.reasoning(thinking);
    }
}
