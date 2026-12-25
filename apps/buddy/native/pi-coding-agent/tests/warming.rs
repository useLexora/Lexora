//! Port of Pi cache-warmer.test.ts and Buddy cacheWarming.spec.ts.
//! Virtual time keeps the multi-minute safety checks deterministic.
use futures::{StreamExt, stream};
use lexora_agent_core::{DeltaStreamFn, ProviderEvent, Request, StopReason, callback};
use lexora_pi_coding_agent::warming::{self, CacheWarmer, WarmUsage, WarmingMode, WarmingStatus};
use serde_json::{Value, json};
use std::{
    future::pending,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::advance;

fn request() -> Request {
    Request {
        model: json!({
            "provider": "anthropic",
            "id": "fixture",
            "api": "anthropic-messages",
            "promptCache": {"short": 20, "long": 3600},
            "reasoning": true,
            "compat": {"forceAdaptiveThinking": true},
            "cost": {"input": 5, "output": 25, "cacheRead": 0.5, "cacheWrite": 6.25}
        }),
        options: json!({
            "maxTokens": 8192,
            "reasoning": "high",
            "sessionId": "s",
            "maxRetries": 4
        }),
        signal: Default::default(),
        messages: vec![json!({"role": "user", "content": "wait"})].into(),
        on_payload: None,
        on_response: None,
        on_provider_stream_event: None,
    }
}

#[test]
fn pricing_includes_write_premium_and_one_output_token() {
    let d = warming::evaluate(&request().model, 100000).unwrap();
    assert!(d.profitable());
    assert!((d.miss_cost - 0.575).abs() < 1e-12);
    assert!((d.warm_cost - 0.050025).abs() < 1e-12);
    assert!(
        !warming::evaluate(&request().model, 5000)
            .unwrap()
            .profitable()
    );
    assert!(warming::evaluate(&request().model, 0).is_none());
}

#[test]
fn miss_uses_input_price_when_writes_are_free_and_includes_volume_tiers() {
    let model = json!({
        "cost": {
            "input": 1,
            "output": 2,
            "cacheRead": 0.25,
            "cacheWrite": 0,
            "tiers": [{
                "inputTokensAbove": 50000,
                "input": 3,
                "output": 6,
                "cacheRead": 0.75,
                "cacheWrite": 0
            }]
        }
    });
    let d = warming::evaluate(&model, 100000).unwrap();
    assert!((d.miss_cost - 0.225).abs() < 1e-12);
    assert!((d.warm_cost - 0.075006).abs() < 1e-12);
    assert!(!warming::evaluate(&model, 50000).unwrap().profitable());
}

#[test]
fn provider_cache_tier_and_safe_refresh_margin() {
    let mut req = request();
    let delay = |req: &Request| warming::schedule(req).map(|s| s.delay.as_secs());
    for (ttl, expected) in [(300, Some(270)), (60, Some(50)), (10, None), (0, None)] {
        req.model["promptCache"]["short"] = ttl.into();
        assert_eq!(delay(&req), expected);
    }
    req.model["promptCache"]["short"] = 300.into();
    assert_eq!(
        warming::schedule(&req).unwrap().margin,
        Duration::from_secs(15)
    );
    req.options["env"] = json!({"PI_CACHE_RETENTION": "long"});
    assert_eq!(delay(&req), Some(3240));
    req.options["cacheRetention"] = "short".into();
    assert_eq!(delay(&req), Some(270));
    req.options["cacheRetention"] = "none".into();
    assert_eq!(delay(&req), None);
    req.options["cacheRetention"] = "long".into();
    req.model["promptCache"]["long"] = 86400.into();
    assert_eq!(delay(&req), Some(77760));
    req.model["promptCache"] = Value::Null;
    assert_eq!(delay(&req), None);
}

#[test]
fn budget_thinking_and_uncapped_routes_are_not_replayed() {
    let mut req = request();
    assert!(warming::schedule(&req).is_some());
    req.model["compat"] = Value::Null;
    assert!(warming::schedule(&req).is_none());
    req.options["reasoning"] = "off".into();
    assert!(warming::schedule(&req).is_some());
    req.model["api"] = "openai-responses".into();
    req.options["reasoning"] = "medium".into();
    assert!(warming::schedule(&req).is_some());
    let d = warming::evaluate(&req.model, 100000).unwrap();
    assert!((d.warm_cost - 0.0504).abs() < 1e-12);
    req.model["compat"] = json!({"supportsMaxOutputTokens": false});
    assert!(warming::schedule(&req).is_none());
    req.model["api"] = "openai-codex-responses".into();
    assert!(warming::schedule(&req).is_none());
}

#[derive(Clone, Copy)]
enum Behavior {
    Success,
    Pending,
    Error,
    Disconnected,
}

struct Fixture {
    warmer: CacheWarmer,
    send: DeltaStreamFn,
    calls: Arc<Mutex<Vec<Request>>>,
    recorded: Arc<Mutex<Vec<WarmUsage>>>,
}

impl Fixture {
    fn new(behavior: Behavior) -> Self {
        let calls = Arc::new(Mutex::new(vec![]));
        let recorded = Arc::new(Mutex::new(vec![]));
        let usage = recorded.clone();
        let warmer = CacheWarmer::new(WarmingMode::Streaming, move |e| {
            usage.lock().unwrap().push(e)
        });
        let seen = calls.clone();
        let send = warmer.wrap(callback(move |req: Request| {
            let warm = req.options["maxTokens"] == 1;
            let model = req.model.clone();
            seen.lock().unwrap().push(req);
            async move {
                if !warm {
                    return Ok(stream::iter([
                        ProviderEvent::start(&model),
                        ProviderEvent::Finish {
                            reason: StopReason::ToolUse,
                            usage: Some(json!({
                                "input": 40000,
                                "cacheRead": 55000,
                                "cacheWrite": 5000,
                                "output": 5
                            })),
                            provider_thinking_level: None,
                            error_message: None,
                        },
                    ])
                    .boxed());
                }
                let event = match behavior {
                    Behavior::Success => ProviderEvent::Done {
                        message: json!({
                            "role": "assistant",
                            "provider": "anthropic",
                            "model": "fixture",
                            "responseModel": "routed",
                            "stopReason": "length",
                            "content": [],
                            "usage": {
                                "input": 0,
                                "output": 1,
                                "cacheRead": 100000,
                                "totalTokens": 100001,
                                "cost": {"total": 0.100001}
                            }
                        }),
                    },
                    Behavior::Error => ProviderEvent::Error {
                        error: json!({
                            "role": "assistant",
                            "stopReason": "error",
                            "usage": {}
                        }),
                    },
                    Behavior::Disconnected => return Err("terminated".into()),
                    Behavior::Pending => return Ok(stream::pending().boxed()),
                };
                Ok(stream::iter([event]).boxed())
            }
        }));
        Self {
            warmer,
            send,
            calls,
            recorded,
        }
    }

    async fn send_real(&self, req: Request) {
        let mut stream = (self.send)(req).await.unwrap();
        assert!(matches!(
            stream.next().await,
            Some(ProviderEvent::Start { .. })
        ));
        assert!(matches!(
            stream.next().await,
            Some(ProviderEvent::Finish {
                reason: StopReason::ToolUse,
                ..
            })
        ));
    }

    async fn tool_wait(&self, req: Request) {
        self.warmer
            .run(async {
                self.send_real(req).await;
                pending::<()>().await;
            })
            .await;
    }

    fn total_calls(&self) -> usize {
        self.calls.lock().unwrap().len()
    }

    fn warm_signal(&self) -> tokio_util::sync::CancellationToken {
        self.calls.lock().unwrap()[1].signal.clone()
    }
}

#[tokio::test(start_paused = true)]
async fn repeats_profitable_refreshes_during_tool_wait_without_touching_real_requests() {
    let f = Fixture::new(Behavior::Success);
    let req = request();
    let original = req.signal.clone();
    assert_eq!(f.warmer.status(), WarmingStatus::Idle);
    let mut run = Box::pin(f.tool_wait(req));
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(f.warmer.status(), WarmingStatus::Scheduled);
    for i in 1..=2 {
        advance(Duration::from_secs(10)).await;
        assert!(futures::poll!(&mut run).is_pending());
        assert_eq!(f.total_calls(), i + 1);
        let entries = f.recorded.lock().unwrap();
        assert_eq!(entries.len(), i);
        assert_eq!(entries[i - 1].model, "routed");
        assert_eq!(entries[i - 1].provider, "anthropic");
        assert_eq!(entries[i - 1].usage["output"], 1);
        assert_eq!(entries[i - 1].usage["cost"]["total"], 0.100001);
    }
    drop(run);
    assert_eq!(f.warmer.status(), WarmingStatus::Idle);
    assert!(!original.is_cancelled());
    let seen = f.calls.lock().unwrap();
    assert_eq!(seen[0].options["maxTokens"], 8192);
    for warm in &seen[1..] {
        assert_eq!(
            warm.options,
            json!({
                "maxTokens": 1,
                "maxRetries": 0,
                "reasoning": "high",
                "sessionId": "s",
                "disableContinuation": true
            })
        );
        assert_eq!(warm.model, seen[0].model);
        assert_eq!(warm.messages.to_vec(), seen[0].messages.to_vec());
        assert!(warm.signal.is_cancelled());
    }
}

#[tokio::test(start_paused = true)]
async fn no_dispatch_when_timer_wakes_after_expiry_margin() {
    let f = Fixture::new(Behavior::Success);
    let mut req = request();
    req.model["promptCache"]["short"] = 300.into();
    let mut run = Box::pin(f.tool_wait(req));
    assert!(futures::poll!(&mut run).is_pending());
    advance(Duration::from_millis(285_001)).await;
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(f.warmer.status(), WarmingStatus::Expired);
    assert_eq!(f.total_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn unavailable_unsupported_uneconomic_and_over_limit_requests_are_never_replayed() {
    for status in [
        WarmingStatus::Unavailable,
        WarmingStatus::Unsupported,
        WarmingStatus::Uneconomic,
        WarmingStatus::Stopped,
        WarmingStatus::Off,
    ] {
        let mut req = request();
        let f = Fixture::new(Behavior::Success);
        match status {
            WarmingStatus::Unavailable => {
                req.model["cost"] = json!({
                    "input": 0,
                    "output": 0,
                    "cacheRead": 0,
                    "cacheWrite": 0
                })
            }
            WarmingStatus::Unsupported => req.model["promptCache"] = Value::Null,
            WarmingStatus::Uneconomic => {
                req.model["cost"] = json!({
                    "input": 1,
                    "output": 1,
                    "cacheRead": 1,
                    "cacheWrite": 1
                })
            }
            WarmingStatus::Stopped => req.model["promptCache"]["short"] = 86400.into(),
            WarmingStatus::Off => f.warmer.set_mode(WarmingMode::Off),
            _ => unreachable!(),
        }
        let mut run = Box::pin(f.tool_wait(req));
        assert!(futures::poll!(&mut run).is_pending());
        if status == WarmingStatus::Uneconomic {
            assert_eq!(f.warmer.status(), WarmingStatus::Scheduled)
        }
        advance(Duration::from_secs(10)).await;
        assert!(futures::poll!(&mut run).is_pending());
        assert_eq!(f.warmer.status(), status);
        assert_eq!(f.total_calls(), 1);
    }
}

#[tokio::test(start_paused = true)]
async fn no_refresh_survives_run_cancellation_disable_replacement_or_shutdown() {
    for stop in ["abort", "disable", "replace", "cancel", "drop"] {
        let f = Fixture::new(Behavior::Pending);
        let request1 = request();
        let real = request1.signal.clone();
        let mut run = Box::pin(f.tool_wait(request1));
        assert!(futures::poll!(&mut run).is_pending());
        advance(Duration::from_secs(10)).await;
        assert!(futures::poll!(&mut run).is_pending());
        assert_eq!(f.warmer.status(), WarmingStatus::Refreshing);
        let signal = f.warm_signal();
        assert!(!signal.is_cancelled());
        match stop {
            "abort" => real.cancel(),
            "disable" => f.warmer.set_mode(WarmingMode::Off),
            "replace" => f.send_real(request()).await,
            "cancel" => f.warmer.cancel(),
            _ => drop(run),
        }
        assert!(signal.is_cancelled(), "{stop}");
        assert_eq!(real.is_cancelled(), stop == "abort");
        assert!(f.recorded.lock().unwrap().is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn completing_the_agent_aborts_an_inflight_warm() {
    let f = Fixture::new(Behavior::Pending);
    let (finish, done) = tokio::sync::oneshot::channel::<()>();
    let run = f.warmer.run(async {
        f.send_real(request()).await;
        done.await.unwrap();
        42
    });
    tokio::pin!(run);
    assert!(futures::poll!(&mut run).is_pending());
    advance(Duration::from_secs(10)).await;
    assert!(futures::poll!(&mut run).is_pending());
    finish.send(()).unwrap();
    assert_eq!(run.await, 42);
    assert!(f.warm_signal().is_cancelled());
    assert!(f.recorded.lock().unwrap().is_empty());
    assert_eq!(f.warmer.status(), WarmingStatus::Idle);
}

#[tokio::test(start_paused = true)]
async fn failed_and_disconnected_refreshes_do_not_record_usage_or_fail_the_agent() {
    for behavior in [Behavior::Error, Behavior::Disconnected] {
        let f = Fixture::new(behavior);
        let mut run = Box::pin(f.tool_wait(request()));
        assert!(futures::poll!(&mut run).is_pending());
        advance(Duration::from_secs(10)).await;
        assert!(futures::poll!(&mut run).is_pending());
        assert_eq!(f.total_calls(), 2);
        assert!(f.recorded.lock().unwrap().is_empty());
        assert_eq!(f.warmer.status(), WarmingStatus::Scheduled);
    }
}

#[tokio::test(start_paused = true)]
async fn refreshes_do_not_reset_the_one_hour_safety_horizon() {
    let f = Fixture::new(Behavior::Success);
    let mut req = request();
    req.options["cacheRetention"] = "long".into();
    let mut run = Box::pin(f.tool_wait(req));
    assert!(futures::poll!(&mut run).is_pending());
    advance(Duration::from_secs(3240)).await;
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(f.warmer.status(), WarmingStatus::Stopped);
    advance(Duration::from_secs(3240)).await;
    assert!(futures::poll!(&mut run).is_pending());
    assert_eq!(f.total_calls(), 2);
}
