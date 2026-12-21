//! Recovery policy for idle workers and requesters. Only metadata crosses
//! the bridge. Group first so the host need not inspect unsettled sessions.
use super::{list, on, text};
use regex::Regex;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::LazyLock};

const DELAYS: [u32; 3] = [15_000, 30_000, 60_000];
const STALL_MINUTES: f64 = 20.;
const SETTLED: [&str; 4] = ["done", "failed", "stopped", "stalled"];
const MINUTE: f64 = 60_000.;

fn transient(code: f64) -> bool {
    code == 408. || code == 429. || (500.0..=599.0).contains(&code)
}
fn permanent(s: &str) -> bool {
    static PERMANENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)insufficient[_ ](?:quota|balance|funds)|billing").unwrap()
    });
    PERMANENT.is_match(s)
}

fn verdict_text(s: &str) -> Option<bool> {
    static STATUS: LazyLock<[Regex; 2]> = LazyLock::new(|| {
        [
        Regex::new(r"(?i-u)\b(?:status(?:\s+code)?|http(?:/\d(?:\.\d)?)?|error|code)\s*[:=]?\s*(\d{3})\b").unwrap(),
        Regex::new(r"(?-u)^\s*(?:[A-Za-z]*Error:\s*)?(\d{3})\b").unwrap(),
    ]
    });
    static TRANSIENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
        r"(?i-u)\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|EPIPE|EAI_AGAIN|ENETDOWN|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+)\b|",
        r"connection (?:was )?(?:refused|reset|closed|aborted|timed out)|socket hang up|\btimed out\b|\btimeout\b|",
        r"rate(?u:.)?limit|too many requests|overloaded|service unavailable|bad gateway|gateway time-?out|internal server error|temporarily unavailable|fetch failed|network error|premature close"
    )).unwrap()
    });
    if permanent(s) {
        return Some(false);
    }
    for re in STATUS.iter() {
        if let Some(code) = re
            .captures(s)
            .and_then(|c| c[1].parse::<u16>().ok())
            .filter(|n| (100..=599).contains(n))
        {
            return Some(transient(code as f64));
        }
    }
    TRANSIENT.is_match(s).then_some(true)
}

fn verdict(e: &Value) -> Option<bool> {
    if let Some(s) = e.as_str() {
        return verdict_text(s);
    }
    if let Some(n) = e.as_f64() {
        return Some(transient(n));
    }
    if !e.is_object() {
        return None;
    }
    if e["name"] == "AbortError"
        || ["code", "type", "message"]
            .iter()
            .any(|k| permanent(text(&e[*k])))
    {
        return Some(false);
    }
    if let Some(n) = e["status"]
        .as_f64()
        .filter(|n| n.fract() == 0. && (100.0..=599.).contains(n))
    {
        return Some(transient(n));
    }
    if let Some(n) = e["code"].as_f64().filter(|n| (100.0..=599.).contains(n)) {
        return Some(transient(n));
    }
    let code = text(&e["code"]);
    if matches!(
        code.to_ascii_uppercase().as_str(),
        "ECONNREFUSED"
            | "ECONNRESET"
            | "ECONNABORTED"
            | "ETIMEDOUT"
            | "ESOCKETTIMEDOUT"
            | "EPIPE"
            | "EAI_AGAIN"
            | "ENETDOWN"
            | "ENETUNREACH"
            | "EHOSTDOWN"
            | "EHOSTUNREACH"
            | "ERR_STREAM_PREMATURE_CLOSE"
            | "UND_ERR_CONNECT_TIMEOUT"
            | "UND_ERR_HEADERS_TIMEOUT"
            | "UND_ERR_BODY_TIMEOUT"
            | "UND_ERR_SOCKET"
    ) || e["name"] == "TimeoutError"
    {
        return Some(true);
    }
    let said = verdict_text(text(&e["message"]));
    if said == Some(false) {
        return said;
    }
    verdict(&e["cause"])
        .or_else(|| verdict(&e["error"]))
        .or(said)
        .or_else(|| verdict_text(code))
}
fn empty(e: &Value) -> bool {
    e.is_object()
        && (e["code"] == "EMPTY_RESPONSE"
            || ["failure", "error", "cause"].iter().any(|k| empty(&e[*k])))
}

fn latest(a: &Value, keys: &[&str]) -> Option<f64> {
    keys.iter().filter_map(|k| a[*k].as_f64()).reduce(f64::max)
}
fn check(a: &Value) -> Value {
    let minutes = a["minutes"]
        .as_f64()
        .filter(|n| *n != 0.)
        .unwrap_or(STALL_MINUTES)
        .max(1.);
    let now = a["now"].as_f64().unwrap_or_default();
    let mut out = Vec::new();
    for t in list(&a["items"]) {
        if !on(&t["id"])
            || t["stage"] != "working"
            || on(&t["ended"])
            || on(&t["archived"])
            || t["agent"] != "idle"
            || t["jobs"].as_f64().is_some_and(|n| n > 0.)
        {
            continue;
        }
        let reply = latest(t, &["report", "human", "requester"]);
        let pending = t["nudged"]
            .as_f64()
            .filter(|n| reply.is_none_or(|r| r <= *n));
        let (kind, from) = if let Some(at) = pending {
            ("stall", Some(at))
        } else {
            (
                "nudge",
                latest(
                    t,
                    &[
                        "event",
                        "report",
                        "human",
                        "requester",
                        "started",
                        "created",
                    ],
                ),
            )
        };
        if let Some(s) = from.filter(|s| now - *s >= minutes * MINUTE) {
            out.push(json!({"kind":kind,"ticketId":t["id"],"quietMinutes":((now-s)/MINUTE).floor() as u64}));
        }
    }
    json!(out)
}

fn groups(items: &[Value]) -> Value {
    let mut groups = Vec::<Vec<&Value>>::new();
    let mut indices = HashMap::new();
    let mut ended = HashMap::new();
    for t in items {
        if !on(&t["id"]) {
            continue;
        }
        ended.insert(text(&t["id"]), on(&t["ended"]));
        if on(&t["archived"]) || t["kind"] != "session" || !on(&t["sessionId"]) {
            continue;
        }
        let i = *indices.entry(text(&t["sessionId"])).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[i].push(t);
    }
    let mut result = Vec::new();
    for batch in groups {
        let first = batch[0];
        if !batch.iter().all(|t| SETTLED.contains(&text(&t["stage"])))
            || ended.get(text(&first["parent"])) == Some(&true)
        {
            continue;
        }
        let tickets = batch
            .iter()
            .map(|t| {
                let at = latest(t, &["end", "stalled", "report"])
                    .or_else(|| latest(t, &["updated", "created"]));
                json!({"id":t["id"],"at":at})
            })
            .collect::<Vec<_>>();
        result
            .push(json!({"sessionId":first["sessionId"],"botId":first["botId"],"tickets":tickets}));
    }
    json!(result)
}

fn reminders(a: &Value) -> Value {
    let now = a["now"].as_f64().unwrap_or_default();
    let grace = a["grace"].as_f64().unwrap_or(MINUTE).max(0.);
    let mut out = Vec::new();
    for batch in list(&a["groups"]) {
        if batch["status"] != "idle" || on(&batch["ended"]) {
            continue;
        }
        let told = latest(batch, &["reported", "reminded"]);
        let mut ids = Vec::new();
        let mut last = None::<f64>;
        for t in list(&batch["tickets"]) {
            if let Some(at) = t["at"].as_f64() {
                if told.is_some_and(|v| v >= at) {
                    continue;
                }
                last = Some(last.map_or(at, |v| v.max(at)));
            }
            ids.push(&t["id"]);
        }
        if ids.is_empty() || last.is_some_and(|v| now - v < grace) {
            continue;
        }
        let mut record = json!({"sessionId":batch["sessionId"],"ticketIds":ids});
        if on(&batch["botId"]) {
            record["botId"] = batch["botId"].clone();
        }
        out.push(record);
    }
    json!(out)
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "rules" => {
            json!({"RETRY_DELAYS_MS":DELAYS,"SETTLED_STAGES":SETTLED,"STALL_MINUTES":STALL_MINUTES})
        }
        "delay" => json!(DELAYS.get(a.as_f64().unwrap_or_default() as usize)),
        "transient" => json!(verdict(a) == Some(true)),
        "empty" => json!(empty(a)),
        "check" => check(a),
        "groups" => groups(list(a)),
        "remind" => reminders(a),
        _ => return Err("Unknown watchdog operation".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinguish_quota_from_retryable_failures() {
        for v in [
            json!(503),
            json!("HTTP/2 429"),
            json!({"cause":{"code":"ECONNRESET"}}),
            json!("rate limit"),
        ] {
            assert_eq!(verdict(&v), Some(true));
        }
        for v in [
            json!("HTTP 401 timeout"),
            json!({"code":429,"message":"Insufficient_quota"}),
            json!({"name":"AbortError","code":503}),
        ] {
            assert_eq!(verdict(&v), Some(false));
        }
    }
    #[test]
    fn watchdog_waits_for_an_idle_session_and_counts_answers() {
        let item = json!({"agent":"idle","stage":"working","id":"a","nudged":1,"human":2});
        assert_eq!(
            check(&json!({"minutes":1,"now":60001,"items":[item]})),
            json!([])
        );
        assert_eq!(
            check(&json!({"minutes":1,"now":60002,"items":[item]}))[0]["kind"],
            "nudge"
        );
    }
}
