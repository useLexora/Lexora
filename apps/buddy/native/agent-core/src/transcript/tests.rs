use super::*;

#[test]
fn one_pass_over_system_messages_preserves_section_and_tool_order() {
    let entries = vec![
        json!({
            "role": "system",
            "content": "base",
            "timestamp": 12,
            "sections": { "a": "old", "b": "keep" },
            "toolsAdded": [{ "name": "read" }, { "name": "write" }]
        }),
        json!({ "role": "user", "content": "ignored", "toolsAdded": [{ "name": "not-a-tool" }] }),
        json!({
            "role": "system",
            "content": [{ "type": "text", "text": "line 1" }, { "type": "text", "text": "line 2" }],
            "sections": { "a": null, "c": "add" },
            "toolsRemoved": [{ "name": "read" }]
        }),
        json!({
            "role": "system",
            "toolsAdded": [{ "name": "write", "v": 2 }, { "name": "read", "v": 3 }]
        }),
    ];
    let history = History::from(entries.clone());
    let mut visits = 0;
    let (prompt, tools) = fold_system(history.systems().inspect(|_| visits += 1));
    assert_eq!(visits, 3);
    let text = prompt.render();
    assert_eq!(text, "base\n\nline 1\nline 2\n\nkeep\n\nadd");
    assert_eq!(
        tools,
        vec![
            json!({ "name": "write", "v": 2 }),
            json!({ "name": "read", "v": 3 })
        ]
    );
    assert_eq!(history.system_prompt_and_tools(), (text, tools));
    assert_eq!(
        history.system_prompt_and_tools(),
        (current_system_prompt(&entries), current_tools(&entries))
    );
    let message = current_system_message(&entries).unwrap();
    assert_eq!(message["timestamp"], 12);
    assert_eq!(message["sections"], json!({ "b": "keep", "c": "add" }));
    assert_eq!(message["content"], "base\n\nline 1\nline 2");
}

#[test]
fn comparing_tool_definitions_matches_their_public_wire_projection() {
    let tools = [
        json!({ "name": "echo", "description": "value", "parameters": { "type": "object" } }),
        json!({
            "name": "echo",
            "description": "value",
            "parameters": { "type": "object" },
            "prepare": true
        }),
        json!({
            "name": "echo",
            "description": "value",
            "parameters": { "type": "object" },
            "constrainedSampling": null
        }),
        json!({
            "name": "echo",
            "description": "value",
            "parameters": { "type": "object" },
            "constrainedSampling": false
        }),
        json!({ "name": "echo", "description": "value", "parameters": { "type": "string" } }),
        json!({ "name": "echo" }),
        json!({ "name": "echo", "description": null, "parameters": null }),
    ];
    for a in &tools {
        for b in &tools {
            assert_eq!(same_declaration(a, b), declaration(a) == declaration(b));
        }
    }
}
