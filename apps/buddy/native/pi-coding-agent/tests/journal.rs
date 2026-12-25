//! Pi v1.10.0 packages/coding-agent/test/session-manager and
//! session-context-edit fixtures exercised through the public journal API.
use lexora_pi_coding_agent::journal::{
    ExternalChange, JournalError, SessionManager, build_session_context, convert_to_llm,
    latest_compaction,
};
use serde_json::{Value, json};
use std::fs;
use tempfile::tempdir;

fn session() -> SessionManager {
    SessionManager::in_memory("/project")
}

fn user(text: &str) -> Value {
    json!({"role": "user", "content": text, "timestamp": 1})
}

fn assistant(text: &str) -> Value {
    json!({
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "provider": "anthropic",
        "model": "claude-test",
        "usage": {"input": 1, "output": 1, "totalTokens": 2},
        "stopReason": "stop",
        "timestamp": 2
    })
}

fn messages(s: &SessionManager) -> Vec<Value> {
    s.build_context().unwrap().messages
}

fn input(s: &mut SessionManager, text: &str) -> String {
    s.append_message(user(text)).unwrap()
}

fn answer(s: &mut SessionManager, text: &str) -> String {
    s.append_message(assistant(text)).unwrap()
}

fn compact(s: &mut SessionManager, text: &str, id: Option<&str>) -> String {
    s.append_compaction(text, id, 1000, None, None).unwrap()
}

fn snapshot(s: &SessionManager) -> Vec<Value> {
    std::iter::once(s.header())
        .chain(s.entries())
        .cloned()
        .collect()
}

#[test]
fn snapshot_accepts_blank_lines_crlf_and_unterminated_final_record() {
    let mut original = session();
    input(&mut original, "青岚🧭");
    let text = snapshot(&original)
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\r\n \t\r\n");
    let parsed = SessionManager::from_jsonl_snapshot(text.as_bytes()).unwrap();
    assert_eq!(snapshot(&parsed), snapshot(&original));
    assert!(parsed.session_file().is_none());
}

#[test]
fn snapshot_rejects_legacy_headers_and_invalid_records_anywhere_in_tree() {
    let header = session().header().to_string();
    let root = json!({"type": "custom", "id": "root", "parentId": null});
    let child = json!({"type": "custom", "id": "child", "parentId": "root"});
    for invalid in [
        String::new(),
        root.to_string(),
        json!({"type": "session", "version": 2, "id": "old"}).to_string(),
        json!({"type": "session", "version": 3}).to_string(),
        format!("{header}\n{root}\n{{"),
        format!("{header}\n{root}\n{root}"),
        format!("{header}\n{child}\n{root}"),
        format!("{header}\nBAD\n{root}"),
    ] {
        assert!(SessionManager::from_jsonl_snapshot(invalid.as_bytes()).is_err());
    }
}

#[test]
fn snapshot_moves_selected_messages_and_excludes_newer_siblings() {
    let mut s = session();
    let root = input(&mut s, "first");
    s.append_model_change("provider", "model").unwrap();
    answer(&mut s, "selected");
    let leaf = s.append_custom_entry("checkpoint", Value::Null).unwrap();
    s.branch(&root).unwrap();
    answer(&mut s, "sibling");
    let content = s.entry(&root).unwrap()["message"]["content"]
        .as_str()
        .unwrap()
        .as_ptr();
    let result = s.into_branch_messages(&leaf).unwrap();
    assert_eq!(result, [user("first"), assistant("selected")]);
    assert_eq!(result[0]["content"].as_str().unwrap().as_ptr(), content);
}

#[test]
fn snapshot_rejects_unknown_leaf_even_with_a_current_branch() {
    let mut s = session();
    input(&mut s, "not selected");
    assert!(matches!(
        s.into_branch_messages("absent"),
        Err(JournalError::Missing(_))
    ));
}

#[test]
fn snapshot_applies_edits_only_on_the_selected_branch() {
    let mut s = session();
    let id = input(&mut s, "before");
    let edited = s.append_context_edit(&id, Some(json!("after"))).unwrap();
    s.branch(&id).unwrap();
    s.append_context_edit(&id, None).unwrap();
    assert_eq!(s.into_branch_messages(&edited).unwrap(), [user("after")]);
}

#[test]
fn snapshot_projects_compaction_and_custom_messages() {
    let mut s = session();
    input(&mut s, "discarded");
    let keep = input(&mut s, "retained");
    compact(&mut s, "summary", Some(&keep));
    let leaf = s
        .append_custom_message_entry("tool", json!("note"), true, None)
        .unwrap();
    let expected = messages(&s);
    assert_eq!(expected[0]["role"], "compactionSummary");
    assert_eq!(expected[1], user("retained"));
    assert_eq!(expected[2]["role"], "custom");
    assert_eq!(s.into_branch_messages(&leaf).unwrap(), expected);
}

// build-context.test.ts
#[test]
fn empty_context_has_no_model_and_thinking_is_off() {
    let s = session();
    let ctx = s.build_context().unwrap();
    assert!(ctx.messages.is_empty());
    assert_eq!(ctx.thinking_level, "off");
    assert_eq!(ctx.model, None);
    assert_eq!(s.leaf_id(), None);
    assert!(s.branch_entries().is_empty());
}

#[test]
fn user_and_assistant_conversation_preserves_order() {
    let mut s = session();
    input(&mut s, "hello");
    answer(&mut s, "hi");
    input(&mut s, "how are you");
    answer(&mut s, "great");
    assert_eq!(
        messages(&s),
        [
            user("hello"),
            assistant("hi"),
            user("how are you"),
            assistant("great")
        ]
    );
}

#[test]
fn settings_follow_the_last_model_and_thinking_changes() {
    let mut s = session();
    let a = s.append_model_change("openai", "gpt-4").unwrap();
    s.append_thinking_level_change("high").unwrap();
    assert_eq!(
        s.build_context().unwrap().model.unwrap()["modelId"],
        "gpt-4"
    );
    answer(&mut s, "hi");
    let ctx = s.build_context().unwrap();
    assert_eq!(
        ctx.model.unwrap(),
        json!({"provider": "anthropic", "modelId": "claude-test"})
    );
    assert_eq!(ctx.thinking_level, "high");
    assert_eq!(ctx.messages.len(), 1);
    s.branch(&a).unwrap();
    assert_eq!(s.build_context().unwrap().thinking_level, "off");
}

#[test]
fn newest_summary_precedes_kept_messages_and_following_turns() {
    let mut s = session();
    input(&mut s, "first");
    answer(&mut s, "response1");
    let keep = input(&mut s, "second");
    answer(&mut s, "response2");
    compact(&mut s, "Summary of first two turns", Some(&keep));
    input(&mut s, "third");
    answer(&mut s, "response3");
    let m = messages(&s);
    assert_eq!(m[0]["summary"], "Summary of first two turns");
    assert_eq!(
        m[1..],
        [
            user("second"),
            assistant("response2"),
            user("third"),
            assistant("response3")
        ]
    );
}

#[test]
fn compaction_can_retain_the_entire_conversation() {
    let mut s = session();
    let keep = input(&mut s, "first");
    answer(&mut s, "response");
    compact(&mut s, "Empty summary", Some(&keep));
    input(&mut s, "second");
    let m = messages(&s);
    assert_eq!(m[0]["role"], "compactionSummary");
    assert_eq!(
        m[1..],
        [user("first"), assistant("response"), user("second")]
    );
}

#[test]
fn projection_retains_custom_entries_but_does_not_send_them() {
    let mut s = session();
    input(&mut s, "first");
    s.append_custom_entry("old-state", json!({"hidden": true}))
        .unwrap();
    let kept = s
        .append_custom_entry("kept-card", json!({"title": "Kept"}))
        .unwrap();
    let u = input(&mut s, "second");
    let summary = compact(&mut s, "Summary", Some(&kept));
    let after = s
        .append_custom_entry("after-card", json!({"title": "After"}))
        .unwrap();
    let a = answer(&mut s, "response2");
    let entries = s.projection();
    assert_eq!(
        entries
            .iter()
            .map(|e| e.source_entry["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [summary, kept, u, after, a]
    );
    assert!(entries[1].messages.is_empty() && entries[3].messages.is_empty());
    assert_eq!(
        entries
            .into_iter()
            .flat_map(|e| e.messages)
            .collect::<Vec<_>>(),
        messages(&s)
    );
}

#[test]
fn compaction_preserves_settings_from_the_full_path() {
    let mut s = session();
    s.append_thinking_level_change("high").unwrap();
    answer(&mut s, "response1");
    let kept = input(&mut s, "second");
    compact(&mut s, "Summary", Some(&kept));
    let ctx = s.build_context().unwrap();
    assert_eq!(ctx.thinking_level, "high");
    assert_eq!(ctx.model.unwrap()["modelId"], "claude-test");
    assert_eq!(ctx.messages.len(), 2);
}

#[test]
fn long_post_compaction_projection_does_not_recurse() {
    // Reuse the invisible state payload to exercise the upstream 200k walk
    // without allocating 200k copies of the same extension metadata.
    let kept = json!({"type": "message", "id": "1", "message": user("first")});
    let summary = json!({
        "type": "compaction",
        "id": "2",
        "firstKeptEntryId": "1",
        "summary": "Summary"
    });
    let state = json!({"type": "custom", "customType": "bulk"});
    let last = json!({"type": "message", "id": "last", "message": user("last")});
    let mut path = vec![&kept, &summary];
    path.extend(std::iter::repeat_n(&state, 200_000));
    path.push(&last);
    let ctx = build_session_context(&path);
    assert_eq!(ctx.messages[1..], [user("first"), user("last")]);
}

#[test]
fn imported_branch_summary_is_ordered_and_has_its_source() {
    let s = SessionManager::from_entries(
        "/project",
        vec![
            json!({
                "type": "message",
                "message": user("request"),
                "id": "1",
                "parentId": null
            }),
            json!({
                "type": "branch_summary",
                "summary": "branch A",
                "id": "2",
                "parentId": "1",
                "fromId": "a",
                "timestamp": "2025-01-01T00:00:00Z"
            }),
            json!({
                "type": "message",
                "message": user("continue"),
                "id": "3",
                "parentId": "2"
            }),
        ],
    )
    .unwrap();
    let m = messages(&s);
    assert_eq!(
        m[1],
        json!({
            "role": "branchSummary",
            "summary": "branch A",
            "fromId": "a",
            "timestamp": 1735689600000_i64
        })
    );
    let llm = convert_to_llm(&m);
    assert!(
        llm[1]["content"][0]["text"]
            .as_str()
            .unwrap()
            .ends_with("<summary>\nbranch A</summary>")
    );
}

#[test]
fn switching_to_another_branch_excludes_compaction_and_settings() {
    let mut s = session();
    let root = input(&mut s, "start");
    s.append_thinking_level_change("high").unwrap();
    let a = input(&mut s, "A");
    let summary = compact(&mut s, "summary", Some(&a));
    s.branch(&root).unwrap();
    input(&mut s, "B");
    assert_eq!(messages(&s), [user("start"), user("B")]);
    assert_eq!(s.build_context().unwrap().thinking_level, "off");
    assert!(latest_compaction(&s.branch_entries()).is_none());
    s.branch(&summary).unwrap();
    assert_eq!(messages(&s)[1], user("A"));
    assert_eq!(s.build_context().unwrap().thinking_level, "high");
}

// tree-traversal.test.ts and save-entry.test.ts
#[test]
fn mixed_entries_advance_the_parent_chain() {
    let mut s = session();
    let a = input(&mut s, "start");
    let b = s.append_thinking_level_change("low").unwrap();
    let c = s.append_model_change("p", "m").unwrap();
    let d = compact(&mut s, "summary", Some(&a));
    let e = s
        .append_custom_entry("my_data", json!({"foo": "bar"}))
        .unwrap();
    assert_eq!(s.leaf_id(), Some(e.as_str()));
    assert_eq!(s.leaf_entry().unwrap()["data"]["foo"], "bar");
    assert_eq!(s.entry(&a).unwrap()["parentId"], Value::Null);
    for (id, parent) in [(&b, &a), (&c, &b), (&d, &c), (&e, &d)] {
        assert_eq!(&s.entry(id).unwrap()["parentId"], parent);
    }
    assert_eq!(s.branch_from(&c).unwrap().len(), 3);
    assert!(s.entry("absent").is_none());
}

#[test]
fn branches_are_persistent_and_unknown_cursors_fail_without_switching() {
    let mut s = session();
    let root = input(&mut s, "root");
    let mut branches = Vec::new();
    for n in 0..5 {
        s.branch(&root).unwrap();
        let leaf = input(&mut s, &n.to_string());
        assert_eq!(s.entry(&leaf).unwrap()["parentId"], root);
        branches.push(leaf);
    }
    assert_eq!(s.entries().len(), 6);
    assert!(s.branch("missing").is_err());
    assert_eq!(s.leaf_id(), Some(branches[4].as_str()));
    for (n, b) in branches.iter().enumerate() {
        s.branch(b).unwrap();
        assert_eq!(messages(&s), [user("root"), user(&n.to_string())]);
    }
}

#[test]
fn reset_leaf_starts_a_new_root_without_erasing_history() {
    let mut s = session();
    let old = input(&mut s, "old");
    s.reset_leaf();
    assert!(messages(&s).is_empty());
    let new = input(&mut s, "new");
    assert!(s.entry(&new).unwrap()["parentId"].is_null());
    assert_eq!(s.entry(&old).unwrap()["message"], user("old"));
}

#[test]
fn custom_state_is_hidden_but_mailbox_payload_is_visible() {
    let mut s = session();
    s.append_custom_entry("checkpoint", json!({"position": "before"}))
        .unwrap();
    let id = s
        .append_custom_message_entry(
            "mailbox",
            json!("ready"),
            false,
            Some(json!({"runId": "42"})),
        )
        .unwrap();
    let m = messages(&s);
    assert_eq!(m.len(), 1);
    assert_eq!(m[0]["details"]["runId"], "42");
    assert_eq!(m[0]["display"], false);
    assert_eq!(s.entry(&id).unwrap()["customType"], "mailbox");
    let llm = convert_to_llm(&m);
    assert_eq!(
        llm[0],
        json!({
            "role": "user",
            "content": [{"type": "text", "text": "ready"}],
            "timestamp": m[0]["timestamp"]
        })
    );
}

#[test]
fn usage_entries_do_not_count_as_prompts() {
    let mut s = session();
    input(&mut s, "question");
    s.append_usage("cache_warm", "a", "b", json!({"totalTokens": 43}))
        .unwrap();
    assert_eq!(s.leaf_entry().unwrap()["usage"]["totalTokens"], 43);
    assert_eq!(messages(&s), [user("question")]);
}

// session-context-edit.test.ts
#[test]
fn omit_changes_only_the_projection() {
    let mut s = session();
    input(&mut s, "request");
    let id = answer(&mut s, "partial");
    let edit = s.append_context_edit(&id, None).unwrap();
    assert_eq!(messages(&s), [user("request")]);
    assert_eq!(s.entry(&id).unwrap()["message"], assistant("partial"));
    assert_eq!(s.entry(&edit).unwrap()["replacement"], Value::Null);
    assert!(s.projection()[1].messages.is_empty());
}

#[test]
fn latest_content_edit_wins_without_altering_metadata() {
    let mut s = session();
    let id = answer(&mut s, "original");
    s.append_context_edit(&id, None).unwrap();
    s.append_context_edit(&id, Some(json!("corrected")))
        .unwrap();
    assert_eq!(messages(&s), [assistant("corrected")]);
    assert_eq!(s.entry(&id).unwrap()["message"], assistant("original"));
}

#[test]
fn assistant_and_tool_replacements_are_normalized_on_write() {
    for role in ["assistant", "toolResult"] {
        let mut s = session();
        let id = s
            .append_message(json!({"role": role, "content": [], "id": "keep"}))
            .unwrap();
        let edit = s.append_context_edit(&id, Some(json!("revised"))).unwrap();
        assert_eq!(
            s.entry(&edit).unwrap()["replacement"]["content"],
            json!([{"type": "text", "text": "revised"}])
        );
        assert_eq!(messages(&s)[0]["id"], "keep");
    }
}

#[test]
fn imported_string_replacements_are_normalized_on_projection() {
    let mut s = session();
    let id = answer(&mut s, "original");
    let mut records = snapshot(&s);
    records.push(json!({
        "type": "context_edit",
        "id": "edit",
        "parentId": id,
        "targetId": id,
        "replacement": {"content": "new"}
    }));
    let imported = SessionManager::from_entries("/project", records).unwrap();
    assert_eq!(messages(&imported), [assistant("new")]);
    assert_eq!(
        imported.leaf_entry().unwrap()["replacement"]["content"],
        "new"
    );
}

#[test]
fn edits_are_local_to_a_branch() {
    let mut s = session();
    let id = input(&mut s, "original");
    s.append_context_edit(&id, Some(json!("revised"))).unwrap();
    let a = input(&mut s, "A");
    s.branch(&id).unwrap();
    input(&mut s, "B");
    assert!(s.append_context_edit(&a, None).is_err());
    assert_eq!(messages(&s), [user("original"), user("B")]);
    s.branch(&a).unwrap();
    assert_eq!(messages(&s), [user("revised"), user("A")]);
}

#[test]
fn omitted_non_message_state_and_unsupported_replacements_are_rejected() {
    let mut s = session();
    let id = input(&mut s, "input");
    let sys = s
        .append_message(json!({"role": "system", "content": "keep me"}))
        .unwrap();
    let state = s.append_custom_entry("cursor", Value::Null).unwrap();
    assert!(s.append_context_edit(&sys, None).is_err());
    assert!(s.append_context_edit(&state, None).is_err());
    assert!(s.append_context_edit(&id, Some(json!({"bad": 1}))).is_err());
    assert_eq!(s.entries().len(), 3);
}

#[test]
fn retain_none_compaction_references_itself() {
    let mut s = session();
    input(&mut s, "historic");
    let id = compact(&mut s, "summary", None);
    assert_eq!(s.leaf_entry().unwrap()["firstKeptEntryId"], id);
    assert_eq!(messages(&s).len(), 1);
    let llm = convert_to_llm(&messages(&s));
    assert!(
        llm[0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .ends_with("<summary>\nsummary\n</summary>")
    );
}

#[test]
fn edits_after_compaction_apply_to_retained_messages() {
    let mut s = session();
    let id = input(&mut s, "kept");
    compact(&mut s, "summary", Some(&id));
    s.append_context_edit(&id, Some(json!("updated"))).unwrap();
    assert_eq!(messages(&s)[1], user("updated"));
}

#[test]
fn older_checkpoint_is_invisible_when_it_lies_inside_the_retained_range() {
    let mut s = session();
    let id = input(&mut s, "kept");
    let old = compact(&mut s, "older", Some(&id));
    answer(&mut s, "reply");
    let new = compact(&mut s, "newer", Some(&id));
    let p = s.projection();
    assert_eq!(p[0].source_entry["id"], new);
    assert_eq!(p[2].source_entry["id"], old);
    assert!(p[2].messages.is_empty());
    assert_eq!(messages(&s)[1..], [user("kept"), assistant("reply")]);
}

#[test]
fn subsequent_compactions_can_retain_nothing() {
    let mut s = session();
    input(&mut s, "a");
    compact(&mut s, "first", None);
    input(&mut s, "b");
    compact(&mut s, "second", None);
    assert_eq!(messages(&s).len(), 1);
    assert_eq!(messages(&s)[0]["summary"], "second");
}

#[test]
fn system_checkpoint_folds_prompt_sections_and_tool_changes_once() {
    let mut s = session();
    let keep = input(&mut s, "a");
    s.append_message(json!({
        "role": "system",
        "content": "base",
        "sections": {"env": "original", "obsolete": "gone"},
        "toolsAdded": [{"name": "read"}]
    }))
    .unwrap();
    s.append_message(json!({
        "role": "system",
        "content": "",
        "sections": {"env": "new", "obsolete": null},
        "toolsRemoved": [{"name": "read"}],
        "toolsAdded": [{"name": "write"}]
    }))
    .unwrap();
    compact(&mut s, "summary", Some(&keep));
    let m = messages(&s);
    assert_eq!(m.len(), 3);
    assert_eq!(m[0]["sections"], json!({"env": "new"}));
    assert_eq!(m[0]["toolsAdded"], json!([{"name": "write"}]));
    assert_eq!(m[0]["timestamp"], m[1]["timestamp"]);
    assert_eq!(m[1]["summary"], "summary");
    assert_eq!(m[2], user("a"));
}

// load-entries.test.ts, migration.test.ts
#[test]
fn snapshot_restores_the_stored_identity_entries_and_leaf() {
    let mut s = session();
    let a = input(&mut s, "request");
    let b = answer(&mut s, "reply");
    let mut c = SessionManager::from_entries("/other", snapshot(&s)).unwrap();
    assert_eq!(c.header(), s.header());
    assert_eq!(c.entries(), s.entries());
    assert_eq!(c.leaf_id(), Some(b.as_str()));
    let next = input(&mut c, "more");
    assert_eq!(c.entry(&next).unwrap()["parentId"], b);
    assert_ne!(next, a);
    assert_eq!(s.entries().len(), 2);
    assert!(c.session_file().is_none());
}

#[test]
fn imported_tree_preserves_siblings_and_branch_scoped_compaction() {
    let mut s = session();
    let root = input(&mut s, "root");
    let a = input(&mut s, "abandoned");
    s.branch(&root).unwrap();
    let b = input(&mut s, "kept");
    compact(&mut s, "summary", Some(&b));
    let c = SessionManager::from_entries("/project", snapshot(&s)).unwrap();
    assert_eq!(c.branch_from(&a).unwrap()[1]["message"], user("abandoned"));
    assert_eq!(messages(&c)[1], user("kept"));
    assert_eq!(c.branch_entries().len(), 3);
}

#[test]
fn headerless_records_get_uuid_v7_and_keep_existing_ids() {
    let data = json!({
        "type": "message",
        "id": "abc12345",
        "parentId": null,
        "message": {"role": "hookMessage", "content": "legacy"}
    });
    let s = SessionManager::from_entries("/project", vec![data.clone()]).unwrap();
    assert_eq!(s.entries(), [data]);
    assert_eq!(
        uuid::Uuid::parse_str(s.session_id())
            .unwrap()
            .get_version_num(),
        7
    );
    assert_eq!(s.cwd(), "/project");
}

#[test]
fn v1_import_builds_links_and_kept_ids_once() {
    let initial = vec![
        json!({"type": "session", "id": "old"}),
        json!({"type": "message", "message": user("a")}),
        json!({"type": "message", "message": user("b")}),
        json!({"type": "compaction", "summary": "a", "firstKeptEntryIndex": 2}),
    ];
    let s = SessionManager::from_entries("/project", initial).unwrap();
    assert!(s.entries()[0]["parentId"].is_null());
    assert_eq!(s.entries()[1]["parentId"], s.entries()[0]["id"]);
    assert_eq!(s.entries()[2]["firstKeptEntryId"], s.entries()[1]["id"]);
    let twice = SessionManager::from_entries("/other", snapshot(&s)).unwrap();
    assert_eq!(snapshot(&s), snapshot(&twice));
    assert_eq!(messages(&twice)[1], user("b"));
}

#[test]
fn v2_import_migrates_hook_message_to_custom() {
    let s = SessionManager::from_entries(
        "/project",
        vec![
            json!({"type": "session", "version": 2, "id": "old"}),
            json!({
                "type": "message",
                "id": "abc",
                "parentId": null,
                "message": {"role": "hookMessage", "content": "from a hook"}
            }),
        ],
    )
    .unwrap();
    assert_eq!(s.header()["version"], 3);
    assert_eq!(s.entries()[0]["id"], "abc");
    assert_eq!(messages(&s)[0]["role"], "custom");
}

#[test]
fn preview_migrates_legacy_records_in_memory_without_weakening_snapshot_checks() {
    let bytes = br#"{"type":"session","version":2,"id":"legacy"}
{"type":"message","id":"a","parentId":null,"message":{"role":"hookMessage","content":"saved"}}"#;
    let s = SessionManager::from_jsonl_preview("/project", bytes).unwrap();
    assert_eq!(s.cwd(), "/project");
    assert_eq!(s.session_id(), "legacy");
    assert!(s.session_file().is_none());
    assert_eq!(s.header()["version"], 3);
    assert_eq!(messages(&s)[0]["role"], "custom");
    assert!(SessionManager::from_jsonl_snapshot(bytes).is_err());
    assert!(SessionManager::from_jsonl_preview("/project", b"").is_err());
    assert!(
        SessionManager::from_jsonl_preview(
            "/project",
            br#"{"type":"custom","id":"a","parentId":null}"#
        )
        .is_err()
    );
}

#[test]
fn null_content_gets_a_role_appropriate_default_without_changing_storage() {
    let mut s = session();
    for role in ["system", "user", "assistant", "toolResult"] {
        s.append_message(json!({"role": role, "content": null}))
            .unwrap();
    }
    let projected = messages(&s);
    assert_eq!(projected[0]["content"], "");
    assert!(projected[1..].iter().all(|m| m["content"] == json!([])));
    assert!(
        s.entries()
            .iter()
            .all(|e| e["message"]["content"].is_null())
    );
}

// file-operations.test.ts and BuddyTreeStore.ts persistence boundaries.
#[test]
fn setup_waits_for_user_then_appends_without_rewriting() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("sessions/tree.jsonl");
    let mut s = SessionManager::create("/project", &path).unwrap();
    s.append_model_change("p", "m").unwrap();
    s.append_thinking_level_change("low").unwrap();
    s.append_message(json!({"role": "system", "content": "policy"}))
        .unwrap();
    assert!(!path.parent().unwrap().exists());
    input(&mut s, "hello");
    let before = fs::read(&path).unwrap();
    assert_eq!(SessionManager::open(&path).unwrap().entries(), s.entries());
    answer(&mut s, "hi");
    assert!(fs::read(&path).unwrap().starts_with(&before));
    assert_eq!(snapshot(&SessionManager::open(path).unwrap()), snapshot(&s));
}

#[test]
fn explicit_checkpoint_sync_flushes_root_without_a_prompt() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create("/project", &path).unwrap();
    let root = s
        .append_custom_entry(
            "lexora.conversation.root.v1",
            json!({"conversationId": "a", "threadId": "t"}),
        )
        .unwrap();
    s.sync().unwrap();
    let mut resumed = SessionManager::open(&path).unwrap();
    assert_eq!(resumed.leaf_id(), Some(root.as_str()));
    let c = resumed
        .append_custom_entry(
            "lexora.conversation.checkpoint.v1",
            json!({"runId": "r", "position": "before"}),
        )
        .unwrap();
    s.set_session_file(&path).unwrap();
    s.branch(&root).unwrap();
    assert_eq!(s.entry(&c).unwrap()["parentId"], root);
    assert_eq!(s.entry(&c).unwrap()["data"]["position"], "before");
}

#[test]
fn valid_last_line_is_terminated_before_next_append() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tree.jsonl");
    let mut s = session();
    input(&mut s, &"文".repeat(4096));
    let records = snapshot(&s)
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\r\n");
    fs::write(&path, &records).unwrap();
    let mut resumed = SessionManager::open(&path).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), format!("{records}\n"));
    answer(&mut resumed, "ok");
    assert_eq!(
        SessionManager::open(&path).unwrap().entries(),
        resumed.entries()
    );
}

#[test]
fn empty_file_is_initialized_once() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tree.jsonl");
    fs::write(&path, "").unwrap();
    let first = SessionManager::open(&path).unwrap();
    assert_eq!(
        first.header(),
        SessionManager::open(&path).unwrap().header()
    );
    assert!(first.entries().is_empty());
}

#[test]
fn invalid_files_are_preserved_and_never_repaired() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tree.jsonl");
    for broken in [
        "unrelated",
        r#"{"id":"a","type":"message"}"#,
        "{\"type\":\"session\",\"version\":3,\"id\":\"a\"}\n{",
        "  ",
    ] {
        fs::write(&path, broken).unwrap();
        assert!(SessionManager::open(&path).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), broken);
    }
}

#[test]
fn invalid_jump_duplicate_and_cycle_do_not_enter_the_tree() {
    let root = json!({"id": "r", "type": "custom", "parentId": null});
    for next in [
        root.clone(),
        json!({"id": "x", "type": "custom", "parentId": "x"}),
        json!({"id": "x", "type": "custom", "parentId": "unknown"}),
        json!({"id": "x", "type": "session", "parentId": "r"}),
    ] {
        assert!(SessionManager::from_entries("/project", vec![root.clone(), next]).is_err());
    }
}

#[test]
fn failed_create_does_not_advance_memory_or_replace_an_existing_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create("/project", &path).unwrap();
    let root = s.append_model_change("p", "m").unwrap();
    fs::write(&path, "occupied").unwrap();
    assert!(s.append_message(user("fail")).is_err());
    assert_eq!(s.leaf_id(), Some(root.as_str()));
    assert_eq!(s.entries().len(), 1);
    assert_eq!(fs::read_to_string(&path).unwrap(), "occupied");
}

#[test]
fn stale_writer_must_reload_before_appending() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tree.jsonl");
    let mut a = SessionManager::create("/project", &path).unwrap();
    let id = input(&mut a, "first");
    let mut b = SessionManager::open(&path).unwrap();
    let second = answer(&mut a, "reply");
    assert!(matches!(
        b.append_message(user("stale")),
        Err(JournalError::Stale)
    ));
    assert_eq!(b.leaf_id(), Some(id.as_str()));
    b.set_session_file(&path).unwrap();
    input(&mut b, "another");
    assert_eq!(b.leaf_entry().unwrap()["parentId"], second);
}

#[test]
fn compaction_usage_and_tool_results_survive_reload() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create("/project", &path).unwrap();
    input(&mut s, "run");
    let id = s
        .append_message(json!({
            "role": "toolResult",
            "content": [],
            "toolCallId": "t",
            "details": {"status": 0}
        }))
        .unwrap();
    s.append_compaction(
        "summary",
        Some(&id),
        18,
        Some(json!({"readFiles": ["a"]})),
        Some(json!({"input": 22})),
    )
    .unwrap();
    let restored = SessionManager::open(path).unwrap();
    assert_eq!(restored.leaf_entry().unwrap()["usage"]["input"], 22);
    assert_eq!(messages(&restored)[1]["details"]["status"], 0);
}

#[test]
fn historical_shell_commands_respect_exclusion_cancel_and_truncation() {
    let llm = convert_to_llm(&[
        json!({"role": "bashExecution", "command": "private", "excludeFromContext": true}),
        json!({
            "role": "bashExecution",
            "command": "echo test",
            "output": "test",
            "exitCode": 2,
            "cancelled": true,
            "truncated": true,
            "fullOutputPath": "out"
        }),
        json!({
            "role": "bashExecution",
            "command": "false",
            "exitCode": 1,
            "truncated": true,
            "fullOutputError": "full"
        }),
    ]);
    assert_eq!(llm.len(), 2);
    let text = llm[0]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("command cancelled") && !text.contains("exited"));
    assert!(text.ends_with("[Output truncated. Full output: out]"));
    assert!(llm[1]["content"][0]["text"].as_str().unwrap().ends_with(
        "Command exited with code 1\n\n[Output truncated. Could not save the full output: full]"
    ));
}

fn buddy_tree() -> Vec<Value> {
    let mut s = session();
    s.append_custom_entry("buddy.root", json!({"version": 1}))
        .unwrap();
    snapshot(&s)
}

#[test]
fn caller_supplied_identity_and_setup_wait_for_a_conversation() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("new/session.jsonl");
    let mut header = session().header().clone();
    header["parentSession"] = "old.jsonl".into();
    let mut s = SessionManager::create_with_header(&file, header.clone()).unwrap();
    s.append_draft(json!({"type": "model_change", "provider": "test", "modelId": "model"}))
        .unwrap();
    s.append_draft(json!({
        "type": "message",
        "message": {"role": "system", "content": "setup"}
    }))
    .unwrap();
    assert!(!file.parent().unwrap().exists());
    s.append_draft(json!({"type": "message", "message": user("prompt")}))
        .unwrap();
    let loaded = SessionManager::open_existing(&file).unwrap();
    assert_eq!(loaded.header(), &header);
    assert_eq!(loaded.entries(), s.entries());

    let second = dir.path().join("second.jsonl");
    let mut staged = SessionManager::create_with_entries(&second, buddy_tree()).unwrap();
    assert!(!second.exists());
    staged
        .append_draft(json!({"type": "message", "message": assistant("hello")}))
        .unwrap();
    assert_eq!(
        snapshot(&SessionManager::open_existing(&second).unwrap()),
        snapshot(&staged)
    );
}

#[test]
fn exclusive_tree_creation_checks_all_records_and_never_replaces_a_winner() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut bad = buddy_tree();
    bad[1]["parentId"] = "absent".into();
    assert!(SessionManager::create_exclusive(&file, bad).is_err());
    assert!(SessionManager::create_exclusive(&file, snapshot(&session())).is_err());
    assert!(!file.exists());
    let mut pending = SessionManager::create_with_entries(&file, buddy_tree()).unwrap();
    let winner = SessionManager::create_exclusive(&file, buddy_tree()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert!(
        matches!(SessionManager::create_exclusive(&file, buddy_tree()),
        Err(JournalError::Io(e)) if e.kind() == std::io::ErrorKind::AlreadyExists)
    );
    assert!(pending.append_message(user("collision")).is_err());
    assert_eq!(pending.entries().len(), 1);
    assert_eq!(
        snapshot(&SessionManager::open_existing(file).unwrap()),
        snapshot(&winner)
    );
}

#[test]
fn existing_tree_cannot_be_initialized_from_missing_empty_or_invalid_input() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    assert!(matches!(SessionManager::open_existing(&file),
        Err(JournalError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound));
    assert!(!file.exists());
    for text in [
        String::new(),
        " \n".into(),
        format!("{}\n{{", session().header()),
        json!({"type": "session", "version": 4, "id": "future"}).to_string(),
    ] {
        fs::write(&file, &text).unwrap();
        assert!(SessionManager::open_existing(&file).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
    }
    let text = session().header().to_string();
    fs::write(&file, &text).unwrap();
    SessionManager::open_existing(&file).unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), format!("{text}\n"));
}

#[test]
fn bound_v2_upgrade_keeps_identity_records_and_append_position() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let source = r#"{"type":"session","version":2,"id":"tree","cwd":"/project"}
{"type":"custom","id":"root","parentId":null,"customType":"buddy.root","data":{"key":"saved"}}
{"type":"message","id":"tip","parentId":"root","message":{"role":"hookMessage","content":"original"}}"#;
    fs::write(&file, source).unwrap();
    let mut s = SessionManager::open_existing(&file).unwrap();
    assert_eq!(s.session_id(), "tree");
    assert_eq!(s.header()["version"], 3);
    assert_eq!(s.session_file(), Some(file.as_path()));
    assert_eq!(s.leaf_id(), Some("tip"));
    assert_eq!(s.entries()[0]["data"]["key"], "saved");
    assert_eq!(s.entries()[1]["message"]["role"], "custom");
    assert_eq!(messages(&s)[0]["content"], "original");
    assert_eq!(
        snapshot(&SessionManager::open(&file).unwrap()),
        snapshot(&s)
    );
    input(&mut s, "resumed");
    assert_eq!(
        snapshot(&SessionManager::open_existing(&file).unwrap()),
        snapshot(&s)
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn corrupt_v2_upgrade_leaves_source_byte_for_byte_unchanged() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let source = r#"{"type":"session","version":2,"id":"tree","cwd":"/project"}
{"type":"custom","id":"root","parentId":null}"#;
    for tail in [
        "{",
        r#"{"type":"custom","id":"root","parentId":null}"#,
        r#"{"type":"custom","id":"tip","parentId":"lost"}"#,
    ] {
        let original = format!("{source}\n{tail}");
        fs::write(&file, &original).unwrap();
        assert!(SessionManager::open_existing(&file).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), original);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}

#[test]
fn drafted_entries_keep_extension_fields_and_take_identity_from_the_journal() {
    let mut s = session();
    let root = input(&mut s, "first");
    let usage = s
        .append_draft(json!({
            "type": "usage",
            "id": "external",
            "parentId": "orphan",
            "timestamp": "then",
            "kind": "compaction",
            "provider": "p",
            "model": "m",
            "usage": {"totalTokens": 10},
            "note": "hook"
        }))
        .unwrap();
    let entry = s.entry(&usage).unwrap();
    assert_ne!(usage, "external");
    assert_eq!(entry["id"], usage);
    assert_eq!(entry["parentId"], root);
    assert!(entry["timestamp"].as_str().unwrap().ends_with('Z'));
    assert_eq!(entry["note"], "hook");
    let boundary = s
        .append_draft(json!({
            "type": "compaction",
            "summary": "recap",
            "tokensBefore": 10,
            "systemMessage": {"role": "system", "content": "injected"},
            "fromHook": true,
            "details": {"checkpoint": 1}
        }))
        .unwrap();
    let entry = s.entry(&boundary).unwrap();
    assert_eq!(entry["firstKeptEntryId"], boundary);
    assert_eq!(entry["details"]["checkpoint"], 1);
    assert_eq!(entry["fromHook"], true);
    assert!(entry.get("systemMessage").is_none());
}

#[test]
fn label_and_title_changes_survive_branch_switches_and_explicit_clears() {
    let mut s = session();
    let target = input(&mut s, "turn");
    s.reset_leaf();
    let label = s
        .append_draft(json!({"type": "label", "targetId": target, "label": "bookmark"}))
        .unwrap();
    s.append_draft(json!({"type": "session_info", "name": "  First\r\n\nsecond\n"}))
        .unwrap();
    s.branch(&target).unwrap();
    assert_eq!(s.label(&target), Some("bookmark"));
    assert_eq!(s.label_entry(&target), s.entry(&label));
    assert_eq!(s.session_name(), Some("First second"));
    s.append_draft(json!({"type": "label", "targetId": target}))
        .unwrap();
    s.append_draft(json!({"type": "session_info", "name": "  "}))
        .unwrap();
    let restored = SessionManager::from_entries("", snapshot(&s)).unwrap();
    assert!(restored.label(&target).is_none());
    assert!(restored.label_entry(&target).is_none());
    assert!(restored.session_name().is_none());
}

#[test]
fn draft_validation_does_not_publish_bad_entries() {
    let mut s = session();
    let first = input(&mut s, "old branch");
    s.reset_leaf();
    let leaf = input(&mut s, "active");
    for draft in [
        Value::Null,
        json!({"type": "message"}),
        json!({"type": "message", "message": {"role": "compactionSummary"}}),
        json!({"type": "model_change", "provider": "x"}),
        json!({"type": "label", "targetId": "absent", "label": "x"}),
        json!({"type": "context_edit", "targetId": first, "replacement": null}),
        json!({"type": "context_edit", "targetId": leaf, "replacement": {"content": 2}}),
        json!({
            "type": "compaction",
            "firstKeptEntryId": first,
            "summary": "bad",
            "tokensBefore": 2
        }),
        json!({"type": "unknown"}),
    ] {
        assert!(s.append_draft(draft).is_err());
        assert_eq!(s.leaf_id(), Some(leaf.as_str()));
        assert_eq!(s.entries().len(), 2);
    }
}

#[test]
fn summary_switch_records_old_tip_and_keeps_it_on_write_failure() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create_exclusive(&file, buddy_tree()).unwrap();
    let root = s.leaf_id().unwrap().to_owned();
    let tip = input(&mut s, "old branch");
    let summary = s
        .branch_with_summary(Some(&root), json!({"summary": "recap", "fromHook": true}))
        .unwrap();
    assert_eq!(s.entry(&summary).unwrap()["fromId"], tip);
    assert_eq!(s.entry(&summary).unwrap()["parentId"], root);
    input(
        &mut SessionManager::open_existing(&file).unwrap(),
        "concurrent",
    );
    assert!(matches!(
        s.branch_with_summary(None, json!({"summary": "failed"})),
        Err(JournalError::Stale)
    ));
    assert_eq!(s.leaf_id(), Some(summary.as_str()));
    assert_eq!(s.entries().len(), 3);
}

fn legacy_entries(parent: &str) -> Vec<Value> {
    vec![
        json!({
            "type": "message",
            "id": "a",
            "parentId": parent,
            "timestamp": "old",
            "message": user("legacy")
        }),
        json!({
            "type": "label",
            "id": "b",
            "parentId": "a",
            "targetId": "a",
            "label": "imported"
        }),
    ]
}

#[test]
fn import_appends_exact_records_in_order_without_changing_active_tip() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create_exclusive(&file, buddy_tree()).unwrap();
    let root = s.leaf_id().unwrap().to_owned();
    let tip = input(&mut s, "current");
    let prefix = fs::read(&file).unwrap();
    let records = legacy_entries(&root);
    s.import_entries(records.clone()).unwrap();
    assert!(fs::read(&file).unwrap().starts_with(&prefix));
    assert_eq!(&s.entries()[2..], records);
    assert_eq!(s.leaf_id(), Some(tip.as_str()));
    assert_eq!(s.label("a"), Some("imported"));
    assert_eq!(s.branch_indices(Some("b")).unwrap(), [0, 2, 3]);
    let next = answer(&mut s, "continued");
    assert_eq!(s.entry_index(&next), Some(4));
    assert_eq!(s.branch_indices(None).unwrap(), [0, 1, 4]);
    assert_eq!(
        snapshot(&SessionManager::open_existing(&file).unwrap()),
        snapshot(&s)
    );
}

#[test]
fn failed_batch_import_publishes_neither_records_nor_labels() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create_exclusive(&file, buddy_tree()).unwrap();
    let root = s.leaf_id().unwrap().to_owned();
    let prefix = fs::read(&file).unwrap();
    for invalid in [
        json!({"id": "a", "type": "custom", "parentId": "b"}),
        json!({"id": root, "type": "custom", "parentId": "b"}),
        json!({"id": "c", "type": "custom", "parentId": "d"}),
        json!({
            "id": "c",
            "type": "context_edit",
            "targetId": "missing",
            "parentId": "a",
            "replacement": null
        }),
        json!({
            "id": "c",
            "type": "compaction",
            "firstKeptEntryId": "absent",
            "parentId": "a"
        }),
        json!({"id": "c", "type": "message", "parentId": "b"}),
    ] {
        let mut records = legacy_entries(&root);
        records.push(invalid);
        assert!(s.import_entries(records).is_err());
        assert_eq!(s.entries().len(), 1);
        assert_eq!(s.leaf_id(), Some(root.as_str()));
        assert!(s.label("a").is_none());
        assert_eq!(fs::read(&file).unwrap(), prefix);
    }
    input(&mut SessionManager::open_existing(&file).unwrap(), "writer");
    let concurrent = fs::read(&file).unwrap();
    assert!(matches!(
        s.import_entries(legacy_entries(&root)),
        Err(JournalError::Stale)
    ));
    assert_eq!(fs::read(&file).unwrap(), concurrent);
    assert_eq!(s.entries().len(), 1);
    assert!(s.entry("a").is_none());
    assert!(s.label("a").is_none());
}

#[test]
fn import_flushes_staged_setup_in_the_same_journal() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create_with_entries(&file, buddy_tree()).unwrap();
    let root = s.leaf_id().unwrap().to_owned();
    s.import_entries(vec![]).unwrap();
    assert!(!file.exists());
    s.import_entries(legacy_entries(&root)).unwrap();
    assert_eq!(
        snapshot(&SessionManager::open_existing(&file).unwrap()),
        snapshot(&s)
    );
}

#[test]
fn indexed_projection_reuses_plain_messages_and_matches_full_provenance() {
    let mut s = session();
    s.append_thinking_level_change("high").unwrap();
    s.append_model_change("test", "m").unwrap();
    let kept = input(&mut s, "kept");
    let hidden = input(&mut s, "omit");
    let edited = answer(&mut s, "old");
    compact(&mut s, "previous", Some(&kept));
    compact(&mut s, "current", Some(&kept));
    s.append_draft(json!({"type": "context_edit", "targetId": hidden, "replacement": null}))
        .unwrap();
    s.append_draft(json!({
        "type": "context_edit",
        "targetId": edited,
        "replacement": {"content": "new"}
    }))
    .unwrap();
    s.append_draft(json!({
        "type": "custom_message",
        "customType": "tool",
        "display": false,
        "content": "state"
    }))
    .unwrap();
    let leaf = s.leaf_id().unwrap().to_owned();
    s.branch_with_summary(Some(&leaf), json!({"summary": "another"}))
        .unwrap();
    let indexed = s.projection_indices();
    let context = s.build_context().unwrap();
    assert_eq!(indexed["thinkingLevel"], context.thinking_level);
    assert_eq!(indexed["model"], context.model.unwrap());
    let entries = indexed["entries"].as_array().unwrap();
    assert_eq!(entries[1], 2);
    assert_eq!(entries[2], json!({"index": 3, "messages": []}));
    let projected = s.projection();
    assert_eq!(entries.len(), projected.len());
    for (item, expected) in entries.iter().zip(projected) {
        let index = item.as_u64().or_else(|| item["index"].as_u64()).unwrap() as usize;
        let record = &s.entries()[index];
        assert_eq!(record, expected.source_entry);
        if let Some(messages) = item.get("messages") {
            assert_eq!(messages, &json!(expected.messages));
        } else if record["type"] == "message" {
            assert_eq!(expected.messages, [record["message"].clone()]);
        } else {
            assert!(expected.messages.is_empty());
        }
    }
}

#[test]
fn durable_append_flushes_staged_setup_and_publishes_only_committed_entries() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create_with_entries(&file, buddy_tree()).unwrap();
    let checkpoint = json!({
        "type": "custom",
        "customType": "lexora.conversation.checkpoint.v1",
        "data": {"position": "before"}
    });
    assert!(session().append_durable(checkpoint.clone()).is_err());
    assert!(!file.exists());
    let committed = s.append_durable(checkpoint.clone()).unwrap();
    assert_eq!(s.leaf_id(), Some(committed.as_str()));
    assert_eq!(
        snapshot(&SessionManager::open_existing(&file).unwrap()),
        snapshot(&s)
    );
    input(
        &mut SessionManager::open_existing(&file).unwrap(),
        "concurrent",
    );
    let winner = fs::read(&file).unwrap();
    assert!(matches!(
        s.append_durable(checkpoint),
        Err(JournalError::Stale)
    ));
    assert_eq!(s.leaf_id(), Some(committed.as_str()));
    assert_eq!(s.entries().len(), 2);
    assert_eq!(fs::read(&file).unwrap(), winner);
}

#[test]
#[cfg(unix)]
fn replacing_the_path_by_an_equally_sized_tree_invalidates_all_writes() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create_exclusive(&file, buddy_tree()).unwrap();
    let mut loaded = SessionManager::open_existing(&file).unwrap();
    let root = s.leaf_id().unwrap().to_owned();
    let other = dir.path().join("other.jsonl");
    SessionManager::create_exclusive(&other, buddy_tree()).unwrap();
    let replacement = fs::read(&other).unwrap();
    assert_eq!(replacement.len(), fs::read(&file).unwrap().len());
    fs::rename(other, &file).unwrap();
    assert!(matches!(s.sync(), Err(JournalError::Stale)));
    assert!(matches!(
        s.append_message(user("stale")),
        Err(JournalError::Stale)
    ));
    assert!(matches!(
        loaded.append_durable(json!({"type": "label", "targetId": root, "label": "stale"})),
        Err(JournalError::Stale)
    ));
    assert!(matches!(
        loaded.import_entries(legacy_entries(&root)),
        Err(JournalError::Stale)
    ));
    assert_eq!(s.leaf_id(), Some(root.as_str()));
    assert_eq!(loaded.leaf_id(), Some(root.as_str()));
    assert!(loaded.label(&root).is_none());
    assert_eq!(loaded.entries().len(), 1);
    assert_eq!(fs::read(&file).unwrap(), replacement);
}

#[test]
fn rejected_database_commit_does_not_publish_entries_labels_or_cursor() {
    let mut s = session();
    let root = input(&mut s, "before");
    let make_label = || {
        ExternalChange::Append(json!({
            "type": "label",
            "targetId": root,
            "label": "chosen"
        }))
    };
    let rejected = s.stage_external(make_label()).unwrap();
    assert_eq!(rejected.expected_count(), 1);
    assert_eq!(rejected.entries()[0]["parentId"], root);
    let id = rejected.entries()[0]["id"].as_str().unwrap().to_owned();
    drop(rejected);
    assert!(s.entry(&id).is_none());
    assert_eq!(s.label(&root), None);
    assert_eq!(s.leaf_id(), Some(root.as_str()));
    let accepted = s.stage_external(make_label()).unwrap();
    assert_eq!(accepted.expected_count(), 1);
    let stored = accepted.entries()[0].clone();
    accepted.commit();
    assert_eq!(s.label(&root), Some("chosen"));
    assert_eq!(s.leaf_entry(), Some(&stored));
    assert_eq!(s.entries().len(), 2);
}

#[test]
fn database_summary_can_change_branch_only_after_commit() {
    let mut s = session();
    let root = input(&mut s, "before");
    let tip = answer(&mut s, "newer");
    let summarize = || ExternalChange::Summary {
        parent: Some(root.as_str()),
        draft: json!({"summary": "selected", "fromId": "spoofed", "parentId": "spoofed"}),
    };
    drop(s.stage_external(summarize()).unwrap());
    assert_eq!(s.leaf_id(), Some(tip.as_str()));
    let staged = s.stage_external(summarize()).unwrap();
    assert_eq!(staged.entries()[0]["fromId"], tip);
    assert_eq!(staged.entries()[0]["parentId"], root);
    staged.commit();
    assert_eq!(s.entries().len(), 3);
    assert_eq!(s.branch_entries().len(), 2);
    assert_eq!(s.leaf_entry().unwrap()["type"], "branch_summary");
}

#[test]
fn database_import_validates_the_entire_batch_and_preserves_selection() {
    let mut s = session();
    let root = input(&mut s, "committed");
    let first = json!({
        "type": "message",
        "message": user("child"),
        "id": "a",
        "parentId": root
    });
    let second = json!({
        "type": "label",
        "id": "b",
        "parentId": "a",
        "targetId": "a",
        "label": "imported"
    });
    let invalid = json!({
        "type": "label",
        "id": "c",
        "parentId": "b",
        "targetId": "missing",
        "label": "invalid"
    });
    let records = vec![first.clone(), second.clone()];
    assert!(
        s.stage_external(ExternalChange::Import(vec![first, second, invalid]))
            .is_err()
    );
    assert_eq!(s.entries().len(), 1);
    let batch = || ExternalChange::Import(records.clone());
    drop(s.stage_external(batch()).unwrap());
    assert_eq!(s.entries().len(), 1);
    let staged = s.stage_external(batch()).unwrap();
    assert_eq!(staged.expected_count(), 1);
    assert_eq!(staged.entries(), records);
    staged.commit();
    assert_eq!(s.leaf_id(), Some(root.as_str()));
    assert_eq!(s.label("a"), Some("imported"));
    assert_eq!(s.entries()[1..], records);
    assert!(s.stage_external(batch()).is_err());
}

#[test]
fn only_one_persistence_backend_can_own_a_journal() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("tree.jsonl");
    let mut s = SessionManager::create_exclusive(&file, buddy_tree()).unwrap();
    let bytes = fs::read(&file).unwrap();
    assert!(
        s.stage_external(ExternalChange::Append(
            json!({"type": "message", "message": user("new")})
        ))
        .is_err()
    );
    assert!(
        s.stage_external(ExternalChange::AppendBatch(vec![
            json!({"type": "message", "message": user("new")})
        ]))
        .is_err()
    );
    assert_eq!(fs::read(&file).unwrap(), bytes);
    assert_eq!(s.entries().len(), 1);
}

#[test]
fn database_batch_chains_from_the_selected_leaf_and_restores_the_same_projection() {
    let mut s = session();
    let root = input(&mut s, "root");
    let sibling = answer(&mut s, "sibling");
    s.branch(&root).unwrap();
    let staged = s
        .stage_external(ExternalChange::AppendBatch(vec![
            json!({
                "type": "model_change",
                "provider": "fixture",
                "modelId": "next",
                "id": root,
                "parentId": sibling,
                "timestamp": "forged"
            }),
            json!({"type": "thinking_level_change", "thinkingLevel": "high"}),
            json!({"type": "custom", "customType": "state", "data": {"flag": true}}),
            json!({
                "type": "custom_message",
                "customType": "note",
                "content": "🧭",
                "display": false
            }),
            json!({"type": "message", "message": user("new")}),
            json!({
                "type": "usage",
                "kind": "chat",
                "provider": "fixture",
                "model": "next",
                "usage": {"input": 42},
                "note": "audit"
            }),
        ]))
        .unwrap();
    assert_eq!(staged.expected_count(), 2);
    let rows = staged.entries().to_vec();
    assert_eq!(rows.len(), 6);
    assert_eq!(rows[0]["parentId"], root);
    assert_ne!(rows[0]["timestamp"], "forged");
    for pair in rows.windows(2) {
        assert_eq!(pair[1]["parentId"], pair[0]["id"]);
    }
    staged.commit();
    for (index, row) in rows.iter().enumerate() {
        assert_eq!(s.entry_index(row["id"].as_str().unwrap()), Some(index + 2));
    }
    assert_eq!(s.leaf_entry(), rows.last());
    assert_eq!(s.leaf_entry().unwrap()["note"], "audit");
    assert_eq!(s.branch_indices(None).unwrap(), [0, 2, 3, 4, 5, 6, 7]);
    let context = s.build_context().unwrap();
    assert_eq!(context.model.unwrap()["modelId"], "next");
    assert_eq!(context.thinking_level, "high");
    assert_eq!(context.messages.last(), Some(&user("new")));
    let restored = SessionManager::from_entries("/project", snapshot(&s)).unwrap();
    assert_eq!(
        restored.build_context().unwrap(),
        s.build_context().unwrap()
    );
    assert_eq!(restored.leaf_id(), s.leaf_id());
}

#[test]
fn database_batch_discards_every_staged_id_when_persistence_fails() {
    let mut s = session();
    let root = input(&mut s, "original");
    let before = snapshot(&s);
    let drafts = || {
        ExternalChange::AppendBatch(vec![
            json!({"type": "message", "message": user("input")}),
            json!({"type": "message", "message": assistant("output")}),
        ])
    };
    let failed = s.stage_external(drafts()).unwrap();
    let discarded = failed.entries().to_vec();
    drop(failed);
    for entry in &discarded {
        assert!(s.entry(entry["id"].as_str().unwrap()).is_none());
    }
    assert_eq!(s.leaf_id(), Some(root.as_str()));
    assert_eq!(snapshot(&s), before);
    let retry = s.stage_external(drafts()).unwrap();
    assert_eq!(retry.expected_count(), 1);
    assert_eq!(retry.entries()[0]["parentId"], root);
    retry.commit();
    assert_eq!(s.branch_entries().len(), 3);
    assert_eq!(
        messages(&s),
        [user("original"), user("input"), assistant("output")]
    );
}

#[test]
fn database_batch_rejects_invalid_or_context_dependent_drafts_atomically() {
    let mut s = session();
    let root = input(&mut s, "before");
    let before = snapshot(&s);
    for last in [
        json!({"type": "message", "message": {"role": "forged"}}),
        json!({"type": "model_change", "provider": "fixture"}),
        json!({"type": "thinking_level_change", "thinkingLevel": false}),
        json!({"type": "usage", "kind": "chat", "provider": "fixture", "model": "test"}),
        json!({"type": "custom"}),
        json!({"type": "custom_message", "customType": "note", "display": true}),
        json!({"type": "label", "targetId": root, "label": "rejected"}),
        json!({"type": "compaction", "summary": "ignored", "tokensBefore": 1}),
        json!({"type": "branch_summary", "summary": "ignored", "fromId": root}),
        json!({"type": "context_edit", "targetId": root, "replacement": null}),
        json!({"type": "session_info", "name": "ignored"}),
        Value::Null,
    ] {
        assert!(
            s.stage_external(ExternalChange::AppendBatch(vec![
                json!({"type": "message", "message": user("draft")}),
                last,
            ]))
            .is_err()
        );
        assert_eq!(snapshot(&s), before);
        assert_eq!(s.leaf_id(), Some(root.as_str()));
        assert_eq!(s.label(&root), None);
    }
}

#[test]
fn empty_database_batch_preserves_the_cursor_and_reset_starts_a_new_root() {
    let mut s = session();
    let root = input(&mut s, "root");
    answer(&mut s, "sibling");
    s.branch(&root).unwrap();
    s.stage_external(ExternalChange::AppendBatch(vec![]))
        .unwrap()
        .commit();
    assert_eq!(s.leaf_id(), Some(root.as_str()));
    s.reset_leaf();
    let staged = s
        .stage_external(ExternalChange::AppendBatch(vec![
            json!({"type": "message", "message": user("new root"), "parentId": root}),
        ]))
        .unwrap();
    assert_eq!(staged.entries()[0]["parentId"], Value::Null);
    staged.commit();
    assert_eq!(s.branch_indices(None).unwrap(), [2]);
}

// Reconstruct the host view from a delta and compare it with the independent
// reference projection over raw root-to-leaf entries, including provenance.
fn verify_delta(s: &SessionManager, previous: &Value, expect_reuse: bool) -> Value {
    let leaf = previous["leaf"].as_u64().map(|i| i as usize);
    let mut view = s.projection_since(leaf);
    let expected_leaf = s.leaf_id().and_then(|id| s.entry_index(id));
    assert_eq!(view["leaf"], json!(expected_leaf));
    if expect_reuse {
        assert!(leaf.is_some());
        assert_eq!(view["base"], previous["leaf"]);
        let mut prefix = previous["entries"].as_array().unwrap().clone();
        prefix.append(view["entries"].as_array_mut().unwrap());
        view["entries"] = Value::Array(prefix);
    } else {
        assert!(view["base"].is_null());
    }
    let context = build_session_context(&s.branch_entries());
    assert_eq!(s.build_context().unwrap(), context);
    assert_eq!(s.projected_messages(), context.messages);
    assert_eq!(view["model"], json!(context.model));
    assert_eq!(view["thinkingLevel"], context.thinking_level);
    let plan = view["entries"].as_array().unwrap();
    let reference = s.projection();
    assert_eq!(plan.len(), reference.len());
    for (offset, projected) in plan.iter().zip(reference) {
        let index = offset
            .as_u64()
            .or_else(|| offset["index"].as_u64())
            .unwrap() as usize;
        let record = &s.entries()[index];
        assert_eq!(projected.source_entry, record);
        if let Some(messages) = offset.get("messages") {
            assert_eq!(messages, &json!(projected.messages));
        } else if record["type"] == "message" {
            assert_eq!(projected.messages, [record["message"].clone()]);
        } else {
            assert!(projected.messages.is_empty());
        }
    }
    view
}

#[test]
fn incremental_projection_emits_only_new_offsets_after_a_long_history() {
    let mut s = session();
    for _ in 0..256 {
        input(&mut s, "user");
        answer(&mut s, "assistant");
    }
    let before = verify_delta(&s, &Value::Null, false);
    let batch = s
        .stage_external(ExternalChange::AppendBatch(vec![
            json!({"type": "thinking_level_change", "thinkingLevel": "high"}),
            json!({"type": "model_change", "provider": "new", "modelId": "selected"}),
            json!({"type": "message", "message": user("question")}),
            json!({
                "type": "custom_message",
                "customType": "note",
                "content": "content",
                "display": false
            }),
        ]))
        .unwrap();
    batch.commit();
    let tail = s.projection_since(Some(511));
    assert_eq!(tail["entries"].as_array().unwrap().len(), 4);
    assert_eq!(tail["entries"][0], 512);
    assert_eq!(tail["entries"][3]["index"], 515);
    assert_eq!(
        s.ancestor_suffix(None, Some(511)),
        json!({"base": 511, "leaf": 515, "indices": [512, 513, 514, 515]})
    );
    let after = verify_delta(&s, &before, true);
    assert_eq!(s.projection_since(Some(515))["entries"], json!([]));
    verify_delta(&s, &after, true);
}

#[test]
fn projections_reselect_at_edits_and_compactions_then_resume_incrementally() {
    let mut s = session();
    s.append_message(json!({"role": "system", "content": "instructions"}))
        .unwrap();
    let keep = input(&mut s, "first");
    let target = answer(&mut s, "original");
    let initial = verify_delta(&s, &Value::Null, false);
    s.append_context_edit(&target, Some(json!("changed")))
        .unwrap();
    let edited = verify_delta(&s, &initial, false);
    s.append_message(json!({"role": "user"})).unwrap();
    let appended = verify_delta(&s, &edited, true);
    compact(&mut s, "summary", Some(&keep));
    let compacted = verify_delta(&s, &appended, false);
    s.append_thinking_level_change("minimal").unwrap();
    let changed = verify_delta(&s, &compacted, true);
    s.append_context_edit(&target, None).unwrap();
    let omitted = verify_delta(&s, &changed, false);
    compact(&mut s, "second", Some(&keep));
    let second = verify_delta(&s, &omitted, false);
    answer(&mut s, "next");
    verify_delta(&s, &second, true);
}

#[test]
fn projected_settings_and_ancestry_follow_the_selected_parent_not_storage_order() {
    let mut s = session();
    let root = s.append_thinking_level_change("low").unwrap();
    let prefix = verify_delta(&s, &Value::Null, false);
    let assistant = answer(&mut s, "first branch");
    let first = verify_delta(&s, &prefix, true);
    s.branch(&root).unwrap();
    s.append_model_change("second", "alternate").unwrap();
    let second = verify_delta(&s, &first, false);
    assert_eq!(
        s.ancestor_suffix(None, Some(1)),
        json!({"base": null, "leaf": 2, "indices": [0, 2]})
    );
    assert_eq!(
        s.ancestor_suffix(Some(&assistant), Some(0)),
        json!({"base": 0, "leaf": 1, "indices": [1]})
    );
    assert_eq!(
        s.ancestor_suffix(Some("absent"), Some(0)),
        json!({"base": null, "leaf": null, "indices": []})
    );
    s.branch_with_summary(Some(&assistant), json!({"summary": "merge"}))
        .unwrap();
    let merged = verify_delta(&s, &second, false);
    verify_delta(&s, &first, true);
    s.reset_leaf();
    let empty = verify_delta(&s, &merged, false);
    assert_eq!(
        s.ancestor_suffix(None, Some(3)),
        json!({"base": null, "leaf": null, "indices": []})
    );
    input(&mut s, "fresh");
    verify_delta(&s, &empty, false);
    assert_eq!(s.projection_since(Some(usize::MAX))["base"], Value::Null);
}

#[test]
fn rejected_batches_and_imported_siblings_cannot_advance_projection_offsets() {
    let mut s = session();
    let root = input(&mut s, "keep");
    let initial = verify_delta(&s, &Value::Null, false);
    drop(
        s.stage_external(ExternalChange::AppendBatch(vec![
            json!({"type": "message", "message": assistant("lost")}),
            json!({"type": "thinking_level_change", "thinkingLevel": "high"}),
        ]))
        .unwrap(),
    );
    verify_delta(&s, &initial, true);
    let side = json!({
        "type": "model_change",
        "provider": "other",
        "modelId": "x",
        "parentId": root,
        "id": "sibling"
    });
    s.stage_external(ExternalChange::Import(vec![side]))
        .unwrap()
        .commit();
    verify_delta(&s, &initial, true);
    input(&mut s, "keep too");
    let current = verify_delta(&s, &initial, true);
    assert_eq!(s.projection_since(Some(0))["entries"], json!([2]));
    assert_eq!(
        s.ancestor_suffix(None, Some(0)),
        json!({"base": 0, "leaf": 2, "indices": [2]})
    );
    let mut reopened = SessionManager::from_entries("/project", snapshot(&s)).unwrap();
    verify_delta(&reopened, &Value::Null, false);
    reopened.branch("sibling").unwrap();
    verify_delta(&reopened, &current, false);
}

#[test]
fn legacy_forward_edits_do_not_reuse_an_unresolved_prefix() {
    let mut s = SessionManager::from_entries(
        "/project",
        vec![
            json!({
                "type": "context_edit",
                "id": "early",
                "parentId": null,
                "targetId": "future",
                "replacement": null
            }),
            json!({
                "type": "message",
                "id": "future",
                "parentId": "early",
                "message": user("removed")
            }),
        ],
    )
    .unwrap();
    s.branch("early").unwrap();
    let prefix = verify_delta(&s, &Value::Null, false);
    s.branch("future").unwrap();
    verify_delta(&s, &prefix, false);
    assert!(s.projected_messages().is_empty());
}

#[test]
fn global_metadata_index_excludes_rendered_messages_and_uncommitted_drafts() {
    let mut s = session();
    assert!(!s.has_messages());
    let root = s.append_custom_entry("state", json!(1)).unwrap();
    s.append_custom_message_entry("state", json!("display"), true, None)
        .unwrap();
    s.append_custom_entry("other", Value::Null).unwrap();
    assert_eq!(s.custom_indices("state"), [0]);
    assert!(!s.has_messages());
    drop(
        s.stage_external(ExternalChange::AppendBatch(vec![
            json!({"type": "custom", "customType": "state"}),
            json!({"type": "message", "message": user("not committed")}),
        ]))
        .unwrap(),
    );
    assert_eq!(s.custom_indices("state"), [0]);
    assert!(!s.has_messages());
    s.append_custom_entry("state", json!(2)).unwrap();
    input(&mut s, "other branch");
    s.branch(&root).unwrap();
    assert!(s.has_messages());
    assert_eq!(s.custom_indices("state"), [0, 3]);
    assert_eq!(s.custom_indices("other"), [2]);
    assert!(s.custom_indices("absent").is_empty());
}

#[test]
fn legacy_edit_of_compaction_cannot_hide_the_checkpoint_from_an_indexed_view() {
    let mut s = session();
    input(&mut s, "previous");
    let checkpoint = compact(&mut s, "protected", None);
    let mut records = snapshot(&s);
    records.push(json!({
        "type": "context_edit",
        "id": "omit",
        "parentId": checkpoint,
        "targetId": checkpoint,
        "replacement": null
    }));
    let loaded = SessionManager::from_entries("/project", records).unwrap();
    let projected = verify_delta(&loaded, &Value::Null, false);
    assert_eq!(
        projected["entries"][0]["messages"][0]["summary"],
        "protected"
    );
}
