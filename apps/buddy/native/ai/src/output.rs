//! The decoder never builds a partial assistant message. Only the core owns that state.
use lexora_agent_core::{ProviderEvent as Event, Request, StopReason};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};

#[derive(Default)]
struct Tokens {
    input: u64,
    output: u64,
    read: u64,
    write: u64,
    long: Option<u64>,
    reasoning: Option<u64>,
    total: Option<u64>,
}

impl Tokens {
    fn value(&self, rates: &Value, multiplier: f64, billed: Option<f64>) -> Value {
        let prompt = self
            .input
            .saturating_add(self.read)
            .saturating_add(self.write);
        let mut usage = json!({
            "input": self.input,
            "output": self.output,
            "cacheRead": self.read,
            "cacheWrite": self.write,
            "totalTokens": self.total.unwrap_or_else(|| prompt.saturating_add(self.output))
        });
        if let Some(n) = self.reasoning {
            usage["reasoning"] = n.into();
        }
        if let Some(n) = self.long {
            usage["cacheWrite1h"] = n.into();
        }
        usage["cost"] = calculate_cost(rates, &usage, multiplier, billed);
        usage
    }
}

/// Prices are per million tokens. Cache reads and writes count toward the tier
/// threshold, reasoning tokens already belong to output.
pub fn calculate_cost(rates: &Value, usage: &Value, multiplier: f64, billed: Option<f64>) -> Value {
    let tokens = |key: &str| usage[key].as_u64().unwrap_or_default();
    let prompt = tokens("input")
        .saturating_add(tokens("cacheRead"))
        .saturating_add(tokens("cacheWrite"));
    let tier = rates["tiers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["inputTokensAbove"].as_u64().is_some_and(|t| t < prompt))
        .max_by_key(|r| r["inputTokensAbove"].as_u64())
        .unwrap_or(rates);
    let price = |key: &str| tier[key].as_f64().unwrap_or_default();
    let long = tokens("cacheWrite1h").min(tokens("cacheWrite"));
    let images = if rates["imageOutput"].is_number() {
        usage["imageOutput"]
            .as_u64()
            .unwrap_or(tokens("output"))
            .min(tokens("output"))
    } else {
        0
    };
    let input = price("input") / 1e6 * tokens("input") as f64 * multiplier;
    let output = (price("output") * (tokens("output") - images) as f64
        + rates["imageOutput"].as_f64().unwrap_or_default() * images as f64)
        / 1e6
        * multiplier;
    let read = price("cacheRead") / 1e6 * tokens("cacheRead") as f64 * multiplier;
    let write = (price("cacheWrite") * (tokens("cacheWrite") - long) as f64
        + price("input") * 2.0 * long as f64)
        / 1e6
        * multiplier;
    let billed = billed.filter(|n| n.is_finite() && *n >= 0.);
    json!({
        "input": input,
        "output": output,
        "cacheRead": read,
        "cacheWrite": write,
        "total": billed.unwrap_or(input + output + read + write),
        "totalFromProvider": billed.is_some()
    })
}

pub(crate) struct Output {
    pub events: VecDeque<Event>,
    pub callbacks: VecDeque<Value>,
    pub progress: u64,
    raw: bool,
    // Desktop usage/termination tracing does not need a JSON copy of every delta.
    pub diagnostics_only: bool,
    tokens: Tokens,
    rates: Value,
    billed: Option<f64>,
    factor: f64,
    level: Option<Value>,
    ids: HashSet<String>,
    invalid_id: bool,
    done: bool,
    pub wire_usage: Option<Value>,
}

impl Output {
    pub fn new(req: &Request) -> Self {
        let diagnostics_only =
            req.on_provider_stream_event.is_some() && req.options["streamDiagnosticsOnly"] == true;
        let mut events = VecDeque::with_capacity(4);
        events.push_back(Event::start(&req.model));
        Self {
            events,
            callbacks: VecDeque::new(),
            progress: 0,
            raw: req.on_provider_stream_event.is_some() && !diagnostics_only,
            diagnostics_only,
            tokens: Tokens::default(),
            rates: req.model["cost"].clone(),
            billed: None,
            factor: 1.,
            level: None,
            ids: HashSet::new(),
            invalid_id: false,
            done: false,
            wire_usage: None,
        }
    }

    pub fn emit(&mut self, event: Event) {
        if self.done {
            return;
        }
        match &event {
            Event::ToolCallEnd { tool_call, .. } => {
                let id = tool_call["id"].as_str().unwrap_or_default();
                self.invalid_id |= id.trim().is_empty() || !self.ids.insert(id.to_owned());
            }
            Event::TextDelta { delta, .. }
            | Event::ThinkingDelta { delta, .. }
            | Event::ToolCallDelta { delta, .. }
                if !delta.is_empty() =>
            {
                self.progress += 1
            }
            _ => {}
        }
        self.events.push_back(event);
    }

    pub fn wants_raw(&self) -> bool {
        self.raw
    }

    pub fn raw(&mut self, value: Value) {
        if self.raw {
            self.callbacks.push_back(value);
        }
    }

    pub fn is_finished(&self) -> bool {
        self.done
    }

    pub fn usage(&mut self, input: u64, output: u64, read: u64, write: u64) {
        self.tokens.input = input;
        self.tokens.output = output;
        self.tokens.read = read;
        self.tokens.write = write;
    }

    pub fn total(&mut self, n: u64) {
        self.tokens.total = Some(n);
    }

    pub fn reasoning(&mut self, n: u64) {
        self.tokens.reasoning = Some(n);
    }

    pub fn cache_write_1h(&mut self, n: u64) {
        self.tokens.long = Some(n);
    }

    pub fn pricing(&mut self, cost: &Value) {
        self.rates = cost.clone();
    }

    pub fn multiplier(&mut self, m: f64) {
        self.factor = m;
    }

    pub fn reported_cost(&mut self, cost: f64) {
        self.billed = Some(cost);
    }

    pub fn meta(&mut self, key: &str, value: impl Into<Value>) {
        if key == "providerThinkingLevel" {
            self.level = Some(value.into());
        } else {
            self.emit(Event::Metadata {
                key: key.to_owned(),
                value: value.into(),
            });
        }
    }

    pub fn interrupt(&mut self, reason: StopReason, error: String) {
        self.callbacks.clear();
        self.events.clear();
        self.done = false;
        self.terminal(reason, Some(error));
    }

    pub fn finish(&mut self, reason: StopReason) {
        if self.invalid_id
            && !matches!(
                reason,
                StopReason::Length | StopReason::Error | StopReason::Aborted
            )
        {
            self.fail("Model returned duplicate or empty tool call IDs in one response. No tool calls from this response were executed.");
        } else {
            self.terminal(reason, None);
        }
    }

    pub fn fail(&mut self, err: impl Into<String>) {
        self.terminal(StopReason::Error, Some(err.into()));
    }

    pub fn terminal(&mut self, reason: StopReason, error_message: Option<String>) {
        if self.done {
            return;
        }
        self.done = true;
        let usage = self
            .wire_usage
            .take()
            .unwrap_or_else(|| self.tokens.value(&self.rates, self.factor, self.billed));
        self.events.push_back(Event::Finish {
            reason,
            usage: Some(usage),
            provider_thinking_level: self.level.take(),
            error_message,
        });
    }
}
