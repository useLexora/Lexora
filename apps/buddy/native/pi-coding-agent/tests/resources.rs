//! Pi frontmatter.test.ts, skills.test.ts, system-prompt{,-updates}.test.ts,
//! limited to Buddy's approved inputs and structured prompt sections.
use lexora_agent_core::{Tool, callback, current_system_message, current_system_prompt};
use lexora_pi_coding_agent::resources::{Resources, Skill, parse_frontmatter, section_patch};
use serde_json::{Value, json};

fn tool(name: &str) -> Tool {
    Tool::new(
        name,
        json!({"type": "object"}),
        callback(|_| async { Err("unexpected invocation".into()) }),
    )
}

fn skill(name: &str) -> Skill {
    Skill {
        name: name.into(),
        description: "A test skill.".into(),
        file_path: format!("/skills/{name}/SKILL.md"),
        disable_model_invocation: false,
    }
}

fn render_skills(resources: &Resources, tools: &[Tool]) -> Option<String> {
    resources
        .render("/tmp", &Value::Null, tools)
        .unwrap()
        .get("skills")
        .map(|v| v.as_str().unwrap().to_owned())
}

#[test]
fn quoted_keys_and_typed_skill_metadata_are_preserved() {
    let input = "---\nname: \"skill-name\"\ndescription: 'A desc'\nfoo-bar: value\ndisable-model-invocation: true\nallowed: [read, lookup]\n---\n\nBody text\n";
    let (header, body) = parse_frontmatter(input).unwrap();
    assert_eq!(header["name"], "skill-name");
    assert_eq!(header["description"], "A desc");
    assert_eq!(header["foo-bar"], "value");
    assert_eq!(header["disable-model-invocation"], true);
    assert_eq!(header["allowed"], json!(["read", "lookup"]));
    assert_eq!(body, "Body text");
}

#[test]
fn strip_bom_and_normalize_crlf_and_cr() {
    let (header, body) =
        parse_frontmatter("\u{feff}---\r\nname: test\r\n---\r\nLine one\rLine two").unwrap();
    assert_eq!(header["name"], "test");
    assert_eq!(body, "Line one\nLine two");
    assert_eq!(
        parse_frontmatter("\u{feff}Text\r\nline\r").unwrap().1,
        "Text\nline\n"
    );
}

#[test]
fn multiline_description_retains_yaml_line_breaks() {
    let (header, body) =
        parse_frontmatter("---\ndescription: |\n  Line one\n  Line two\n---\nBody").unwrap();
    assert_eq!(header["description"], "Line one\nLine two\n");
    assert_eq!(body, "Body");
}

#[test]
fn malformed_closed_yaml_is_rejected() {
    let error = parse_frontmatter("---\nfoo: [bar\n---\nBody").unwrap_err();
    assert!(error.contains("Invalid skill metadata"));
    assert!(error.contains("line"));
}

#[test]
fn empty_or_comment_only_frontmatter_yields_empty_map() {
    for input in ["---\n---\nBody", "---\n# comment\n---\nBody"] {
        let (header, body) = parse_frontmatter(input).unwrap();
        assert!(header.is_empty());
        assert_eq!(body, "Body");
    }
}

#[test]
fn missing_or_unterminated_frontmatter_keeps_original_whitespace() {
    for input in [
        "Just text\nsecond line",
        "\n  No frontmatter body  \n",
        "---\nname: test\nBody without terminator",
    ] {
        let (header, body) = parse_frontmatter(input).unwrap();
        assert!(header.is_empty());
        assert_eq!(body, input);
    }
}

#[test]
fn manual_only_alias_cannot_accidentally_enable_model_invocation() {
    let mut metadata =
        json!({"name": "private", "description": "manual", "filePath": "/private/SKILL.md"});
    let public: Skill = serde_json::from_value(metadata.clone()).unwrap();
    assert!(!public.disable_model_invocation);
    metadata["disable-model-invocation"] = true.into();
    let private: Skill = serde_json::from_value(metadata).unwrap();
    assert!(private.disable_model_invocation);
    assert_eq!(
        serde_json::to_value(&private).unwrap()["disableModelInvocation"],
        true
    );
    let resources = Resources {
        skills: vec![private],
        ..Default::default()
    };
    assert_eq!(render_skills(&resources, &[tool("read")]), None);
}

#[test]
fn no_skills_or_no_reader_omits_the_entire_skills_section() {
    let mut r = Resources::default();
    assert_eq!(render_skills(&r, &[tool("read")]), None);
    r.skills.push(skill("test"));
    assert_eq!(render_skills(&r, &[tool("write")]), None);
}

#[test]
fn visible_skills_keep_supplied_order_and_exclude_manual_only() {
    let r = Resources {
        skills: vec![
            skill("zeta"),
            Skill {
                disable_model_invocation: true,
                ..skill("manual")
            },
            skill("alpha"),
        ],
        ..Default::default()
    };
    let text = render_skills(&r, &[tool("bash")]).unwrap();
    assert!(text.starts_with("<skills>\nThe following skills provide specialized instructions"));
    assert!(text.contains("Use bash to load a skill's file"));
    assert!(
        text.contains("Resolve relative paths against the skill's directory (parent of SKILL.md).")
    );
    assert!(text.contains("<available_skills>"));
    assert!(text.find("<name>zeta</name>").unwrap() < text.find("<name>alpha</name>").unwrap());
    assert!(text.contains("<location>/skills/zeta/SKILL.md</location>"));
    assert!(text.ends_with("</available_skills>\n</skills>"));
    assert!(!text.contains("manual"));
}

#[test]
fn skill_xml_escapes_descriptions_locations_and_names_once() {
    let r = Resources {
        skills: vec![Skill {
            description: "<unsafe> & \"quoted\" 'tag'".into(),
            ..skill("a&b")
        }],
        ..Default::default()
    };
    let text = render_skills(&r, &[tool("read")]).unwrap();
    assert!(text.contains("<name>a&amp;b</name>"));
    assert!(text.contains("<location>/skills/a&amp;b/SKILL.md</location>"));
    assert!(text.contains(
        "<description>&lt;unsafe&gt; &amp; &quot;quoted&quot; &apos;tag&apos;</description>"
    ));
}

#[test]
fn hides_reader_names_without_hiding_indirectly_reachable_skills() {
    let mut r = Resources {
        skills: vec![skill("test")],
        ..Default::default()
    };
    let readers = [tool("bash"), tool("read")];
    assert!(
        render_skills(&r, &readers)
            .unwrap()
            .contains("Use the read tool")
    );
    r.hidden_tools.insert("read".into());
    assert!(
        render_skills(&r, &readers)
            .unwrap()
            .contains("Use bash to load")
    );
    r.hidden_tools.insert("bash".into());
    let text = render_skills(&r, &readers).unwrap();
    assert!(text.contains("\nLoad a skill's file when the task matches its description."));
    assert!(!text.contains("Use bash") && !text.contains("read tool"));
}

#[test]
fn exact_preamble_model_and_normalized_cwd_are_stable_on_replay() {
    let r = Resources {
        system_prompt: "You are Exact.".into(),
        ..Default::default()
    };
    let model = json!({"provider": "openrouter", "id": "qwen/qwen4", "name": "qwen/qwen4"});
    let sections = r.render(r"C:\project", &model, &[]).unwrap();
    assert_eq!(
        sections.keys().map(String::as_str).collect::<Vec<_>>(),
        ["preamble", "model", "cwd"]
    );
    let head = section_patch(&[], sections.clone()).unwrap();
    assert_eq!(head["content"], "");
    assert_eq!(head["role"], "system");
    assert_eq!(head["sections"]["preamble"], "You are Exact.");
    assert_eq!(
        current_system_prompt(std::slice::from_ref(&head)),
        "You are Exact.\n\n<model>\nYou are powered by the model qwen/qwen4 (provider: openrouter).\n</model>\n\n<cwd>\nC:/project\n</cwd>"
    );
    assert_eq!(section_patch(&[head], sections), None);
}

#[test]
fn approved_context_files_preserve_order_contents_and_escape_paths() {
    let r = Resources {
        context_files: vec![
            ("/a&b/AGENTS.md".into(), "Project instructions.".into()),
            ("/b/AGENTS.md".into(), "Use <tags>.".into()),
        ],
        ..Default::default()
    };
    let sections = r.render("/tmp", &Value::Null, &[]).unwrap();
    assert!(!sections.contains_key("model"));
    assert_eq!(
        sections["project_context"],
        concat!(
            "<project_context>\nProject-specific instructions and guidelines:\n\n",
            "<project_instructions path=\"/a&amp;b/AGENTS.md\">\nProject instructions.\n</project_instructions>\n\n",
            "<project_instructions path=\"/b/AGENTS.md\">\nUse <tags>.\n</project_instructions>\n</project_context>"
        )
    );
}

#[test]
fn only_model_section_changes_after_a_switch() {
    let r = Resources {
        system_prompt: "Test".into(),
        ..Default::default()
    };
    let render = |name: &str| {
        r.render(
            "/tmp",
            &json!({"provider": "faux", "id": "v1", "name": name}),
            &[],
        )
        .unwrap()
    };
    let head = section_patch(&[], render("One")).unwrap();
    let change = section_patch(std::slice::from_ref(&head), render("Two")).unwrap();
    assert_eq!(
        change["sections"],
        json!({
            "model": "<model>\nYou are powered by the model Two (id: v1, provider: faux).\n</model>"
        })
    );
    assert_eq!(section_patch(&[head, change], render("Two")), None);
}

#[test]
fn section_diffs_replace_remove_and_restore_actor_without_repeating_permissions() {
    let render = |actor: &str| {
        Resources {
            system_prompt: "Test".into(),
            sections: vec![
                ("buddy_permissions".into(), "Read only.".into()),
                ("buddy_actor".into(), actor.into()),
            ],
            ..Default::default()
        }
        .render("/tmp", &Value::Null, &[])
        .unwrap()
    };
    let mut history = vec![json!({"role": "user", "content": "earlier turn"})];
    history.push(section_patch(&history, render("Plan only.")).unwrap());
    let update = section_patch(&history, render("Review.")).unwrap();
    assert_eq!(
        update["sections"],
        json!({"buddy_actor": "<buddy_actor>\nReview.\n</buddy_actor>"})
    );
    history.push(update);
    let removal = section_patch(&history, render("")).unwrap();
    assert_eq!(removal["sections"], json!({"buddy_actor": null}));
    history.push(removal);
    assert_eq!(section_patch(&history, render("")), None);
    assert!(!current_system_prompt(&history).contains("Review."));
    history.push(section_patch(&history, render("Plan only.")).unwrap());
    assert_eq!(
        current_system_message(&history).unwrap()["sections"],
        Value::Object(render("Plan only."))
    );
}

#[test]
fn patch_replaces_untagged_preamble() {
    let before = Resources {
        system_prompt: "You are A.".into(),
        ..Default::default()
    };
    let head = section_patch(&[], before.render("/tmp", &Value::Null, &[]).unwrap()).unwrap();
    let after = Resources {
        system_prompt: "You are B.".into(),
        ..before
    };
    let update = section_patch(&[head], after.render("/tmp", &Value::Null, &[]).unwrap()).unwrap();
    assert_eq!(update["sections"], json!({"preamble": "You are B."}));
}

#[test]
fn reject_reserved_and_invalid_custom_section_names_even_if_empty() {
    for key in [
        "preamble", "_bad", "A", "9bad", "broken>", "bad tag", "", "a\n",
    ] {
        let r = Resources {
            sections: vec![(key.into(), String::new())],
            ..Default::default()
        };
        assert!(
            r.render("/tmp", &Value::Null, &[])
                .unwrap_err()
                .contains("Invalid system prompt section name"),
            "{key}"
        );
    }
    let ok = Resources {
        sections: vec![("a-2_b".into(), "text".into())],
        ..Default::default()
    };
    assert_eq!(
        ok.render("/tmp", &Value::Null, &[]).unwrap()["a-2_b"],
        "<a-2_b>\ntext\n</a-2_b>"
    );
}
