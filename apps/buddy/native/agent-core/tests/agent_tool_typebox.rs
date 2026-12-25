//! The TypeScript check infers params from a TypeBox schema. Here the same type
//! drives JSON Schema generation, preparation and execution in the opposite direction.
use lexora_agent_core::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Fast,
    Deep,
}

#[derive(Debug, Serialize, Deserialize, schemars::JsonSchema)]
struct Params {
    command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<Mode>,
}

#[tokio::test]
async fn typebox_01_typed_command_in_prepare_and_execute() {
    let prepare = Arc::new(|value: Value| -> Result<Params, String> {
        serde_json::from_value(value).map_err(|err| err.to_string())
    });
    let tool = Tool::typed::<Params>(
        "bash",
        Some(prepare),
        callback(|(inv, params): (Invocation, Params)| async move {
            let command: String = params.command;
            let mode: Option<Mode> = params.mode;
            Ok(json!({
                "content": [],
                "details": { "command": command, "mode": mode, "id": inv.id }
            }))
        }),
    );
    assert_eq!(
        tool.declaration["parameters"]["required"],
        json!(["command"])
    );
    for (input, accepted) in [
        (json!({ "command": "ls" }), true),
        (json!({ "command": "ls", "mode": "fast" }), true),
        (json!({ "command": "ls", "mode": "deep" }), true),
        (json!({ "command": "ls", "mode": "other" }), false),
        (json!({ "mode": "fast" }), false),
    ] {
        let result = run_tool_call(
            json!({ "type": "toolCall", "name": "bash", "id": "one", "arguments": input }),
            std::slice::from_ref(&tool),
            &json!({ "role": "assistant" }),
            &Context::default(),
            &Config::default(),
            CancellationToken::new(),
            discard(),
        )
        .await;
        assert_eq!(result["isError"], !accepted, "{result}");
        if accepted {
            assert_eq!(
                result["result"]["details"],
                json!({ "command": "ls", "mode": input["mode"], "id": "one" })
            );
        }
    }
}
