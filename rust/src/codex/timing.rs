use super::*;

fn num(value: &Value) -> f64 {
    value.as_f64().unwrap_or_default()
}

fn ms(n: f64) -> i64 {
    n.round() as i64
}

// A turn is local to the caller. Keep the measurements in scalars while
// inspecting a batch; only retries and full batches need to return state.
#[derive(Default)]
struct Timing {
    start: f64,
    first_event: Option<i64>,
    first_model: Option<i64>,
    window: Option<f64>,
    end: f64,
    covered: f64,
    announced: u64,
    retries_429: u64,
    retries_503: u64,
}

impl Timing {
    fn load(start: &Value, s: &Value) -> Self {
        if !s.is_object() {
            return Self {
                start: num(start),
                ..Self::default()
            };
        }
        Self {
            start: num(&s["start"]),
            first_event: s["firstEventMs"].as_i64(),
            first_model: s["firstModelItemMs"].as_i64(),
            window: s["windowStart"].as_f64(),
            end: num(&s["windowEnd"]),
            covered: num(&s["covered"]),
            announced: s["announced"].as_u64().unwrap_or_default(),
            retries_429: s["retries429"].as_u64().unwrap_or_default(),
            retries_503: s["retries503"].as_u64().unwrap_or_default(),
        }
    }

    fn close(&mut self, at: f64) {
        if let Some(start) = self.window.take() {
            self.covered += (at.min(self.end) - start).max(0.0);
        }
    }

    fn event(&mut self, at: f64, kind: &str, item_type: &str) {
        if self.first_event.is_none() {
            self.first_event = Some(ms(at - self.start));
        }
        let item = kind.starts_with("item.") || kind.starts_with("item/");
        if item
            && self.first_model.is_none()
            && (matches!(item_type, "agent_message" | "agentMessage" | "reasoning")
                || kind.starts_with("item/agentMessage/")
                || kind.starts_with("item/reasoning/"))
        {
            self.first_model = Some(ms(at - self.start));
        }
        if item || matches!(kind, "turn.completed" | "turn.failed" | "turn/completed") {
            self.close(at);
        }
    }

    fn retry(&mut self, at: f64, status: &Value, wait_ms: &Value) {
        self.close(at);
        self.window = Some(at);
        self.end = at + num(wait_ms);
        self.announced = self
            .announced
            .saturating_add(count(wait_ms).unwrap_or_default());
        match count(status) {
            Some(429) => self.retries_429 = self.retries_429.saturating_add(1),
            Some(503) => self.retries_503 = self.retries_503.saturating_add(1),
            _ => (),
        }
    }
}

// Private wire format shared with timing.mjs. A dense array avoids building a
// JSON map for each request and final row. State is returned only on a flush.
pub(super) fn advance(a: &Value) -> Value {
    let [op, start, state, batch, args @ ..] = array(a) else {
        return Value::Null;
    };
    let mut s = Timing::load(start, state);
    for row in array(batch) {
        s.event(num(&row[0]), text(&row[1]), text(&row[2]));
        if s.first_model.is_some() && s.window.is_none() {
            break;
        }
    }
    match (text(op), args) {
        ("batch", []) => {}
        ("retry", [at, status, wait_ms]) => s.retry(num(at), status, wait_ms),
        ("finish", [at, outcome, events, reconnects, usage]) => {
            s.close(num(at));
            let tokens = count(&usage["input_tokens"])
                .zip(count(&usage["output_tokens"]))
                .map(|(input, output)| {
                    let cached = count(&usage["cached_input_tokens"]).filter(|n| *n <= input);
                    (input, output, cached)
                });
            return json!([
                outcome,
                ms(num(at) - s.start),
                events,
                reconnects,
                s.retries_429,
                s.retries_503,
                s.announced,
                ms(s.covered),
                s.first_event,
                s.first_model,
                tokens
            ]);
        }
        _ => return Value::Null,
    }
    json!({"start":s.start, "covered":s.covered, "announced":s.announced,
        "retries429":s.retries_429, "retries503":s.retries_503,
        "firstEventMs":s.first_event,"firstModelItemMs":s.first_model,
        "windowStart":s.window, "windowEnd":s.end,
        "track":s.first_model.is_none() || s.window.is_some()})
}

// Wire dictionary only. Unknown labels and retries still use advance(). Both
// paths classify events through Timing::event and validate tokens in Rust.
pub(super) const LABELS: &[&str] = &[
    "",
    "item.started",
    "item.completed",
    "turn.started",
    "turn.completed",
    "item/started",
    "item/completed",
    "turn/started",
    "turn/completed",
    "item/agentMessage/delta",
    "item/reasoning/delta",
    "command_execution",
    "agent_message",
    "agentMessage",
    "reasoning",
    "commandExecution",
    "error",
];

#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)] // export names only
#[unsafe(no_mangle)]
pub extern "C" fn codex_timing(
    start: f64,
    end: f64,
    events: usize,
    input: f64,
    output: f64,
    cached: f64,
) -> usize {
    crate::wasm::BUFFER.with_borrow_mut(|buf| {
        // The caller reserves a minimum of 6 doubles for the result.
        if events > 64 || buf.len() < (events * 10).max(48) {
            return 0;
        }
        let mut timer = Timing {
            start,
            ..Timing::default()
        };
        for slot in buf.chunks_exact(10).take(events) {
            let (Some(kind), Some(item)) =
                (LABELS.get(slot[8] as usize), LABELS.get(slot[9] as usize))
            else {
                return 0;
            };
            timer.event(
                f64::from_le_bytes(slot[..8].try_into().unwrap()),
                kind,
                item,
            );
            if timer.first_model.is_some() {
                break;
            }
        }
        let mut result = [
            ms(end - start) as f64,
            timer.first_event.map_or(f64::NAN, |n| n as f64),
            timer.first_model.map_or(f64::NAN, |n| n as f64),
            f64::NAN,
            f64::NAN,
            f64::NAN,
        ];
        if let (Some(i), Some(o)) = (token_count(input), token_count(output)) {
            result[3] = i as f64;
            result[4] = o as f64;
            if let Some(c) = token_count(cached).filter(|c| *c <= i) {
                result[5] = c as f64;
            }
        }
        for (slot, n) in buf.chunks_exact_mut(8).zip(result) {
            slot.copy_from_slice(&n.to_le_bytes());
        }
        1
    })
}
