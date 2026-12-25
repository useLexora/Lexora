use super::*;

fn request(messages: Vec<Value>) -> Request {
    Request {
        model: json!({
            "api": "openai-completions",
            "provider": "local",
            "id": "model",
            "input": ["text"]
        }),
        messages: messages.into(),
        options: Value::Null,
        signal: Default::default(),
        on_payload: None,
        on_response: None,
        on_provider_stream_event: None,
    }
}

#[test]
fn ordinary_history_borrows_original_user_assistant_and_tool_records() {
    let req = request(vec![
        json!({ "role": "system", "content": "Keep it short." }),
        json!({ "role": "user", "content": [{ "type": "text", "text": "what time?" }] }),
        json!({
            "role": "assistant",
            "api": "openai-completions",
            "provider": "local",
            "model": "model",
            "content": [
                { "type": "thinking", "thinking": "check" },
                { "type": "text", "text": "now" },
                { "type": "toolCall", "id": "a", "name": "time", "thoughtSignature": "keep" }
            ]
        }),
        json!({
            "role": "toolResult",
            "toolCallId": "a",
            "content": [{ "type": "text", "text": "noon" }]
        }),
    ]);
    let ctx = Context::resolve(&req);
    assert_eq!(ctx.system, "Keep it short.");
    assert_eq!(ctx.messages.len(), 3);
    for (index, projected) in ctx.messages.iter().enumerate() {
        assert!(matches!(projected, Cow::Borrowed(_)));
        assert!(std::ptr::eq(projected.as_ref(), &req.messages[index + 1]));
    }
}

#[test]
fn only_changed_records_are_owned_and_the_input_is_not_mutated() {
    let entries = vec![
        json!({ "role": "user", "content": "first" }),
        json!({
            "role": "assistant",
            "provider": "other",
            "content": [
                { "type": "thinking", "thinking": "private" },
                { "type": "text", "text": "reply", "textSignature": "old" },
                { "type": "toolCall", "id": "a", "name": "time", "thoughtSignature": "old" }
            ]
        }),
        json!({
            "role": "toolResult",
            "toolCallId": "a",
            "content": [
                { "type": "image", "data": "a" },
                { "type": "image", "data": "b" },
                { "type": "text", "text": "end" }
            ]
        }),
        json!({ "role": "user", "content": null }),
        json!({ "role": "user", "content": "last" }),
    ];
    let req = request(entries.clone());
    let ctx = Context::resolve(&req);
    assert!(matches!(
        ctx.messages.as_slice(),
        [
            Cow::Borrowed(_),
            Cow::Owned(_),
            Cow::Owned(_),
            Cow::Owned(_),
            Cow::Borrowed(_)
        ]
    ));
    assert_eq!(
        ctx.messages[1]["content"],
        json!([
            { "type": "text", "text": "reply" },
            { "type": "toolCall", "id": "a", "name": "time" }
        ])
    );
    assert_eq!(
        ctx.messages[2]["content"],
        json!([
            { "type": "text", "text": "(tool image omitted: model does not support images)" },
            { "type": "text", "text": "end" }
        ])
    );
    assert_eq!(ctx.messages[3]["content"], json!([]));
    assert!(req.messages.iter().eq(entries.iter()));
}

#[test]
fn repairing_missing_results_keeps_surrounding_messages_borrowed() {
    let req = request(vec![
        json!({
            "role": "assistant",
            "content": [{ "type": "toolCall", "id": "a", "name": "time" }]
        }),
        json!({ "role": "user", "content": "next" }),
    ]);
    let ctx = Context::resolve(&req);
    assert!(matches!(
        ctx.messages.as_slice(),
        [Cow::Borrowed(_), Cow::Owned(_), Cow::Borrowed(_)]
    ));
    assert_eq!(ctx.messages[1]["toolCallId"], "a");
    assert_eq!(ctx.messages[1]["isError"], true);
}
