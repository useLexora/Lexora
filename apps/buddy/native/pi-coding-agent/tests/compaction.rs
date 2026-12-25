//! Pi 1.10.0 packages/coding-agent/test. Exercise public projection, preparation
//! and summary calls without contacting a model or relying on filesystem state.
use futures::{StreamExt, stream};
use lexora_agent_core::{DeltaStreamFn, ProviderEvent, Request, callback};
use lexora_pi_coding_agent::{compaction::*, journal::project, retry::RetryPolicy};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

fn user(content: &str) -> Value {
    json!({"role": "user", "content": content})
}

fn reply(content: &str, n: u64) -> Value {
    json!({
        "role": "assistant",
        "content": [{"type": "text", "text": content}],
        "usage": {"totalTokens": n},
        "stopReason": "stop"
    })
}

fn msg(id: &str, message: Value) -> Value {
    json!({"id": id, "type": "message", "message": message})
}

fn edit(target: &str, replacement: Value) -> Value {
    json!({
        "type": "context_edit",
        "id": format!("edit-{target}"),
        "targetId": target,
        "replacement": replacement
    })
}

fn checkpoint(keep: &str) -> Value {
    json!({
        "type": "compaction",
        "summary": "First summary",
        "id": "checkpoint",
        "firstKeptEntryId": keep,
        "tokensBefore": 50001
    })
}

fn settings(keep: u64) -> CompactionSettings {
    CompactionSettings {
        keep_recent_tokens: keep,
        ..Default::default()
    }
}

fn plan(entries: &[Value], keep: u64) -> Option<Preparation> {
    prepare_compaction(&entries.iter().collect::<Vec<_>>(), settings(keep))
}

fn projected(entries: &[Value]) -> ContextUsageEstimate {
    estimate_projected_context_tokens(&entries.iter().collect::<Vec<_>>())
}

// compaction.test.ts — token math, usage, threshold, cut points.
#[test]
fn prefers_native_total_and_falls_back_to_components() {
    let mut usage = json!({
        "input": 100,
        "output": 50,
        "cacheRead": 20,
        "cacheWrite": 10,
        "totalTokens": 200
    });
    assert_eq!(calculate_context_tokens(&usage), 200);
    usage["totalTokens"] = 0.into();
    assert_eq!(calculate_context_tokens(&usage), 180);
}

#[test]
fn zero_components_and_missing_fields() {
    assert_eq!(
        calculate_context_tokens(&json!({"input": 0, "output": 0})),
        0
    );
}

#[test]
fn last_assistant_skips_aborted_and_error() {
    let old = msg("a", reply("first", 123));
    let mut last = msg("b", reply("second", 999));
    for reason in ["aborted", "error"] {
        last["message"]["stopReason"] = reason.into();
        assert_eq!(
            last_assistant_usage(&[&old, &last]),
            Some(&old["message"]["usage"])
        );
    }
}

#[test]
fn no_usage_if_only_users() {
    assert!(last_assistant_usage(&[&msg("a", user("hi"))]).is_none());
}

#[test]
fn last_nonzero_assistant_anchors_trailing_estimates() {
    let messages = [
        user("hello"),
        reply("a", 150),
        user("next"),
        reply("zero", 0),
    ];
    assert_eq!(
        estimate_context_tokens(&messages),
        ContextUsageEstimate {
            usage_tokens: 150,
            tokens: 152,
            trailing_tokens: 2,
            last_usage_index: Some(1)
        }
    );
}

#[test]
fn unreported_new_reply_does_not_replace_usage() {
    let old = msg("a", reply("first", 123));
    assert_eq!(
        last_assistant_usage(&[&old, &msg("b", reply("zero", 0))]),
        Some(&old["message"]["usage"])
    );
}

#[test]
fn excluded_bash_is_free() {
    let mut bash = json!({
        "role": "bashExecution",
        "command": "git diff",
        "output": "x".repeat(800),
        "excludeFromContext": true
    });
    assert_eq!(estimate_tokens(&bash), 0);
    bash["excludeFromContext"] = false.into();
    assert_eq!(estimate_tokens(&bash), 202);
}

#[test]
fn counts_utf16_images_and_tool_arguments() {
    assert_eq!(
        estimate_tokens(&json!({
            "role": "user",
            "content": [{"type": "text", "text": "🧭🧭a"}, {"type": "image"}]
        })),
        1202
    );
    assert_eq!(
        estimate_tokens(&json!({
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "💡"},
                {"type": "toolCall", "name": "foo", "arguments": {}}
            ]
        })),
        2
    );
}

#[test]
fn threshold_is_strict() {
    let s = CompactionSettings {
        reserve_tokens: 10000,
        ..Default::default()
    };
    assert!(should_compact(95000, 100000, s));
    assert!(!should_compact(90000, 100000, s));
}

#[test]
fn threshold_respects_disable() {
    assert!(!should_compact(
        95000,
        100000,
        CompactionSettings {
            enabled: false,
            ..Default::default()
        }
    ));
}

#[test]
fn cut_skips_metadata_without_visible_content() {
    let a = json!({"id": "a", "type": "custom", "customType": "data"});
    assert_eq!(find_cut_point(&project(&[&a]), 1), (0, None));
}

#[test]
fn no_compaction_when_everything_fits() {
    assert!(
        plan(
            &[msg("a", user("one")), msg("b", reply("two", 99999))],
            50000
        )
        .is_none()
    );
}

#[test]
fn assistant_cut_retains_the_turn_prefix_separately() {
    let p = plan(
        &[
            msg("a", user("first")),
            msg("b", reply("ok", 100)),
            msg("c", user("next")),
            msg("d", reply("end", 3000)),
        ],
        1,
    )
    .unwrap();
    assert!(p.is_split_turn());
    assert_eq!(p.first_kept_entry_id, "d");
    assert_eq!(p.turn_prefix_messages, [user("next")]);
    assert_eq!(p.messages_to_summarize.len(), 2);
    assert_eq!(p.tokens_before, 3000);
}

#[test]
fn visible_custom_message_counts_and_starts_turn() {
    let c = json!({"id": "c", "type": "custom_message", "content": "x".repeat(4000)});
    let items = [
        msg("a", user("hi")),
        msg("b", reply("hello", 0)),
        c,
        msg("d", reply("ok", 0)),
    ];
    let p = plan(&items, 1).unwrap();
    assert_eq!(p.first_kept_entry_id, "d");
    assert_eq!(p.turn_prefix_messages[0]["role"], "custom");
    let p = plan(&items, 2).unwrap();
    assert_eq!(p.first_kept_entry_id, "c");
    assert!(!p.is_split_turn());
}

#[test]
fn oversized_tool_result_never_separates_from_its_call() {
    let a = msg("a", user("old"));
    let b = msg("b", reply("ok", 0));
    let c = msg("c", user("read the large file"));
    let d = msg(
        "d",
        json!({
            "role": "assistant",
            "content": [{
                "type": "toolCall",
                "id": "call-1",
                "name": "read",
                "arguments": {"path": "big.txt"}
            }]
        }),
    );
    let e = msg(
        "e",
        json!({
            "role": "toolResult",
            "toolCallId": "call-1",
            "content": [{"type": "text", "text": "x".repeat(8000)}]
        }),
    );
    let p = prepare_compaction(&[&a, &b, &c, &d, &e], settings(1000)).unwrap();
    assert_eq!(p.first_kept_entry_id, "d");
    assert_eq!(
        p.messages_to_summarize,
        [a["message"].clone(), b["message"].clone()]
    );
    assert_eq!(p.turn_prefix_messages, [c["message"].clone()]);
}

#[test]
fn excludes_system_prompt_from_summary() {
    let s = msg("s", json!({"role": "system", "content": "prompt"}));
    let p = plan(
        &[
            s,
            msg("u", user("one long turn")),
            msg("a", reply("assistant suffix", 0)),
        ],
        1,
    )
    .unwrap();
    assert!(p.messages_to_summarize.is_empty());
    assert_eq!(p.turn_prefix_messages, [user("one long turn")]);
}

#[test]
fn skips_repeated_compaction_if_retained_tail_fits() {
    let mut entries = vec![
        msg("u", user("discard")),
        msg("k", user("keep")),
        checkpoint("k"),
    ];
    assert!(plan(&entries, 1).is_none());
    entries.push(msg("a", reply("short", 9000)));
    assert!(plan(&entries, 20000).is_none());
}

#[test]
fn second_summary_includes_moved_tail_but_not_discarded_text() {
    let p = plan(
        &[
            msg("u", user("discard")),
            msg("k", user("kept")),
            checkpoint("k"),
            msg("a", user("moved tail")),
            msg("b", user("x")),
        ],
        1,
    )
    .unwrap();
    assert_eq!(p.messages_to_summarize, [user("kept"), user("moved tail")]);
    assert_eq!(p.previous_summary.as_deref(), Some("First summary"));
}

// session-context-edit.test.ts and Buddy's hasUnknownPostCompactionUsage.
#[test]
fn edited_omission_invalidates_earlier_usage() {
    let mut entries = vec![
        msg("u", user(&"x".repeat(8000))),
        msg("a", reply("small answer", 10001)),
        edit("u", Value::Null),
    ];
    assert_eq!(projected(&entries).tokens, 3);
    entries.push(edit("a", Value::Null));
    assert_eq!(projected(&entries).tokens, 0);
}

#[test]
fn usage_captured_after_edit_is_valid() {
    let e = projected(&[
        msg("u", user("old")),
        edit("u", json!({"content": "new"})),
        msg("a", reply("ok", 4100)),
        msg("b", user("next")),
    ]);
    assert_eq!(
        (e.usage_tokens, e.trailing_tokens, e.tokens),
        (4100, 1, 4101)
    );
}

#[test]
fn checkpoint_invalidates_usage_even_when_assistant_retained() {
    let e = projected(&[
        msg("u", user("ask")),
        edit("u", json!({"content": "new input"})),
        msg("a", reply("ok", 50001)),
        checkpoint("u"),
    ]);
    assert_eq!(e.usage_tokens, 0);
    assert!(e.tokens < 100);
}

#[test]
fn edited_estimates_use_effective_system_and_tool_context() {
    let s = msg(
        "s",
        json!({
            "role": "system",
            "content": "system prompt ".repeat(3000),
            "toolsAdded": [{
                "name": "example",
                "description": "tool ".repeat(100),
                "parameters": {}
            }]
        }),
    );
    let e = projected(&[
        s,
        msg("u", user("ask")),
        msg("a", reply("done", 10)),
        edit("u", json!({"content": "ask"})),
    ]);
    assert!(e.tokens > 10600);
}

#[test]
fn boundary_replacement_does_not_hide_new_instruction() {
    let p = plan(
        &[
            msg("old", user("history")),
            msg("u", user("initial")),
            msg("a", reply("old answer", 0)),
            edit("u", json!({"content": "new instruction"})),
            edit("a", Value::Null),
        ],
        1,
    )
    .unwrap();
    assert_eq!(p.first_kept_entry_id, "u");
    assert_eq!(p.messages_to_summarize, [user("history")]);
}

#[test]
fn metadata_cannot_hide_pending_input() {
    let p = plan(
        &[
            msg("old", user("history")),
            json!({"type": "custom_message", "id": "new", "content": "unsent"}),
            json!({"type": "custom", "id": "meta"}),
        ],
        1,
    )
    .unwrap();
    assert_eq!(p.first_kept_entry_id, "new");
}

#[test]
fn omitted_custom_message_is_not_an_assistant_attempt() {
    assert!(
        plan(
            &[
                msg("a", user("unsent")),
                json!({"type": "custom_message", "id": "tmp", "content": "x"}),
                edit("tmp", Value::Null)
            ],
            1
        )
        .is_none()
    );
}

#[test]
fn omitted_assistant_with_metadata_allows_recovery() {
    let p = plan(
        &[
            msg("u", user("recovery")),
            msg("a", reply("failed", 0)),
            edit("a", Value::Null),
            json!({"type": "custom", "id": "meta"}),
        ],
        1,
    )
    .unwrap();
    assert_eq!(p.first_kept_entry_id, "a");
    assert_eq!(p.turn_prefix_messages, [user("recovery")]);
}

#[test]
fn preparation_uses_replacement_contents() {
    let p = plan(
        &[
            msg("first", user("omit")),
            msg("edit", user("old")),
            edit("first", Value::Null),
            edit("edit", json!({"content": "new"})),
            msg("tail", user("next")),
        ],
        1,
    )
    .unwrap();
    // Pi keeps the adjacent edits, so the replaced text becomes a split prefix.
    assert_eq!(p.first_kept_entry_id, "edit-first");
    assert!(p.messages_to_summarize.is_empty());
    assert_eq!(p.turn_prefix_messages, [user("new")]);
    assert_eq!(p.tokens_before, 2);
}

#[test]
fn omitted_messages_are_not_summarized() {
    let p = plan(
        &[
            msg("first", user("OMIT-ME")),
            msg("second", reply("old answer", 0)),
            edit("first", Value::Null),
            msg("keep", user("keep")),
            msg("suffix", reply("suffix", 0)),
        ],
        1,
    )
    .unwrap();
    assert_eq!(p.messages_to_summarize, [reply("old answer", 0)]);
    assert_eq!(p.turn_prefix_messages, [user("keep")]);
}

#[test]
fn post_checkpoint_usage_requires_a_successful_nonzero_reply() {
    let checkpoint = checkpoint("u");
    let mut a = msg("a", reply("x", 0));
    assert!(!has_unknown_post_compaction_usage(&[&a]));
    assert!(has_unknown_post_compaction_usage(&[&checkpoint, &a]));
    a["message"]["usage"]["totalTokens"] = 20.into();
    a["message"]["stopReason"] = "aborted".into();
    assert!(has_unknown_post_compaction_usage(&[&checkpoint, &a]));
    a["message"]["stopReason"] = "stop".into();
    assert!(!has_unknown_post_compaction_usage(&[&checkpoint, &a]));
}

// compaction-serialization.test.ts and compaction-nested-calls.test.ts.
fn tool(text: String) -> Value {
    json!({"role": "toolResult", "content": [{"type": "text", "text": text}]})
}

#[test]
fn tool_results_are_truncated_at_two_thousand_units() {
    let result = serialize_conversation(&[tool("x".repeat(5000))]);
    assert_eq!(
        result,
        format!(
            "[Tool result]: {}\n\n[... 3000 more characters truncated]",
            "x".repeat(2000)
        )
    );
}

#[test]
fn tool_excerpt_does_not_split_a_surrogate_pair() {
    let result = serialize_conversation(&[tool(format!("{}💡z", "x".repeat(1999)))]);
    assert!(!result.contains(['💡', '�']));
    assert!(result.ends_with("[... 2 more characters truncated]"));
}

#[test]
fn short_tool_results_are_not_truncated() {
    let result = serialize_conversation(&[tool("x".repeat(1500))]);
    assert_eq!(result, format!("[Tool result]: {}", "x".repeat(1500)));
}

#[test]
fn conversation_text_is_never_truncated() {
    let long = "y".repeat(5000);
    assert_eq!(
        serialize_conversation(&[user(&long), reply(&long, 0)]),
        format!("[User]: {long}\n\n[Assistant]: {long}")
    );
}

#[test]
fn thinking_is_not_sent_to_summary_model() {
    let msg = json!({
        "role": "assistant",
        "content": [
            {"type": "thinking", "thinking": "private"},
            {"type": "text", "text": "visible reply"},
            {"type": "toolCall", "id": "tc1", "name": "read", "arguments": {"path": "a.ts"}}
        ]
    });
    assert_eq!(
        serialize_conversation(&[msg]),
        "[Assistant]: visible reply\n\n[Assistant tool calls]: read(path=\"a.ts\")"
    );
}

#[test]
fn nested_calls_and_previous_files_are_merged_without_duplicates() {
    let mut prev = checkpoint("r");
    prev["details"] = json!({"readFiles": ["b.ts", "z.ts"], "modifiedFiles": ["c.ts"]});
    let mut r = tool(String::new());
    r["nestedCalls"] = json!({
        "calls": [
            {"name": "read", "arguments": {"path": "a.ts"}},
            {"name": "edit", "arguments": {"path": "b.ts"}},
            {"name": "write", "argumentsBytes": 40000}
        ]
    });
    let p = plan(&[msg("r", r), prev, msg("next", user("next"))], 1).unwrap();
    assert_eq!(
        json!(p.file_ops),
        json!({"readFiles": ["a.ts", "z.ts"], "modifiedFiles": ["b.ts", "c.ts"]})
    );
}

// compaction-summary-reasoning.test.ts and the transient-drop regression
// 6647-compaction-retries-transient-stream-drop.test.ts.
fn request() -> Request {
    Request {
        model: json!({
            "id": "summary-model",
            "provider": "test",
            "api": "anthropic-messages",
            "reasoning": true,
            "maxTokens": 8192
        }),
        options: json!({
            "apiKey": "test-key",
            "maxTokens": 42,
            "cacheRetention": "long",
            "reasoning": "medium"
        }),
        messages: Default::default(),
        signal: Default::default(),
        on_payload: None,
        on_response: None,
        on_provider_stream_event: None,
    }
}

fn preparation(split: bool) -> Preparation {
    let tail = if split {
        reply("next", 100)
    } else {
        user("next")
    };
    plan(&[msg("u", user("Summarize this.")), msg("tail", tail)], 1).unwrap()
}

fn summary() -> Value {
    let mut v = reply("## Goal\nTest summary", 20);
    v["usage"] = json!({
        "input": 10,
        "output": 10,
        "cacheRead": 0,
        "cacheWrite": 0,
        "totalTokens": 20,
        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}
    });
    v
}

fn fixture(replies: Vec<Value>) -> (DeltaStreamFn, Arc<Mutex<Vec<Request>>>) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let send = callback(move |req: Request| {
        let mut seen = captured.lock().unwrap();
        let item = replies[seen.len()].clone();
        seen.push(req);
        async move {
            let event = if matches!(item["stopReason"].as_str(), Some("aborted" | "error")) {
                ProviderEvent::Error { error: item }
            } else {
                ProviderEvent::Done { message: item }
            };
            Ok(stream::iter([event]).boxed())
        }
    });
    (send, requests)
}

fn policy() -> RetryPolicy {
    RetryPolicy {
        max_retries: Some(1),
        base_delay_ms: 0,
        max_delay_ms: 0,
    }
}

fn body(req: &Request) -> &str {
    req.messages.iter().nth(1).unwrap()["content"][0]["text"]
        .as_str()
        .unwrap()
}

#[tokio::test]
async fn reasoning_and_api_key_are_retained_without_turn_budget() {
    let (send, requests) = fixture(vec![summary()]);
    let result = compact(&preparation(false), request(), &send, None, &policy())
        .await
        .unwrap();
    let seen = requests.lock().unwrap();
    let opts = &seen[0].options;
    assert_eq!(opts["reasoning"], "medium");
    assert_eq!(opts["apiKey"], "test-key");
    assert!(opts.get("maxTokens").is_none());
    assert_eq!(result.summary, "## Goal\nTest summary");
    assert_eq!(result.usage, summary()["usage"]);
}

#[tokio::test]
async fn fresh_routes_never_write_to_prompt_cache() {
    let (send, requests) = fixture(vec![summary(), summary()]);
    for _ in 0..2 {
        compact(&preparation(false), request(), &send, None, &policy())
            .await
            .unwrap();
    }
    let seen = requests.lock().unwrap();
    assert!(seen.iter().all(|r| r.options["cacheRetention"] == "none"));
    assert_ne!(seen[0].options["sessionId"], seen[1].options["sessionId"]);
}

#[tokio::test]
async fn explicit_routing_and_tool_choice_are_preserved() {
    let mut req = request();
    req.options["sessionId"] = "route".into();
    req.options["toolChoice"] = "auto".into();
    let (send, requests) = fixture(vec![summary()]);
    compact(&preparation(false), req, &send, None, &policy())
        .await
        .unwrap();
    let seen = requests.lock().unwrap();
    assert_eq!(seen[0].options["sessionId"], "route");
    assert_eq!(seen[0].options["toolChoice"], "auto");
    assert_eq!(seen[0].options["cacheRetention"], "none");
}

#[tokio::test]
async fn split_keeps_prior_summary_without_empty_history_request() {
    let mut p = preparation(true);
    p.previous_summary = Some("previous checkpoint".into());
    let (send, requests) = fixture(vec![summary()]);
    let result = compact(&p, request(), &send, None, &policy())
        .await
        .unwrap();
    assert!(result.summary.starts_with("previous checkpoint\n\n---"));
    let seen = requests.lock().unwrap();
    assert_eq!(seen.len(), 1);
    let prompt = body(&seen[0]);
    assert!(prompt.contains("# Conversation\n[User]: Summarize this."));
    assert!(prompt.contains(
        "# Instructions\nThe messages above are earlier context from an ongoing conversation."
    ));
}

#[tokio::test]
async fn custom_focus_applies_to_split_prefix() {
    let (send, requests) = fixture(vec![summary()]);
    compact(
        &preparation(true),
        request(),
        &send,
        Some("keep migration decisions"),
        &policy(),
    )
    .await
    .unwrap();
    assert!(
        body(&requests.lock().unwrap()[0]).ends_with("Additional focus: keep migration decisions")
    );
}

#[tokio::test]
async fn previous_summary_and_file_details_are_not_lost() {
    let mut p = preparation(false);
    p.previous_summary = Some("initial".into());
    p.file_ops.read_files.insert("a.ts".into());
    p.file_ops.modified_files.insert("b.ts".into());
    let (send, requests) = fixture(vec![summary()]);
    let result = compact(&p, request(), &send, None, &policy())
        .await
        .unwrap();
    assert!(
        body(&requests.lock().unwrap()[0])
            .contains("<previous-summary>\ninitial\n</previous-summary>")
    );
    assert!(result.summary.ends_with(
        "<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>"
    ));
    assert_eq!(
        result.details,
        json!({"readFiles": ["a.ts"], "modifiedFiles": ["b.ts"]})
    );
}

#[tokio::test]
async fn tool_calls_cannot_be_committed_as_history_or_prefix() {
    for (split, label) in [
        (false, "Summarization"),
        (true, "Turn prefix summarization"),
    ] {
        let mut output = summary();
        output["stopReason"] = "toolUse".into();
        output["content"] = json!([{
            "type": "toolCall",
            "id": "1",
            "name": "read",
            "arguments": {}
        }]);
        let (send, _) = fixture(vec![output]);
        assert_eq!(
            compact(&preparation(split), request(), &send, None, &policy())
                .await
                .unwrap_err(),
            format!("{label} attempted to call a tool")
        );
    }
}

#[tokio::test]
async fn incomplete_history_and_split_prefix_are_rejected() {
    for split in [true, false] {
        let mut output = summary();
        output["stopReason"] = "length".into();
        let (send, _) = fixture(vec![output]);
        assert!(
            compact(&preparation(split), request(), &send, None, &policy())
                .await
                .unwrap_err()
                .contains("generation hit the token cap")
        );
    }
}

#[tokio::test]
async fn off_disables_reasoning() {
    let mut req = request();
    req.options["reasoning"] = "off".into();
    let (send, requests) = fixture(vec![summary()]);
    compact(&preparation(false), req, &send, None, &policy())
        .await
        .unwrap();
    assert!(
        requests.lock().unwrap()[0]
            .options
            .get("reasoning")
            .is_none()
    );
}

#[tokio::test]
async fn non_reasoning_models_never_receive_effort() {
    let mut req = request();
    req.model["reasoning"] = false.into();
    let (send, requests) = fixture(vec![summary()]);
    compact(&preparation(false), req, &send, None, &policy())
        .await
        .unwrap();
    assert!(
        requests.lock().unwrap()[0]
            .options
            .get("reasoning")
            .is_none()
    );
}

#[tokio::test]
async fn refusal_fallback_is_provider_metadata_only() {
    let mut req = request();
    req.model["compat"] =
        json!({"allowedFallbackModels": [{"provider": "anthropic", "model": "fallback"}]});
    let (send, requests) = fixture(vec![summary(), summary()]);
    for r in [req, request()] {
        compact(&preparation(false), r, &send, None, &policy())
            .await
            .unwrap();
    }
    let seen = requests.lock().unwrap();
    assert_eq!(
        seen[0].model["compat"]["allowedFallbackModels"][0]["model"],
        "fallback"
    );
    assert!(
        seen.iter()
            .all(|r| r.options.get("refusalFallbacks").is_none())
    );
}

#[tokio::test]
async fn combines_usage_and_optional_splits_without_double_counting() {
    let mut p = preparation(true);
    p.messages_to_summarize.push(user("old history"));
    let mut first = summary();
    first["usage"]["cacheWrite1h"] = 3.into();
    first["usage"]["cost"]["totalFromProvider"] = true.into();
    first["usage"]["cost"]["total"] = 0.125.into();
    let mut second = summary();
    second["usage"]["reasoning"] = 5.into();
    let (send, requests) = fixture(vec![first, second]);
    let result = compact(&p, request(), &send, None, &policy())
        .await
        .unwrap();
    let seen = requests.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert!(body(&seen[0]).starts_with("<conversation>\n[User]: old history"));
    assert!(body(&seen[1]).starts_with("# Conversation\n[User]: Summarize this."));
    assert_eq!(result.usage["input"], 20);
    assert_eq!(result.usage["totalTokens"], 40);
    assert_eq!(result.usage["cacheWrite1h"], 3);
    assert_eq!(result.usage["reasoning"], 5);
    assert_eq!(result.usage["cost"]["total"], 0.125);
    assert_eq!(result.usage["cost"]["totalFromProvider"], false);
}

fn failed(error: &str) -> Value {
    json!({"role": "assistant", "content": [], "stopReason": "error", "errorMessage": error})
}

#[tokio::test]
async fn stream_drop_retries_the_same_summary_with_the_same_route() {
    let (send, requests) = fixture(vec![failed("terminated"), summary()]);
    compact(&preparation(false), request(), &send, None, &policy())
        .await
        .unwrap();
    let seen = requests.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].options["sessionId"], seen[1].options["sessionId"]);
    assert_eq!(body(&seen[0]), body(&seen[1]));
}

#[tokio::test]
async fn quota_is_not_retried() {
    let (send, requests) = fixture(vec![failed("HTTP 429 insufficient_quota")]);
    let err = compact(&preparation(false), request(), &send, None, &policy())
        .await
        .unwrap_err();
    assert!(err.contains("insufficient_quota"));
    assert_eq!(requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn abort_interrupts_pending_summary() {
    let req = request();
    let token = req.signal.clone();
    let send: DeltaStreamFn = callback(|_: Request| async { std::future::pending().await });
    let plan = preparation(false);
    let policy = policy();
    let result = compact(&plan, req, &send, None, &policy);
    tokio::pin!(result);
    assert!(futures::poll!(&mut result).is_pending());
    token.cancel();
    assert_eq!(result.await.unwrap_err(), "Compaction cancelled");
}

#[tokio::test]
async fn empty_summary_is_not_a_checkpoint() {
    let (send, _) = fixture(vec![reply("  ", 1)]);
    assert!(
        compact(&preparation(false), request(), &send, None, &policy())
            .await
            .unwrap_err()
            .contains("empty summary")
    );
}

#[tokio::test]
async fn abort_interrupts_summary_backoff() {
    let req = request();
    let token = req.signal.clone();
    let (send, requests) = fixture(vec![failed("terminated")]);
    let plan = preparation(false);
    let retry = RetryPolicy {
        base_delay_ms: 60000,
        max_delay_ms: 60000,
        ..policy()
    };
    let result = compact(&plan, req, &send, None, &retry);
    tokio::pin!(result);
    assert!(futures::poll!(&mut result).is_pending());
    token.cancel();
    assert_eq!(result.await.unwrap_err(), "Compaction cancelled");
    assert_eq!(requests.lock().unwrap().len(), 1);
}

#[test]
fn append_only_estimate_ignores_metadata_and_counts_only_after_latest_usage() {
    let branch = [
        msg("u", user("old")),
        json!({"type": "model_change", "id": "m"}),
        msg("a", reply("assistant", 200)),
        json!({
            "type": "usage",
            "id": "usage",
            "kind": "cache_warm",
            "usage": {"totalTokens": 500000}
        }),
        msg("t", tool("x".repeat(8000))),
        msg("z", reply("zero", 0)),
    ];
    assert_eq!(
        projected(&branch),
        ContextUsageEstimate {
            tokens: 2201,
            usage_tokens: 200,
            trailing_tokens: 2001,
            last_usage_index: Some(1),
        }
    );
    let mut with_edit = branch.to_vec();
    with_edit.insert(1, edit("u", json!({"content": "old"})));
    assert_eq!(projected(&with_edit), projected(&branch));
}
