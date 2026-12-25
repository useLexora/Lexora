//! Additional compatibility checks against pi-ai 1.10.0 validateToolArguments.
//! The cases are JSON so they can also be fed directly to the reference runtime.

use lexora_agent_core::{Config, Context, Invocation, Tool, callback, discard, run_tool_call};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

// [property schema, model input, expected validated value]; two fields mean rejection.
const CASES: &str = include_str!("validation-cases.json");

async fn invoke(schema: Value, arguments: Value) -> Value {
    let tool = Tool::new(
        "probe",
        schema,
        callback(|inv: Invocation| async move {
            Ok(json!({
                "content": [],
                "details": inv.args
            }))
        }),
    );
    run_tool_call(
        json!({ "type": "toolCall", "name": "probe", "id": "call", "arguments": arguments }),
        &[tool],
        &json!({}),
        &Context::default(),
        &Config::default(),
        CancellationToken::new(),
        discard(),
    )
    .await
}

#[tokio::test]
async fn primitive_and_union_conversions_match_pi_schema() {
    let cases: Vec<Vec<Value>> = serde_json::from_str(CASES).unwrap();
    for case in cases {
        let schema = json!({ "type": "object", "properties": { "x": case[0] }, "required": ["x"] });
        let outcome = invoke(schema, json!({ "x": case[1] })).await;
        assert_eq!(outcome["isError"], case.len() == 2, "{case:?} -> {outcome}");
        if let Some(expected) = case.get(2) {
            assert_eq!(
                outcome["result"]["details"],
                json!({ "x": expected }),
                "{case:?}"
            );
        }
    }
}

#[tokio::test]
async fn nested_optional_nulls_are_dropped_unless_nullable() {
    let schema = json!({
        "type": "object",
        "properties": {
            "rows": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "size": { "type": "integer" },
                        "note": { "type": ["string", "null"] },
                        "flag": { "anyOf": [{ "type": "boolean" }, { "type": "integer" }] }
                    }
                }
            }
        }
    });
    let result = invoke(
        schema,
        json!({ "rows": [{ "size": null, "note": null, "flag": null }] }),
    )
    .await;
    assert_eq!(
        result["result"]["details"],
        json!({ "rows": [{ "note": null }] })
    );
}

#[tokio::test]
async fn local_refs_coerce_and_missing_refs_only_reject_their_branch() {
    let schema = json!({
        "type": "object",
        "$defs": { "count": { "type": "integer" } },
        "properties": {
            "limit": { "$ref": "#/$defs/count" },
            "unused": { "$ref": "#/$defs/missing" }
        }
    });
    let valid = invoke(schema.clone(), json!({ "limit": "7" })).await;
    assert_eq!(valid["result"]["details"], json!({ "limit": 7 }), "{valid}");
    let bad = invoke(schema, json!({ "unused": true })).await;
    assert_eq!(bad["isError"], true);
}

#[tokio::test]
async fn validation_errors_point_to_nested_properties() {
    let schema = json!({
        "type": "object",
        "properties": { "rows": { "type": "array", "items": { "type": "integer" } } }
    });
    let outcome = invoke(schema, json!({ "rows": [1, "bad"] })).await;
    let message = outcome["result"]["content"][0]["text"].as_str().unwrap();
    assert!(message.contains("rows.1:"), "{message}");
}
