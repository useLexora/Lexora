//! Pi 1.10.0 tools.test.ts adapted to host-supplied Buddy operations.
//! No test needs a real shell, an active lease, or a model key.
use async_trait::async_trait;
use futures::{
    StreamExt,
    stream::{self, BoxStream},
};
use lexora_agent_core::{Invocation, Tool};
use lexora_pi_coding_agent::tools::*;
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

fn invocation(args: Value) -> Invocation {
    Invocation {
        id: "run".into(),
        args,
        signal: Default::default(),
        update: Arc::new(|_| {}),
    }
}

async fn run(tool: &Tool, args: Value) -> Result<Value, String> {
    (tool.execute)(invocation(args)).await
}

fn output(v: &Value) -> &str {
    v["content"][0]["text"].as_str().unwrap()
}

// truncate-surrogates.test.ts, tools.test.ts (truncation)
#[test]
fn trailing_newline_does_not_add_a_line() {
    for f in [truncate_head, truncate_tail] {
        let r = f("a\nb\n", 2, 4);
        assert_eq!((r.total_lines, r.output_lines, r.content), (2, 2, "a\nb\n"));
        assert!(!r.truncated);
    }
}

#[test]
fn retain_complete_lines_at_either_end() {
    let head = truncate_head("a\nb\nc\n", 2, 100);
    let tail = truncate_tail("a\nb\nc\n", 2, 100);
    assert_eq!((head.content, tail.content), ("a\nb", "b\nc"));
    assert_eq!(head.truncated_by, Some(Bound::Lines));
    assert_eq!(tail.output_bytes, 3);
}

#[test]
fn head_counts_bytes_and_refuses_oversized_first_line() {
    let r = truncate_head("abc\n中\n", 4, 6);
    assert_eq!(r.content, "abc");
    assert_eq!(r.truncated_by, Some(Bound::Bytes));
    let r = truncate_head("中\nabc", 2, 2);
    assert!(r.first_line_exceeds_limit);
    assert_eq!(r.output_bytes, 0);
}

#[test]
fn tail_partial_utf8_is_trimmed_to_nearest_scalar() {
    for n in 0..9 {
        let cut = truncate_tail("🍏🍏z", 10, n);
        assert!(cut.last_line_partial);
        assert_eq!(
            cut.content,
            match n {
                0 => "",
                1..=4 => "z",
                _ => "🍏z",
            }
        );
        assert!(cut.content.len() <= n);
    }
}

#[test]
fn partial_tail_keeps_text_before_blank_lines() {
    let cut = truncate_tail("abcdef\n\n\n", 20, 5);
    assert_eq!(cut.content, "def\n\n");
    assert!(cut.last_line_partial);
}

// read-streaming.test.ts adapted to Lexora readTextFilePage snapshot metadata.
#[test]
fn page_offset_limit_and_utf16_range() {
    let r = read_text_page("🍍\nabc\ndef", 2, None, Some(1)).unwrap();
    assert!(output(&r).starts_with("abc\n\n[1 more lines in file. Use offset=3"));
    let meta = &r["details"]["textMaterial"];
    assert_eq!(
        meta["range"],
        json!({"unit": "utf16", "start": 3, "end": 6})
    );
    assert_eq!(meta["next"], json!({"offset": 3, "cursor": 0}));
    assert_eq!(r["structuredContent"], output(&r));
}

#[test]
fn offset_zero_means_first_line() {
    let v = read_text_page("a\nb", 0, None, None).unwrap();
    assert!(output(&v).starts_with("a\nb\n\n[read "));
    assert_eq!(v["details"]["textMaterial"]["complete"], true);
}

#[test]
fn invalid_window_is_rejected() {
    assert!(
        read_text_page("a\nb", 3, None, None)
            .unwrap_err()
            .contains("beyond end")
    );
    assert!(read_text_page("test", 1, None, Some(0)).is_err());
    assert_eq!(
        read_text_page("🍒", 1, Some(1), None).unwrap_err(),
        "READ_CURSOR_INSIDE_SURROGATE_PAIR"
    );
    assert_eq!(
        read_text_page("🍒", 1, Some(3), None).unwrap_err(),
        "READ_CURSOR_OUT_OF_RANGE"
    );
}

#[test]
fn oversized_line_continues_at_surrogate_boundary() {
    let prefix = "a".repeat(DEFAULT_MAX_BYTES - 1);
    let text = format!("{prefix}🍒\nz");
    let first = read_text_page(&text, 1, None, None).unwrap();
    assert_eq!(
        first["details"]["textMaterial"]["next"],
        json!({"offset": 1, "cursor": prefix.len()})
    );
    let next = read_text_page(&text, 1, Some(prefix.len()), None).unwrap();
    assert!(output(&next).starts_with("🍒\nz\n\n[read "));
    assert_eq!(next["details"]["textMaterial"]["complete"], true);
}

#[test]
fn page_respects_2000_line_limit() {
    let page = read_text_page(&"a\n".repeat(2500), 1, None, None).unwrap();
    assert_eq!(page["details"]["truncation"]["outputLines"], 2000);
    assert_eq!(page["details"]["textMaterial"]["next"]["offset"], 2001);
    assert!(output(&page).contains("Showing lines 1-2000"));
}

// edit-tool-legacy-input.test.ts
fn pair() -> Value {
    json!({"oldText": "a", "newText": "b"})
}

#[test]
fn fold_top_level_pair_into_edits() {
    assert_eq!(prepare_edit_arguments(pair()), json!({"edits": [pair()]}));
}

#[test]
fn append_top_level_pair_after_explicit_edits() {
    let mut args = pair();
    args["edits"] = json!([{"oldText": "c", "newText": "d"}]);
    assert_eq!(
        prepare_edit_arguments(args),
        json!({"edits": [{"oldText": "c", "newText": "d"}, pair()]})
    );
}

#[test]
fn normalize_string_and_single_object_edits() {
    for edits in [
        pair(),
        json!(pair().to_string()),
        json!(json!([pair()]).to_string()),
        json!([pair()]),
    ] {
        assert_eq!(
            prepare_edit_arguments(json!({"path": "file", "edits": edits})),
            json!({"path": "file", "edits": [pair()]})
        );
    }
}

#[test]
fn invalid_edit_input_passes_through_for_validation() {
    for v in [
        Value::Null,
        json!([]),
        json!("abc"),
        json!({"edits": "not json"}),
    ] {
        assert_eq!(prepare_edit_arguments(v.clone()), v);
    }
}

fn edit(before: &str, after: &str) -> Edit {
    Edit {
        old_text: before.to_owned(),
        new_text: after.to_owned(),
    }
}

#[test]
fn all_replacements_target_the_original_file() {
    let (content, diff) = apply_edits(
        "a",
        "a\nb\nc",
        &[edit("c", "a"), edit("a", "b"), edit("b", "c")],
    )
    .unwrap();
    assert_eq!(content, "b\nc\na");
    assert_eq!(diff.first_changed_line, Some(1));
}

#[test]
fn stale_edit_explains_how_to_retry() {
    let error = apply_edits("a", "updated", &[edit("original", "new")]).unwrap_err();
    assert_eq!(
        error,
        "Could not find the exact text in a. The old text must match exactly including all whitespace and newlines."
    );
}

#[test]
fn disallow_sequential_matching() {
    let error = apply_edits("a", "a", &[edit("a", "b"), edit("b", "c")]).unwrap_err();
    assert!(error.contains("Could not find") && error.contains("edits[1]"));
}

#[test]
fn disallow_overlapping_ranges() {
    assert!(
        apply_edits("a", "abc", &[edit("bc", "c"), edit("ab", "a")])
            .unwrap_err()
            .contains("overlap")
    );
}

#[test]
fn duplicate_detection_uses_normalized_matches() {
    let error = apply_edits("a", "a-b\na—b", &[edit("a-b", "foo")]).unwrap_err();
    assert!(error.contains("Found 2 occurrences"));
}

#[test]
fn reject_empty_and_identical_changes() {
    assert!(apply_edits("a", "abc", &[]).is_err());
    assert!(
        apply_edits("a", "abc", &[edit("", "x")])
            .unwrap_err()
            .contains("must not be empty")
    );
    assert!(
        apply_edits("a", "abc", &[edit("abc", "abc")])
            .unwrap_err()
            .contains("No changes")
    );
}

#[test]
fn preserve_bom_and_crlf_on_multiline_replacement() {
    let (content, diff) =
        apply_edits("f", "\u{feff}a\r\n中\r\nb\r\n", &[edit("中\nb", "x\ny")]).unwrap();
    assert_eq!(content, "\u{feff}a\r\nx\r\ny\r\n");
    assert!(!diff.patch.contains(['\r', '\u{feff}']));
    assert_eq!(diff.first_changed_line, Some(2));
}

#[test]
fn preserve_mixed_newlines_and_untouched_ranges() {
    let (content, _) = apply_edits(
        "f",
        "a\r\nb\nc\r\nd",
        &[edit("a", "1\n2"), edit("b", "3\n4")],
    )
    .unwrap();
    assert_eq!(content, "1\r\n2\r\n3\n4\nc\r\nd");
}

#[test]
fn deleting_between_cr_and_lf_keeps_both_line_breaks() {
    assert_eq!(
        apply_edits("f", "a\rfoo\nb", &[edit("foo", "")]).unwrap().0,
        "a\r\n\nb"
    );
}

#[test]
fn fuzzy_unicode_and_whitespace_dont_touch_other_lines() {
    let text = "Ｗ  \n“Ａ”\u{a0}–\nfoo   \n‘bar’  ";
    let (content, _) = apply_edits("f", text, &[edit("\"A\" -\nfoo", "new")]).unwrap();
    assert_eq!(content, "Ｗ  \nnew\n‘bar’  ");
}

#[test]
fn multiple_normalized_ranges_on_one_line() {
    let (content, _) = apply_edits(
        "f",
        "“hi” — café",
        &[edit("\"hi\"", "hello"), edit("-", "to")],
    )
    .unwrap();
    assert_eq!(content, "hello to café");
}

// edit-diff-window.test.ts
#[test]
fn large_window_keeps_absolute_line_numbers_and_limits_context() {
    let prefix = "a文\n".repeat(10_000);
    let suffix = "z\n".repeat(10_000);
    let diff = generate_diff(
        "f",
        &format!("{prefix}old\n{suffix}"),
        &format!("{prefix}new\n{suffix}"),
    )
    .unwrap();
    assert_eq!(diff.first_changed_line, Some(10001));
    assert!(diff.patch.contains("@@ -9997,9 +9997,9 @@"));
    assert!(diff.diff.contains("-10001 old\n+10001 new"));
    assert_eq!(diff.diff.matches("...").count(), 2);
}

#[test]
fn distinct_hunks_have_matching_patch_offsets() {
    let middle = "same\n".repeat(30);
    let diff = generate_diff("f", &format!("a\n{middle}b"), &format!("c\nd\n{middle}e")).unwrap();
    assert!(diff.patch.contains("@@ -1,5 +1,6 @@"));
    assert!(diff.patch.contains("@@ -28,5 +29,5 @@"));
    assert_eq!(
        diff.patch.matches("\\ No newline at end of file").count(),
        2
    );
}

#[test]
fn empty_or_identical_documents_have_valid_ranges() {
    assert!(
        generate_diff("f", "", "a\n")
            .unwrap()
            .patch
            .contains("@@ -0,0 +1,1 @@")
    );
    assert!(
        generate_diff("f", "a\n", "")
            .unwrap()
            .patch
            .contains("@@ -1,1 +0,0 @@")
    );
    let same = generate_diff("f", "🍍", "🍍").unwrap();
    assert!(same.diff.is_empty());
    assert_eq!(same.first_changed_line, None);
}

#[derive(Default)]
struct Files {
    writes: Mutex<Vec<(String, Option<String>)>>,
}

#[async_trait]
impl FileOperations for Files {
    async fn read(
        &self,
        inv: &Invocation,
        path: &str,
        for_edit: bool,
    ) -> Result<FileSnapshot, String> {
        match path {
            "denied" => Err("Permission denied".into()),
            "picture" => Ok(FileSnapshot::Image {
                bytes: vec![1, 2, 3],
                mime_type: "image/png".into(),
                note: String::new(),
            }),
            "cancel" => {
                inv.signal.cancel();
                Err("Operation aborted".into())
            }
            _ => Ok(FileSnapshot::Text {
                text: "abc".into(),
                etag: if for_edit && path != "no-lease" {
                    "v1".into()
                } else {
                    String::new()
                },
            }),
        }
    }

    async fn write(
        &self,
        _: &Invocation,
        path: &str,
        content: &str,
        etag: Option<&str>,
    ) -> Result<(), String> {
        if path == "changed" && etag == Some("v1") {
            return Err("FILE_CHANGED".into());
        }
        self.writes
            .lock()
            .unwrap()
            .push((content.to_owned(), etag.map(str::to_owned)));
        Ok(())
    }
}

#[tokio::test]
async fn legacy_fields_are_hidden_from_schema_and_prepared_for_execution() {
    let files = Arc::new(Files::default());
    let [_, _, tool] = file_tools(files.clone());
    let props = &tool.declaration["parameters"]["properties"];
    assert!(props.get("oldText").is_none());
    assert_eq!(props["edits"]["type"], "array");
    let mut args = pair();
    args["path"] = "f".into();
    let v = run(&tool, (tool.prepare.as_ref().unwrap())(args).unwrap())
        .await
        .unwrap();
    assert_eq!(v["details"]["firstChangedLine"], 1);
    assert_eq!(
        *files.writes.lock().unwrap(),
        [("bbc".to_string(), Some("v1".into()))]
    );
}

#[tokio::test]
async fn read_image_returns_structured_and_model_content() {
    let [read, _, _] = file_tools(Arc::new(Files::default()));
    let result = run(&read, json!({"path": "picture"})).await.unwrap();
    assert_eq!(
        result["content"][1],
        json!({"type": "image", "mimeType": "image/png", "data": "AQID"})
    );
    assert_eq!(result["structuredContent"]["data"], "AQID");
}

#[tokio::test]
async fn write_supplies_exact_content_and_no_edit_lease() {
    let files = Arc::new(Files::default());
    let [_, write, _] = file_tools(files.clone());
    run(&write, json!({"path": "f", "content": "abc\r\n"}))
        .await
        .unwrap();
    assert_eq!(*files.writes.lock().unwrap(), [("abc\r\n".into(), None)]);
}

// edit-tool-diff-before-write.test.ts and Lexora lease failures.
#[tokio::test]
async fn failing_diff_or_read_never_writes() {
    let files = Arc::new(Files::default());
    let [_, _, tool] = file_tools(files.clone());
    for (path, error) in [
        ("f\nx", "Invalid patch path"),
        ("denied", "Permission denied"),
        ("cancel", "Operation aborted"),
        ("no-lease", "FILE_LEASE_INVALID"),
        ("changed", "FILE_CHANGED"),
    ] {
        assert_eq!(
            run(&tool, json!({"path": path, "edits": [pair()]}))
                .await
                .unwrap_err(),
            error
        );
    }
    assert!(files.writes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn aborted_writes_never_start() {
    let files = Arc::new(Files::default());
    let [_, tool, _] = file_tools(files.clone());
    let inv = invocation(json!({"path": "f", "content": "x"}));
    inv.signal.cancel();
    assert_eq!((tool.execute)(inv).await.unwrap_err(), "Operation aborted");
    assert!(files.writes.lock().unwrap().is_empty());
}

// bash-executor-truncation.test.ts and tools.test.ts. Shell selection, approval
// and timeout are injected, including for Buddy's PowerShell capability.
struct Commands;

#[async_trait]
impl ShellOperations for Commands {
    async fn exec(
        &self,
        r: ShellRequest<'_>,
        emit: &mut (dyn for<'chunk> FnMut(&'chunk [u8]) + Send),
    ) -> Result<ShellExit, String> {
        assert_eq!(r.call_id, "run");
        let mut exit = ShellExit {
            code: Some(0),
            full_output_path: None,
        };
        match r.command {
            "split" => {
                for b in "🥝中".bytes() {
                    emit(&[b]);
                }
            }
            "empty" => {}
            "pwsh" => {
                assert_eq!(r.dialect, Shell::PowerShell);
                assert_eq!(r.timeout, Some(Duration::from_millis(250)));
                assert_eq!(r.read_only, Some(true));
                emit(b"windows");
            }
            "error" => {
                emit(b"bad");
                exit.code = Some(4);
            }
            "signal" => exit.code = None,
            "abort" => {
                emit(b"part");
                r.signal.cancel();
            }
            "timeout" => {
                emit(b"part");
                return Err("timeout:3".into());
            }
            "lines" => emit("x\n".repeat(3000).as_bytes()),
            "huge" => {
                emit(b"start");
                emit("🌲".repeat(300_000).as_bytes());
                emit(b"end");
                exit.full_output_path = Some("log.txt".into());
            }
            _ => panic!("unrecognized request"),
        }
        Ok(exit)
    }
}

fn bash() -> Tool {
    shell_tool(Shell::Bash, Arc::new(Commands))
}

#[tokio::test]
async fn split_utf8_decodes_without_replacement_in_updates_and_final() {
    let updates = Arc::new(Mutex::new(vec![]));
    let mut inv = invocation(json!({"command": "split"}));
    let saved = updates.clone();
    inv.update = Arc::new(move |v| saved.lock().unwrap().push(v));
    let result = (bash().execute)(inv).await.unwrap();
    let updates = updates.lock().unwrap();
    assert!(updates.iter().all(|u| !u.to_string().contains('\u{fffd}')));
    assert_eq!(output(updates.last().unwrap()), "🥝中");
    assert_eq!(output(&result), "🥝中");
    assert_eq!(result["structuredContent"]["truncated"], false);
}

#[tokio::test]
async fn empty_output_placeholder_is_display_only() {
    let r = run(&bash(), json!({"command": "empty"})).await.unwrap();
    assert_eq!(output(&r), "(no output)");
    assert_eq!(r["structuredContent"]["output"], "");
}

#[tokio::test]
async fn powershell_forwards_timeout_and_read_only_hint() {
    let tool = shell_tool(Shell::PowerShell, Arc::new(Commands));
    assert_eq!(tool.declaration["name"], "powershell");
    let result = run(
        &tool,
        json!({"command": "pwsh", "timeout": 0.25, "readOnly": true}),
    )
    .await
    .unwrap();
    assert_eq!(output(&result), "windows");
}

#[tokio::test]
async fn invalid_timeout_is_rejected_before_host_execution() {
    for timeout in [0, -1, 3_000_000] {
        assert_eq!(
            run(&bash(), json!({"command": "never", "timeout": timeout}))
                .await
                .unwrap_err(),
            "Invalid timeout"
        );
    }
}

#[tokio::test]
async fn nonzero_exit_preserves_output_and_exit_code() {
    let r = run(&bash(), json!({"command": "error"})).await.unwrap();
    assert_eq!(output(&r), "bad\n\nCommand exited with code 4");
    assert_eq!(r["structuredContent"]["exit_code"], 4);
    assert_eq!(r["structuredContent"]["output"], "bad");
    assert_eq!(r["isError"], true);
}

#[tokio::test]
async fn absent_exit_code_is_not_success() {
    assert_eq!(
        run(&bash(), json!({"command": "signal"}))
            .await
            .unwrap_err(),
        "Command terminated without an exit code"
    );
}

#[tokio::test]
async fn abort_and_timeout_keep_partial_output() {
    for (cmd, reason) in [
        ("abort", "Command aborted"),
        ("timeout", "Command timed out after 3 seconds"),
    ] {
        assert_eq!(
            run(&bash(), json!({"command": cmd})).await.unwrap_err(),
            format!("part\n\n{reason}")
        );
    }
}

#[tokio::test]
async fn line_limit_applies_to_display_only() {
    let r = run(&bash(), json!({"command": "lines"})).await.unwrap();
    assert!(output(&r).contains("Showing lines 1001-3000 of 3000"));
    assert_eq!(r["details"]["truncation"]["outputLines"], 2000);
    assert_eq!(r["structuredContent"]["truncated"], false);
    assert_eq!(r["structuredContent"]["output"], "x\n".repeat(3000));
}

#[tokio::test]
async fn oversized_output_keeps_head_tail_and_host_log() {
    let r = run(&bash(), json!({"command": "huge"})).await.unwrap();
    let body = r["structuredContent"]["output"].as_str().unwrap();
    assert!(body.starts_with("start") && body.ends_with("end"));
    assert!(!body.contains('\u{fffd}') && body.contains("151436 bytes omitted"));
    assert!(body.len() < 1_049_000);
    assert_eq!(r["details"]["truncation"]["totalBytes"], 1_200_008);
    assert_eq!(r["structuredContent"]["truncated"], true);
    assert_eq!(r["structuredContent"]["full_output_path"], "log.txt");
    assert!(output(&r).contains("Full output: log.txt"));
}

// tools.test.ts: custom glob operations, ls, grep limits and context.
struct Scan {
    rows: Mutex<Vec<SearchRow>>,
    query: Mutex<Option<SearchQuery>>,
}

#[async_trait]
impl SearchOperations for Scan {
    async fn scan(
        &self,
        _: &Invocation,
        path: &str,
        query: SearchQuery,
    ) -> Result<BoxStream<'static, Result<SearchRow, String>>, String> {
        assert_eq!(path, ".");
        *self.query.lock().unwrap() = Some(query);
        let rows = std::mem::take(&mut *self.rows.lock().unwrap());
        Ok(stream::iter(rows.into_iter().map(Ok)).boxed())
    }
}

fn scan(rows: Vec<SearchRow>) -> Arc<Scan> {
    Arc::new(Scan {
        rows: Mutex::new(rows),
        query: Mutex::new(None),
    })
}

fn entry(p: &str, dir: bool) -> SearchRow {
    SearchRow::Entry {
        path: p.into(),
        directory: dir,
    }
}

fn line(n: usize, s: &str, matched: bool) -> SearchRow {
    SearchRow::Line {
        path: "f".into(),
        line: n,
        text: s.into(),
        matched,
    }
}

#[tokio::test]
async fn find_requests_one_extra_and_only_reports_actual_overflow() {
    for limit in [0., 0.5, 1.99, 2.] {
        let host = scan(vec![entry("./a", false), entry("b", false)]);
        let [find, _, _] = search_tools(host.clone());
        let v = run(&find, json!({"pattern": "./*.txt", "limit": limit}))
            .await
            .unwrap();
        let over = limit < 2.;
        assert_eq!(
            *host.query.lock().unwrap(),
            Some(SearchQuery::Find {
                glob: "*.txt".into(),
                fetch: if over { 2 } else { 3 }
            })
        );
        if over {
            assert_eq!(v["details"]["resultLimitReached"], 1);
        } else {
            assert_eq!(output(&v), "a\nb");
            assert!(v.get("details").is_none());
        }
    }
}

#[tokio::test]
async fn ls_sorts_case_insensitively_and_marks_directories() {
    let [_, _, ls] = search_tools(scan(vec![
        entry("B", true),
        entry("a", false),
        entry(".env", false),
    ]));
    let v = run(&ls, json!({"limit": 3})).await.unwrap();
    assert_eq!(output(&v), ".env\na\nB/");
    assert!(v.get("details").is_none());
}

#[tokio::test]
async fn ls_limits_after_sorting() {
    let [_, _, ls] = search_tools(scan(vec![entry("zzz", true), entry("a", false)]));
    let v = run(&ls, json!({"limit": 1})).await.unwrap();
    assert_eq!(v["details"]["entryLimitReached"], 1);
    assert!(output(&v).starts_with("a\n"));
}

#[tokio::test]
async fn find_reports_totals_past_byte_cap() {
    let [find, _, _] = search_tools(scan(
        (0..100).map(|_| entry(&"a".repeat(1000), false)).collect(),
    ));
    let v = run(&find, json!({"pattern": "*"})).await.unwrap();
    let cut = &v["details"]["truncation"];
    assert_eq!(cut["totalBytes"], 100099);
    assert_eq!(cut["totalLines"], 100);
    assert_eq!(cut["outputLines"], 51);
}

#[tokio::test]
async fn grep_global_limit_includes_context_and_passes_flags() {
    let host = scan(vec![
        line(1, "before", false),
        line(2, "hit\r\n", true),
        line(3, "hit", true),
        line(4, "after", false),
    ]);
    let [_, grep, _] = search_tools(host.clone());
    let v = run(
        &grep,
        json!({
            "pattern": "HIT",
            "literal": true,
            "ignoreCase": true,
            "glob": "!./a",
            "limit": 1,
            "context": 1
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        *host.query.lock().unwrap(),
        Some(SearchQuery::Grep {
            pattern: "HIT".into(),
            glob: Some("!a".into()),
            literal: true,
            ignore_case: true,
            context: 1
        })
    );
    assert!(output(&v).starts_with("f-1- before\nf:2: hit\nf-3- hit\n\n["));
    assert_eq!(v["details"]["matchLimitReached"], 1);
}

#[tokio::test]
async fn grep_exact_limit_has_no_notice() {
    let [_, grep, _] = search_tools(scan(vec![line(2, "x\ry", true)]));
    let v = run(&grep, json!({"pattern": "x", "limit": 1}))
        .await
        .unwrap();
    assert_eq!(output(&v), "f:2: x\ry");
    assert!(v.get("details").is_none());
}

#[tokio::test]
async fn grep_keeps_only_whole_utf16_pairs_at_limit() {
    for prefix in [498, 499] {
        let [_, grep, _] = search_tools(scan(vec![line(
            1,
            &format!("{}🍎", "a".repeat(prefix)),
            true,
        )]));
        let v = run(&grep, json!({"pattern": "a"})).await.unwrap();
        assert_eq!(output(&v).contains('🍎'), prefix == 498);
        assert_eq!(output(&v).contains("[truncated]"), prefix == 499);
    }
}

// tools.test.ts #8544. Sample normalized byte ranges in mixed CR, LF and
// CRLF documents and verify the serialized edit agrees with its LF patch.
#[test]
fn mixed_line_endings_preserve_normalized_content_across_splices() {
    let mut seed = 1u32;
    let mut draw = |n: usize| {
        seed = seed.wrapping_mul(1103515245).wrapping_add(12345) & 0x7fff_ffff;
        ((u64::from(seed) * n as u64) >> 31) as usize
    };
    let normalize = |s: &str| s.replace("\r\n", "\n").replace('\r', "\n");
    let mut checked = 0;
    for _ in 0..3000 {
        let mut text = String::new();
        for _ in 0..=draw(12) {
            text.push_str(&format!("w{}", draw(100)));
            if draw(5) == 0 {
                text.push_str("  ");
            }
            text.push_str(["\n", "\r\n", "\r", ""][draw(4)]);
        }
        let base = normalize(&text);
        let from = draw(base.len());
        let end = (from + 1 + draw(12)).min(base.len());
        let old = &base[from..end];
        let new = ["", "\n", "X\n", "\nY", "\r", "Z"][draw(6)];
        if let Ok((updated, _)) = apply_edits("f", &text, &[edit(old, new)]) {
            assert_eq!(normalize(&updated), base.replacen(old, &normalize(new), 1));
            checked += 1;
        }
    }
    assert!(checked > 1000);
}

// Cancellation cannot unlock the file while the host is committing the write.
#[tokio::test]
async fn write_and_edit_share_a_queue_until_the_host_settles() {
    #[derive(Default)]
    struct Gate {
        ready: tokio::sync::Notify,
        content: Mutex<String>,
    }

    #[async_trait]
    impl FileOperations for Gate {
        async fn read(
            &self,
            _: &Invocation,
            _: &str,
            for_edit: bool,
        ) -> Result<FileSnapshot, String> {
            assert!(for_edit);
            let text = self.content.lock().unwrap().clone();
            assert_eq!(text, "first");
            Ok(FileSnapshot::Text {
                text,
                etag: "1".into(),
            })
        }

        async fn write(
            &self,
            _: &Invocation,
            _: &str,
            content: &str,
            etag: Option<&str>,
        ) -> Result<(), String> {
            if etag.is_none() {
                self.ready.notified().await;
            } else {
                assert_eq!(etag, Some("1"));
            }
            *self.content.lock().unwrap() = content.into();
            Ok(())
        }
    }
    let host = Arc::new(Gate::default());
    let [_, write, edit] = file_tools(host.clone());
    let inv = invocation(json!({"path": "f", "content": "first"}));
    let cancel = inv.signal.clone();
    let mut first = (write.execute)(inv);
    let mut second = (edit.execute)(invocation(
        json!({"path": "f", "edits": [{"oldText": "first", "newText": "second"}]}),
    ));
    assert!(futures::poll!(&mut first).is_pending());
    cancel.cancel();
    assert!(futures::poll!(&mut second).is_pending());
    host.ready.notify_one();
    assert_eq!(first.await.unwrap_err(), "Operation aborted");
    second.await.unwrap();
    assert_eq!(*host.content.lock().unwrap(), "second");
}

// edit-diff-window.test.ts and linuxFileExtension.ts. Expected strings come
// from Pi's generateUnifiedPatch (jsdiff FILE_HEADERS_ONLY, context=4).
#[test]
fn unified_patch_preserves_file_path_bom_and_raw_crlf() {
    let old = "\u{feff}header\r\na\r\n";
    let new = "\u{feff}header\r\nb\r\n";
    let patch = generate_unified_patch("目录/a b.txt", old, new).unwrap();
    assert_eq!(
        patch,
        "--- 目录/a b.txt\n+++ 目录/a b.txt\n@@ -1,2 +1,2 @@\n \u{feff}header\r\n-a\r\n+b\r\n"
    );
    assert_eq!(
        generate_unified_patch("f", old, old).unwrap(),
        "--- f\n+++ f\n"
    );
    for path in ["a\rb", "a\nb", "a\0b"] {
        assert!(generate_unified_patch(path, old, new).is_err());
    }
}

#[test]
fn unified_patch_represents_empty_ranges_for_creation_and_deletion() {
    assert_eq!(
        generate_unified_patch("f", "one\n", "").unwrap(),
        "--- f\n+++ f\n@@ -1,1 +0,0 @@\n-one\n"
    );
    assert_eq!(
        generate_unified_patch("f", "", "one\n").unwrap(),
        "--- f\n+++ f\n@@ -0,0 +1,1 @@\n+one\n"
    );
    let display = generate_diff_string("a\nb\nc\n", "a\nc\n");
    assert_eq!(display.diff, " 1 a\n-2 b\n 3 c");
    assert_eq!(display.first_changed_line, Some(2));
}

#[test]
fn unified_patch_reports_exact_final_newline_changes() {
    assert_eq!(
        generate_unified_patch("f", "last\n", "last").unwrap(),
        "--- f\n+++ f\n@@ -1,1 +1,1 @@\n-last\n+last\n\\ No newline at end of file\n"
    );
    assert_eq!(
        generate_unified_patch("f", "last", "last\n").unwrap(),
        "--- f\n+++ f\n@@ -1,1 +1,1 @@\n-last\n\\ No newline at end of file\n+last\n"
    );
}

#[test]
fn lone_cr_does_not_change_patch_line_numbers() {
    let diff = generate_diff_string("old\rvalue\nend\n", "new\rvalue\nend\n");
    assert_eq!(diff.diff, "-1 old\rvalue\n+1 new\rvalue\n 2 end");
    assert_eq!(
        generate_unified_patch("f", "😀\rtest", "😀\rnew").unwrap(),
        "--- f\n+++ f\n@@ -1,1 +1,1 @@\n-😀\rtest\n\\ No newline at end of file\n+😀\rnew\n\\ No newline at end of file\n"
    );
}

#[test]
fn linux_edit_details_match_the_individual_renderers() {
    let old = (0..100).map(|n| format!("line {n}\n")).collect::<String>();
    let new = old
        .replace("line 18\n", "one\ntwo\n")
        .replace("line 84\n", "");
    let combined = linux_edit_details("f", &old, &new).unwrap().unwrap();
    let display = generate_diff_string(&old, &new);
    assert_eq!(combined.diff, display.diff);
    assert_eq!(combined.first_changed_line, Some(19));
    assert_eq!(combined.first_changed_line, display.first_changed_line);
    assert_eq!(
        combined.patch,
        generate_unified_patch("f", &old, &new).unwrap()
    );
}

#[test]
fn linux_edit_cutoffs_are_inclusive_and_count_utf16_units() {
    let unicode = "🌲".repeat(16384);
    assert!(
        linux_edit_details("f", &unicode, &unicode)
            .unwrap()
            .is_some()
    );
    assert!(
        linux_edit_details("f", &unicode, &format!("{unicode}a"))
            .unwrap()
            .is_none()
    );
    let lines = "a\n".repeat(1999);
    assert!(linux_edit_details("f", &lines, &lines).unwrap().is_some());
    assert!(
        linux_edit_details("f", &lines, &format!("{lines}\n"))
            .unwrap()
            .is_none()
    );
}

// image-resize.ts formatDimensionNote used in AttachmentImageStore and
// ImageReadingService. The host owns image decoding and resizing.
#[test]
fn resized_images_describe_coordinate_mapping_from_display_width() {
    assert_eq!(
        format_dimension_note((1920, 1080), (1280, 720), true).unwrap(),
        "[Image: original 1920x1080, displayed at 1280x720. Multiply coordinates by 1.50 to map to original image.]"
    );
    assert!(
        format_dimension_note((900, 675), (800, 600), true)
            .unwrap()
            .contains("by 1.13 ")
    );
}

#[test]
fn unchanged_images_and_invalid_dimensions_have_no_scale_note() {
    assert_eq!(
        format_dimension_note((1920, 1080), (1920, 1080), false),
        None
    );
    assert_eq!(format_dimension_note((10, 10), (0, 0), true), None);
}
