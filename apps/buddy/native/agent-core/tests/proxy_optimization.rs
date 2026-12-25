//! Streaming regressions independent of the upstream proxy suite.
use async_trait::async_trait;
use futures::{StreamExt, stream};
use lexora_agent_core::*;
use serde_json::json;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

struct Wire {
    body: String,
    chunk: usize,
}

#[async_trait]
impl ProxyTransport for Wire {
    async fn send(
        &self,
        request: ProxyRequest,
        _: CancellationToken,
    ) -> Result<ProxyResponse, String> {
        assert_eq!(request.body["context"], json!({ "messages": [] }));
        let chunks = self
            .body
            .as_bytes()
            .chunks(self.chunk)
            .map(|bytes| Ok(bytes.to_vec()))
            .collect::<Vec<_>>();
        Ok(ProxyResponse {
            status: 200,
            status_text: "OK".into(),
            body: stream::iter(chunks).boxed(),
        })
    }
}

#[tokio::test]
async fn complete_and_fragmented_lines_yield_the_same_owned_snapshots() {
    let body = concat!(
        "\u{feff}data: {\"type\":\"start\"}\r\n\r\n: ping\r\n",
        "data: {\"type\":\"text_start\",\"contentIndex\":0}\n",
        "data: {\"type\":\"text_delta\",\"contentIndex\":0,\"delta\":\"中\",\"partial\":{},\"private\":42}\n",
        "data: {\"type\":\"text_delta\",\"contentIndex\":0,\"delta\":\"文\"}\n",
        "data: {\"type\":\"text_end\",\"contentIndex\":0}\n",
        "data: {\"type\":\"done\",\"reason\":\"stop\",\"usage\":{\"output\":2}}"
    );
    for chunk in [1, 37, body.len()] {
        let wire = Wire {
            body: body.into(),
            chunk,
        };
        let provider = proxy_stream_fn(Arc::new(wire), String::new(), String::new());
        let response = provider(Request {
            model: json!({}),
            messages: Default::default(),
            options: json!({}),
            signal: CancellationToken::new(),
            on_provider_stream_event: None,
            on_response: None,
            on_payload: None,
        })
        .await
        .unwrap();
        let events: Vec<_> = response.events.collect().await;
        assert_eq!(events.len(), 6);
        assert_eq!(events[2]["partial"]["content"][0]["text"], "中");
        assert_eq!(events[3]["partial"]["content"][0]["text"], "中文");
        assert!(events[2].get("private").is_none());
        assert_eq!(events[4]["content"], "中文");
        assert_eq!(events[5]["message"]["usage"], json!({ "output": 2 }));
    }
}

#[tokio::test]
async fn plain_tool_string_fragments_respect_escapes_across_deltas() {
    let mut events = vec![
        json!({ "type": "start" }),
        json!({ "type": "toolcall_start", "contentIndex": 0, "id": "1", "toolName": "test" }),
    ];
    for delta in [
        r#"{"rows":[""#,
        "a",
        "内容",
        r"\uD83D",
        r"\u",
        "DE80",
        "\\",
        "n",
        "tail",
        r#""]}"#,
    ] {
        events.push(json!({ "type": "toolcall_delta", "contentIndex": 0, "delta": delta }));
    }
    events.push(json!({ "type": "done", "reason": "toolUse", "usage": {} }));
    let wire = Wire {
        body: events.iter().map(|e| format!("data: {e}\n")).collect(),
        chunk: 4096,
    };
    let mut previews = vec![];
    let result = stream_proxy(
        &wire,
        &json!({}),
        &json!({ "messages": [] }),
        &ProxyStreamOptions::default(),
        |event| {
            if event["type"] == "toolcall_delta" {
                previews.push(event["partial"]["content"][0]["arguments"]["rows"][0].clone());
            }
        },
    )
    .await;
    assert_eq!(previews[2], "a内容");
    assert_eq!(previews[5], "a内容🚀");
    assert_eq!(previews[7], "a内容🚀\n");
    assert_eq!(
        result["content"][0]["arguments"],
        json!({ "rows": ["a内容🚀\ntail"] })
    );
}
