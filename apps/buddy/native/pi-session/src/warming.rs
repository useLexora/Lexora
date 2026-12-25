//! Retain only replay policy and model pricing. The session host owns the
//! provider stream, scoped credentials, abort signal and event-loop timer.
use lexora_pi_coding_agent::warming::{self, HORIZON, Schedule};
use napi::{Error, Result};
use napi_derive::napi;
use serde_json::Value;

#[napi]
pub struct NativeCachePolicy {
    model: Value,
    schedule: Option<Schedule>,
}

#[napi(object)]
pub struct WarmWindow {
    pub delay_ms: f64,
    pub margin_ms: f64,
}

#[napi(object)]
pub struct Estimate {
    pub warm_cost: f64,
    pub miss_cost: f64,
    pub expected_savings: f64,
    pub profitable: bool,
}

#[napi]
impl NativeCachePolicy {
    #[napi(constructor)]
    pub fn new(
        model: String,
        reasoning: String,
        retention: String,
        subscription: bool,
    ) -> Result<Self> {
        let model = serde_json::from_str(&model).map_err(|e| Error::from_reason(e.to_string()))?;
        let schedule = warming::schedule_for(&model, &reasoning, &retention, subscription);
        Ok(Self { model, schedule })
    }

    #[napi]
    pub fn window(&self, age_ms: f64) -> Option<WarmWindow> {
        let schedule = self.schedule?;
        let delay_ms = schedule.delay.as_millis() as f64;
        let remaining = HORIZON.as_millis() as f64 - age_ms - delay_ms;
        (age_ms >= 0.0 && remaining >= 0.0).then(|| WarmWindow {
            delay_ms,
            margin_ms: (schedule.margin.as_millis() as f64).min(remaining),
        })
    }

    #[napi]
    pub fn estimate(&self, tokens: f64) -> Option<Estimate> {
        let value = tokens;
        if value.fract() != 0.0 || !(1.0..=9_007_199_254_740_991.0).contains(&value) {
            return None;
        }
        let decision = warming::evaluate(&self.model, value as u64)?;
        Some(Estimate {
            warm_cost: decision.warm_cost,
            miss_cost: decision.miss_cost,
            expected_savings: decision.expected_savings,
            profitable: decision.profitable(),
        })
    }
}
