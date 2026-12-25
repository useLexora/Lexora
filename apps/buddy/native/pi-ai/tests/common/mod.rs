#![allow(dead_code)]
use futures::{StreamExt, stream};
use lexora_agent_core::{Request, collect_provider_message};
use lexora_pi_ai::decode_bytes;
use serde_json::{Value, json};

pub fn request(api: &str) -> Request {
    Request {
        model: json!({
            "api": api,
            "id": "test-model",
            "provider": "test",
            "input": ["text", "image"],
            "reasoning": false
        }),
        messages: vec![json!({ "role": "user", "content": "hello", "timestamp": 1 })].into(),
        options: json!({ "apiKey": "test-key" }),
        signal: Default::default(),
        on_payload: None,
        on_response: None,
        on_provider_stream_event: None,
    }
}

pub fn sse(frames: &[Value]) -> Vec<u8> {
    frames
        .iter()
        .map(|v| format!("data: {v}\n\n"))
        .collect::<String>()
        .into_bytes()
}

pub async fn replay(req: Request, bytes: Vec<u8>) -> Value {
    let frames = decode_bytes(&req, bytes.chunks(3));
    collect_provider_message(stream::iter(frames).boxed(), &req.model, &req.signal)
        .await
        .unwrap()
}
