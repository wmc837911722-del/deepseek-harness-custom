use super::*;
use regex::Regex;
use std::sync::LazyLock;
pub(super) const MAX_WAIT: u64 = 600_000;

// Match only the CLI's complete retry log format. Arbitrary diagnostics must
// neither extend a turn nor influence the Harness-level retry policy.
fn retry_facts(line: &str) -> Option<Value> {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?-u:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?)Z +WARN +codex_core::responses_retry: stream disconnected - retrying sampling request \(([0-9]{1,2})/([0-9]{1,2}) in ([0-9]{1,10}(?:\.[0-9]{1,9})?)(s|ms|µs|ns)\)\.\.\. turn_id=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) retries=([0-9]+) max_retries=([0-9]+) sampling_error=").unwrap()
    });
    static TRANSIENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:exceeded retry limit, last status: |unexpected status )(429|503)(?: Too Many Requests| Service Unavailable)?(?:$|:|,)").unwrap()
    });
    if line.len() > 4096 {
        return None;
    }
    let line = line.trim_end_matches(js_space);
    let m = PREFIX.captures(line)?;
    let attempt = m[1].parse::<u64>().ok()?;
    if m[1] != m[6] || m[2] != m[7] || attempt == 0 || attempt > m[2].parse().ok()? {
        return None;
    }
    let error = &line[m.get(0)?.end()..];
    let status = TRANSIENT.captures(error)?[1].parse::<u64>().ok()?;
    let lower = error.to_ascii_lowercase();
    if ["quota", "billing", "balance", "funds"]
        .iter()
        .any(|s| lower.contains(s))
    {
        return None;
    }
    let factor = match &m[4] {
        "s" => 1000.0,
        "ms" => 1.0,
        "µs" => 0.001,
        _ => 0.000001,
    };
    let wait = (m[3].parse::<f64>().ok()? * factor).ceil() as u64;
    Some(json!({"attempt":attempt,"turn":&m[5],"status":status,"waitMs":wait}))
}

fn error_body(msg: &str, wire: bool) -> Option<Value> {
    let body = if wire { &msg[msg.find('{')?..] } else { msg };
    if !body.starts_with('{') || body.encode_utf16().take(16385).count() > 16384 {
        return None;
    }
    let parse = |s: &str| serde_json::from_str::<Value>(s).ok();
    let parsed = parse(body).or_else(|| {
        if wire {
            parse(body.rsplit_once(", url: ")?.0)
        } else {
            None
        }
    })?;
    parsed.get("error").cloned()
}
fn classify(details: &Value) -> Value {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^(?:unexpected status |exceeded retry limit, last status: )([1-5][0-9]{2})(?-u:\b)",
        )
        .unwrap()
    });
    static BILLING: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)insufficient[_ ](?:quota|balance|funds)|billing").unwrap()
    });
    let message = text(&details["message"]).trim_matches(js_space);
    let code = text(&details["code"]);
    let raw = if details["status"].is_null() {
        &details["statusCode"]
    } else {
        &details["status"]
    };
    let wire = PREFIX
        .captures(message)
        .and_then(|m| m[1].parse::<u64>().ok());
    let status = wire.or_else(|| {
        let s = text(raw);
        count(raw)
            .or_else(|| {
                (s.len() == 3 && s.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| s.parse().ok())
                    .flatten()
            })
            .filter(|n| (100..=599).contains(n))
    });
    let reported = error_body(message, wire.is_some()).unwrap_or_default();
    let codes = [
        code,
        text(&details["type"]),
        text(&reported["code"]),
        text(&reported["type"]),
    ];
    if codes.iter().any(|s| {
        matches!(
            *s,
            "insufficient_quota"
                | "insufficient_balance"
                | "insufficient_funds"
                | "billing_hard_limit_reached"
        )
    }) || message == "Quota exceeded. Check your plan and billing details."
    {
        return json!({"classification":"quota"});
    }
    if codes.contains(&"context_length_exceeded") {
        return json!({"classification":"context-window"});
    }
    if codes.contains(&"model_not_found") {
        return json!({"classification":"unknown-model"});
    }
    let class = match status {
        Some(401 | 403) => "authentication",
        Some(429) => "rate-limit",
        Some(408 | 500..=599) => "upstream",
        None if matches!(
            code,
            "invalid_api_key" | "authentication_error" | "permission_denied"
        ) =>
        {
            return json!({"classification":"authentication"})
        }
        None if code == "rate_limit_exceeded" => return json!({"classification":"rate-limit"}),
        _ if matches!(
            code,
            "ECONNREFUSED"
                | "ECONNRESET"
                | "ECONNABORTED"
                | "ETIMEDOUT"
                | "EAI_AGAIN"
                | "ENETDOWN"
                | "ENETUNREACH"
                | "EHOSTUNREACH"
                | "ERR_STREAM_PREMATURE_CLOSE"
                | "UND_ERR_CONNECT_TIMEOUT"
                | "UND_ERR_HEADERS_TIMEOUT"
                | "UND_ERR_BODY_TIMEOUT"
                | "UND_ERR_SOCKET"
        ) =>
        {
            return json!({"classification":"network"})
        }
        _ if message.starts_with("stream disconnected before completion:") => {
            return json!({"classification":"stream-disconnected"})
        }
        _ => return json!({"classification":"unknown"}),
    };
    json!({"classification":class,"status":status,"wireStatus":wire.filter(|_|!BILLING.is_match(message))})
}
fn report(a: &Value) -> Value {
    let state = &a["state"];
    let phase = text(&state["phase"]);
    let last = &state["last"];
    let limited = truthy(&state["deadline"]);
    let mut class = text(&a["classification"]);
    let mut status = &a["status"];
    if class == "stall" && limited {
        status = &last["status"];
        class = if status == 429 {
            "rate-limit"
        } else {
            "upstream"
        };
    }
    let stalled = format!(
        "Codex CLI stopped after {} seconds without model progress reported by the CLI.",
        (num(&a["idleMs"]) / 1000.0).ceil()
    );
    let (code, reason) = match class {
        "stall" => ("CODEX_CLI_STALLED", stalled.as_str()),
        "authentication" => (
            "CODEX_CLI_AUTH",
            "Codex CLI reported an authentication or access failure.",
        ),
        "rate-limit" => (
            "CODEX_CLI_THROTTLED",
            "Codex CLI reported request throttling.",
        ),
        "quota" => ("CODEX_CLI_QUOTA", "Codex CLI reported insufficient quota."),
        "context-window" => (
            "CONTEXT_WINDOW_EXCEEDED",
            "Codex CLI reported that the model context window was exceeded.",
        ),
        "unknown-model" => (
            "UNKNOWN_MODEL",
            "Codex CLI reported that the requested model was not found.",
        ),
        "upstream" => (
            "CODEX_CLI_UPSTREAM",
            "Codex CLI reported an upstream HTTP failure.",
        ),
        "stream-disconnected" => (
            "CODEX_CLI_STREAM",
            "Codex CLI reported that the response stream ended before completion.",
        ),
        "network" => (
            "CODEX_CLI_NETWORK",
            "Codex CLI reported a transport failure.",
        ),
        "exit" => (
            "CODEX_CLI_EXITED",
            "Codex CLI did not complete the model turn before exiting.",
        ),
        "protocol-eof" => (
            "CODEX_CLI_PROTOCOL_EOF",
            "Codex CLI closed its output before reporting a terminal turn event.",
        ),
        "unexpected-tool" => (
            "CODEX_CLI_UNEXPECTED_TOOL",
            "Codex unexpectedly used an internal tool. Check CLI compatibility.",
        ),
        "invalid-reply" => (
            "INVALID_RESPONSE",
            "Codex CLI completed without a valid structured reply.",
        ),
        _ => (
            "CODEX_CLI_TURN_FAILED",
            "Codex CLI reported a failed model turn.",
        ),
    };
    let wait = if limited && status == &last["status"] {
        format!(" Provider returned {status} and requested {} seconds before retry. Local retry-wait budget exceeded.",(num(&last["waitMs"])/1000.0).ceil())
    } else {
        String::new()
    };
    let elapsed = num(&a["elapsedMs"]).round() as u64;
    let events = &a["events"];
    let reconnects = &a["reconnects"];
    let mut failure=fault(code,format!("{reason}{wait} Stage: {phase}. Elapsed: {elapsed} ms. CLI events: {events}. Reconnect notices: {reconnects}."));
    let mut facts = json!({"classification":class,"phase":phase,"elapsedMs":elapsed,"events":events,"reconnects":reconnects});
    if status.is_number() {
        facts["status"] = status.clone();
    }
    if last.is_object() {
        facts["lastRetryStatus"] = last["status"].clone();
        facts["lastRetryWaitMs"] = last["waitMs"].clone();
    }
    failure["diagnostics"] = facts;
    // Only a verified wire prefix may trigger a replay of the entire Bot turn.
    if a["wireStatus"].is_number() {
        failure["status"] = a["wireStatus"].clone();
    }
    failure
}
fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}
fn backoff(a: &Value) -> Value {
    let facts = &a["facts"];
    let mut state = a["state"].clone();
    let last = &state["last"];
    if truthy(&state["deadline"])
        || (last.is_object()
            && (last["turn"] != facts["turn"] || num(&facts["attempt"]) <= num(&last["attempt"])))
    {
        return Value::Null;
    }
    state["last"] = facts.clone();
    state["phase"] = json!("upstream-backoff");
    let wait = num(&facts["waitMs"]);
    let allowed = num(&state["allowed"]) + wait;
    if allowed > MAX_WAIT as f64 {
        // Keep a bounded grace interval for a terminal provider error.
        state["deadline"] = json!(num(&a["at"]) + num(&a["idleMs"]).min(num(&a["graceMs"])));
        state["waitUntil"] = json!(0);
    } else {
        state["allowed"] = json!(allowed);
        state["waitUntil"] = json!(num(&a["at"]) + wait);
    }
    state
}

fn line(a: &Value) -> Value {
    static RECONNECT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^Reconnecting\.\.\. [0-9]+/[0-9]+(?:\s|$)").unwrap());
    let event: Value = serde_json::from_str(text(&a["line"])).unwrap_or_default();
    let Some(kind) = event["type"].as_str() else {
        return Value::Null;
    };
    let item = text(&event["item"]["type"]);
    let mut out = json!({"type":kind,"itemType":item});
    let mut state = a["state"].clone();
    if matches!(
        item,
        "command_execution" | "file_change" | "mcp_tool_call" | "web_search" | "collab_tool_call"
    ) {
        out["failure"] = json!({"classification":"unexpected-tool"});
    } else if kind == "turn.failed" {
        out["failure"] = classify(&event["error"]);
    } else if kind == "turn.completed" {
        out["completed"] = json!(true);
        out["usage"] = event["usage"].clone();
    } else if kind == "error" && RECONNECT.is_match(text(&event["message"])) {
        state["phase"] = json!("reconnecting");
        out["reconnect"] = json!(true);
    } else if matches!(kind, "thread.started" | "turn.started") || kind.starts_with("item.") {
        if kind.starts_with("item.") {
            state["waitUntil"] = json!(0);
            state["deadline"] = json!(0);
        }
        if num(&a["at"]) >= num(&state["waitUntil"]) && !truthy(&state["deadline"]) {
            state["phase"] = json!(if kind == "thread.started" {
                "turn-start"
            } else {
                "model"
            });
        }
        out["progress"] = json!(true);
        if kind == "item.completed" && item == "agent_message" {
            out["answer"] = event["item"]["text"].clone();
        }
    }
    out["state"] = state;
    out
}
pub(super) fn dispatch(a: &Value) -> Value {
    match text(&a["op"]) {
        "facts" => retry_facts(text(&a["line"])).unwrap_or_default(),
        "backoff" => backoff(a),
        "line" => line(a),
        "report" => report(a),
        "delay" => {
            let now = num(&a["at"]);
            let state = &a["state"];
            let delay = if truthy(&state["deadline"]) {
                (num(&state["deadline"]) - now).max(0.0)
            } else {
                num(&a["idleMs"]) + (num(&state["waitUntil"]) - now).max(0.0)
            };
            json!(delay.ceil().min(2147483647.0) as u64)
        }
        _ => Value::Null,
    }
}
