use super::*;

fn num(value: &Value) -> f64 {
    value.as_f64().unwrap_or_default()
}
fn ms(n: f64) -> Value {
    json!(n.round() as i64)
}
fn close(state: &mut Value, at: f64) {
    if let Some(start) = state["windowStart"].as_f64() {
        let covered = (at.min(num(&state["windowEnd"])) - start).max(0.0);
        state["covered"] = json!(num(&state["covered"]) + covered);
        state["windowStart"] = Value::Null;
    }
}
fn add(state: &mut Value, key: &str, n: u64) {
    state[key] = json!(state[key].as_u64().unwrap_or_default().saturating_add(n));
}

fn event(s: &mut Value, at: f64, kind: &str, item_type: &str) {
    if s["firstEventMs"].is_null() {
        s["firstEventMs"] = ms(at - num(&s["start"]));
    }
    let item = kind.starts_with("item.") || kind.starts_with("item/");
    if item
        && s["firstModelItemMs"].is_null()
        && (matches!(item_type, "agent_message" | "agentMessage" | "reasoning")
            || kind.starts_with("item/agentMessage/")
            || kind.starts_with("item/reasoning/"))
    {
        s["firstModelItemMs"] = ms(at - num(&s["start"]));
    }
    if item || matches!(kind, "turn.completed" | "turn.failed" | "turn/completed") {
        close(s, at);
    }
}

pub(super) fn advance(a: &Value) -> Value {
    let at = num(&a["at"]);
    let mut s = if a["state"].is_object() {
        a["state"].clone()
    } else {
        json!({"start":a["start"],"announced":0,"covered":0,"retries429":0,"retries503":0})
    };
    // The host captures timestamps immediately and sends at most 64 bounded
    // event labels. Once the first model item and all open windows are known,
    // later events affect only the host counters until the next retry.
    for row in array(&a["batch"]) {
        event(&mut s, num(&row[0]), text(&row[1]), text(&row[2]));
        if !s["firstModelItemMs"].is_null() && s["windowStart"].is_null() {
            break;
        }
    }
    match text(&a["op"]) {
        "batch" => {}
        "retry" => {
            close(&mut s, at);
            s["windowStart"] = json!(at);
            s["windowEnd"] = json!(at + num(&a["waitMs"]));
            add(&mut s, "announced", count(&a["waitMs"]).unwrap_or_default());
            match count(&a["status"]) {
                Some(429) => add(&mut s, "retries429", 1),
                Some(503) => add(&mut s, "retries503", 1),
                _ => (),
            }
        }
        "finish" => {
            close(&mut s, at);
            let elapsed = ms(at - num(&s["start"]));
            let mut row = json!({"outcome":a["outcome"],"elapsedMs":elapsed,"events":a["events"],"reconnectNotices":a["reconnects"],
                "observed429Retries":s["retries429"],"observed503Retries":s["retries503"],"announcedRetryMs":s["announced"],
                "observedRetryWindowMs":ms(num(&s["covered"]))});
            for key in ["firstEventMs", "firstModelItemMs"] {
                if let Some(value) = s.get(key) {
                    row[key] = value.clone();
                }
            }
            let usage = &a["usage"];
            if let (Some(input), Some(output)) = (
                count(&usage["input_tokens"]),
                count(&usage["output_tokens"]),
            ) {
                row["totalInputTokens"] = json!(input);
                row["outputTokens"] = json!(output);
                if let Some(cached) = count(&usage["cached_input_tokens"]).filter(|n| *n <= input) {
                    row["cachedInputTokens"] = json!(cached);
                }
            }
            return row;
        }
        _ => return Value::Null,
    }
    s["track"] = json!(s["firstModelItemMs"].is_null() || !s["windowStart"].is_null());
    s
}
