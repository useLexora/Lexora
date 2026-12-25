//! Native counterpart to Buddy's modelInputBudget for unmodified HTTP bodies.
use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    bytes: usize,
    max_per_request: usize,
    max_per_message: usize,
}

impl Limits {
    pub fn check(self, body: &Value, bytes: usize) -> Result<(), String> {
        const TOO_LARGE: &str = "MODEL_INPUT_TOO_LARGE";
        if bytes > self.bytes {
            return Err(TOO_LARGE.into());
        }
        let messages = ["messages", "contents", "input"]
            .iter()
            .find_map(|key| body[*key].as_array());
        let mut remaining = self.max_per_request;
        for message in messages.into_iter().flatten() {
            let count = images(message);
            if count > self.max_per_message || count > remaining {
                return Err(TOO_LARGE.into());
            }
            remaining -= count;
        }
        Ok(())
    }
}

fn images(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.iter().map(images).sum(),
        Value::Object(obj) => {
            if matches!(
                value["type"].as_str(),
                Some("image" | "image_url" | "input_image")
            ) || value["image"].is_object()
                || value["inlineData"]["mimeType"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("image/"))
            {
                return 1;
            }
            ["content", "parts", "output", "toolResult"]
                .iter()
                .find_map(|key| obj.get(*key).filter(|v| !v.is_null()))
                .map_or(0, images)
        }
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn enforces_encoded_size_and_both_image_limits() {
        let limits = Limits {
            bytes: 300,
            max_per_message: 1,
            max_per_request: 2,
        };
        let one = json!({ "messages": [{ "content": [{ "type": "image_url" }] }] });
        assert!(limits.check(&one, 300).is_ok());
        assert!(limits.check(&one, 301).is_err());
        let google = json!({
            "contents": [{
                "parts": [
                    { "inlineData": { "mimeType": "image/jpeg" } },
                    { "inlineData": { "mimeType": "image/png" } }
                ]
            }]
        });
        assert!(limits.check(&google, 120).is_err());
        let nested = json!({
            "input": [
                { "content": [{ "type": "input_image" }] },
                { "output": [{ "image": {} }] },
                { "content": [{ "toolResult": { "content": [{ "image": {} }] } }] }
            ]
        });
        assert!(limits.check(&nested, 190).is_err());
    }
}
