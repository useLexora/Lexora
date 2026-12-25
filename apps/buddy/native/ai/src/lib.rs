//! Provider-native streaming for Lexora. Inject [provider] into the agent or use
//! [complete] for a single reply without tool dispatch. No global credentials.
#![forbid(unsafe_code)]

mod anthropic;
mod bedrock;
mod budget;
pub mod catalog;
mod chat;
mod context;
mod google;
mod http;
mod messages;
mod mistral;
mod output;
mod parts;
pub mod providers;
mod responses;
mod runtime;
mod schema;
pub mod sse;

pub use budget::{estimate_context_tokens, max_tokens};
pub use context::clamp_thinking_level;
use context::{Context, reasoning, tool_arguments};
#[cfg(feature = "http")]
pub use http::HttpClient;
pub use http::{HttpRequest, HttpResponse, Transport};
pub use lexora_agent_core::{ProviderEvent, Request, StopReason};
use output::Output;
pub use output::calculate_cost;
pub use runtime::{complete, decode_bytes, provider, stream};
use serde::Deserialize;
use std::str::FromStr;

/// API names, not vendor names. A compatible endpoint can select a protocol
/// independently of the user's provider instance id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Api {
    OpenaiCompletions,
    OpenaiResponses,
    OpenaiCodexResponses,
    AzureOpenaiResponses,
    AnthropicMessages,
    GoogleGenerativeAi,
    GoogleVertex,
    MistralConversations,
    BedrockConverseStream,
    PiMessages,
}

impl FromStr for Api {
    type Err = String;
    fn from_str(name: &str) -> Result<Self, String> {
        Self::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(name))
            .map_err(|_| format!("Unsupported model API: {name}"))
    }
}

fn api_key(req: &Request) -> Option<&str> {
    req.options["apiKey"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
}

fn protocol(req: &Request) -> Result<Api, String> {
    req.model["api"]
        .as_str()
        .ok_or("Missing model.api")?
        .parse()
}

/// Convert the Pi model, transcript and options to a POST request. The transport
/// runs the optional payload hook before sending it.
pub fn build_request(req: &Request) -> Result<HttpRequest, String> {
    let api = protocol(req)?;
    let mut adjusted;
    let req = if let Some(n) = max_tokens(req)
        && req.options["maxTokens"].as_u64() != Some(n)
        && api != Api::PiMessages
    {
        adjusted = req.clone();
        if !adjusted.options.is_object() {
            adjusted.options = serde_json::json!({});
        }
        adjusted.options["maxTokens"] = n.into();
        &adjusted
    } else {
        req
    };
    if req.model["id"].as_str().is_none_or(|s| s.trim().is_empty()) {
        return Err("Missing model.id".into());
    }
    let mut http = if api == Api::PiMessages {
        messages::request(req)?
    } else {
        let ctx = Context::resolve(req);
        match api {
            Api::OpenaiCompletions => chat::request(req, &ctx),
            Api::OpenaiResponses | Api::OpenaiCodexResponses | Api::AzureOpenaiResponses => {
                responses::request(req, &ctx)
            }
            Api::AnthropicMessages => anthropic::request(req, &ctx),
            Api::GoogleGenerativeAi | Api::GoogleVertex => google::request(req, &ctx),
            Api::MistralConversations => mistral::request(req, &ctx),
            Api::BedrockConverseStream => bedrock::request(req, &ctx),
            Api::PiMessages => unreachable!(),
        }?
    };
    if api != Api::OpenaiCodexResponses {
        http.merge_headers(&req.model["headers"])?;
        http.merge_headers(&req.options["headers"])?;
    }
    http.validate()?;
    Ok(http)
}
