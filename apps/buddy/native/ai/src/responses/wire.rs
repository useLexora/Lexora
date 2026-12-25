//! Responses protocol payloads. Unknown provider extensions do not create
//! content blocks or consume local block numbers.
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(tag = "type")]
pub(super) enum Frame {
    #[serde(rename = "response.created")]
    Created { response: Created },
    #[serde(rename = "response.output_item.added")]
    Added {
        output_index: Option<usize>,
        item: Item,
    },
    #[serde(rename = "response.output_item.done")]
    Done {
        output_index: Option<usize>,
        item: Item,
    },
    #[serde(
        rename = "response.output_text.delta",
        alias = "response.refusal.delta"
    )]
    Text(Change),
    #[serde(
        rename = "response.reasoning_summary_text.delta",
        alias = "response.reasoning_text.delta"
    )]
    Thinking(Change),
    #[serde(rename = "response.reasoning_summary_part.done")]
    Paragraph {
        output_index: Option<usize>,
        item_id: Option<String>,
    },
    #[serde(rename = "response.function_call_arguments.delta")]
    Arguments(Change),
    #[serde(rename = "response.function_call_arguments.done")]
    ArgumentsDone {
        output_index: Option<usize>,
        item_id: Option<String>,
        arguments: String,
    },
    #[serde(rename = "response.custom_tool_call_input.delta")]
    Custom(Change),
    #[serde(rename = "response.custom_tool_call_input.done")]
    CustomDone {
        output_index: Option<usize>,
        item_id: Option<String>,
        input: String,
    },
    #[serde(rename = "response.completed", alias = "response.done")]
    Completed { response: Box<Terminal> },
    #[serde(rename = "response.incomplete")]
    Incomplete { response: Box<Terminal> },
    #[serde(rename = "response.failed")]
    Failed { response: Box<Terminal> },
    #[serde(rename = "error")]
    Error {
        code: Option<String>,
        message: Option<String>,
        error: Option<ErrorDetail>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
pub(super) struct Created {
    pub id: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Change {
    pub output_index: Option<usize>,
    pub item_id: Option<String>,
    pub delta: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Item {
    Message {
        id: String,
        phase: Option<String>,
        content: Option<Vec<Part>>,
    },
    // Preserve all provider fields for exact replay of encrypted reasoning.
    Reasoning {
        id: String,
        #[serde(flatten)]
        fields: serde_json::Map<String, Value>,
    },
    FunctionCall {
        id: String,
        call_id: String,
        name: String,
        namespace: Option<String>,
        arguments: Option<String>,
    },
    CustomToolCall {
        id: String,
        call_id: String,
        name: String,
        namespace: Option<String>,
        input: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
pub(super) struct Part {
    pub text: Option<String>,
    pub refusal: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Terminal {
    pub id: Option<String>,
    pub status: Option<String>,
    pub incomplete_details: Option<Incomplete>,
    pub error: Option<ErrorDetail>,
    pub usage: Option<Usage>,
    pub service_tier: Option<String>,
    pub end_turn: Option<bool>,
    pub output: Option<Vec<Backfill>>,
    #[serde(default)]
    pub input_transformations: Value,
}

#[derive(Deserialize)]
pub(super) struct Backfill {
    pub id: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub encrypted_content: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Incomplete {
    pub reason: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct ErrorDetail {
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Deserialize, Default)]
pub(super) struct Usage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    pub total_tokens: Option<u64>,
    pub input_tokens_details: Option<InputDetails>,
    pub output_tokens_details: Option<OutputDetails>,
}

#[derive(Deserialize, Default)]
pub(super) struct InputDetails {
    #[serde(default)]
    pub cached_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
}

#[derive(Deserialize, Default)]
pub(super) struct OutputDetails {
    #[serde(default)]
    pub reasoning_tokens: u64,
}
