//! Shared snapshot lifetimes, default role projection and mixed subscriptions.
use lexora_agent_core::*;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex, OnceLock};

fn agent_with(stream: StreamFn) -> Agent {
    Agent::new(AgentOptions {
        config: Config {
            stream: Some(stream),
            ..Config::default()
        },
        ..AgentOptions::default()
    })
    .unwrap()
}

fn assistant(text: &str) -> Value {
    json!({
        "role": "assistant",
        "content": [{ "type": "text", "text": text }],
        "stopReason": "stop"
    })
}

#[tokio::test]
async fn shared_history_keeps_custom_messages_out_of_the_default_model_request() {
    let request = Arc::new(OnceLock::new());
    let recorded = request.clone();
    let agent = agent_with(callback(move |req: Request| {
        let recorded = recorded.clone();
        async move {
            assert!(recorded.set(req.messages).is_ok());
            Ok(Response::complete(assistant("ok")))
        }
    }));
    agent.set_messages(vec![
        json!({ "role": "system", "content": "preamble", "timestamp": 0 }),
        json!({ "role": "custom", "details": { "trace": 17 } }),
    ]);
    let before = agent.history();
    agent.prompt("hello").await.unwrap();
    let after = agent.history();
    let sent = request.get().unwrap();
    assert_eq!(before.typed().len(), 2);
    assert_eq!(after.typed().len(), 4);
    assert_eq!(after.typed()[1].role(), Role::Custom);
    assert_eq!(sent.typed().len(), 2);
    assert_eq!(sent.typed()[1].role(), Role::User);
    let original = before.typed()[0].as_value();
    assert!(std::ptr::eq(original, after.typed()[0].as_value()));
    assert!(std::ptr::eq(original, sent.typed()[0].as_value()));
    agent.reset().unwrap();
    assert_eq!(agent.history().typed().len(), 1);
    assert_eq!(after.typed()[3].as_value()["content"][0]["text"], "ok");
    assert_eq!(before.typed()[1].as_value()["details"]["trace"], 17);
}

#[tokio::test]
async fn typed_updates_share_live_state_and_preserve_earlier_partials() {
    let agent = agent_with(callback(|_| async {
        Ok(Response::from_events(
            vec![
                json!({ "type": "start", "partial": assistant("") }),
                json!({
                    "type": "text_delta",
                    "delta": "a",
                    "contentIndex": 0,
                    "partial": assistant("a")
                }),
                json!({
                    "type": "text_delta",
                    "delta": "b",
                    "contentIndex": 0,
                    "partial": assistant("ab")
                }),
            ],
            assistant("ab"),
        ))
    }));
    let retained = Arc::new(Mutex::new(Vec::new()));
    let saved = retained.clone();
    let weak = agent.downgrade();
    agent.subscribe_typed(move |event, signal| {
        assert!(!signal.is_cancelled());
        if let AgentEvent::MessageUpdate { message, .. } = event {
            let live = weak.upgrade().unwrap().streaming_message().unwrap();
            assert!(std::ptr::eq(live.as_value(), message.as_value()));
            saved.lock().unwrap().push(live);
        }
    });
    let json_events = Arc::new(Mutex::new(Vec::new()));
    let updates = json_events.clone();
    agent.subscribe_sync(move |event, _| {
        if event["type"] == "message_update" {
            updates.lock().unwrap().push(event);
        }
    });
    agent.prompt("input").await.unwrap();
    assert!(agent.streaming_message().is_none());
    let retained = retained.lock().unwrap();
    let events = json_events.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(retained.len(), 2);
    for (index, expected) in ["a", "ab"].iter().enumerate() {
        let msg = retained[index].as_value();
        assert_eq!(msg, &assistant(expected));
        assert_eq!(events[index]["message"], *msg);
        assert_eq!(events[index]["assistantMessageEvent"]["partial"], *msg);
    }
}

#[tokio::test]
async fn typed_listener_can_unsubscribe_a_later_listener_during_dispatch() {
    let agent = agent_with(callback(|_| async {
        Ok(Response::complete(assistant("done")))
    }));
    let removed = Arc::new(OnceLock::<Subscription>::new());
    let target = removed.clone();
    agent.subscribe_typed(move |event, _| {
        if let AgentEvent::AgentStart = event {
            target.get().unwrap().unsubscribe();
        }
    });
    assert!(
        removed
            .set(agent.subscribe_sync(|_, _| { panic!("removed listener received an event") }))
            .is_ok()
    );
    let completed = Arc::new(OnceLock::new());
    let seen = completed.clone();
    agent.subscribe(move |event, _| {
        let seen = seen.clone();
        async move {
            if event["type"] == "agent_end" {
                seen.set(()).unwrap();
            }
            Ok(())
        }
    });
    agent.prompt("hello").await.unwrap();
    assert!(completed.get().is_some());
}
