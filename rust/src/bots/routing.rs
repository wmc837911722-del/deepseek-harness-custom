//! Chat delivery, turn isolation and conversation continuity. No message
//! content, session event bodies or participant records are required.
use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::HashSet;

fn number(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}

fn prefix(v: &str) -> Option<String> {
    let rest = v.strip_prefix('@')?;
    let n = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    if n == 0 || n > 32 || rest.starts_with('-') {
        return None;
    }
    if let Some(next) = rest[n..].chars().next() {
        if !(next.is_whitespace() && next != '\u{85}'
            || next == '\u{feff}'
            || ",，:：.。!?！？;；".contains(next))
        {
            return None;
        }
    }
    Some(rest[..n].to_ascii_lowercase())
}
fn address(a: &Value) -> Value {
    let roster = list(&a["roster"]);
    let find = |s: &str| roster.iter().position(|h| h == s);
    let direct = prefix(text(&a["prefix"])).and_then(|s| find(&s).map(|i| (i, s.len() + 1)));
    let mention = text(&a["mention"]);
    let markup =
        || find(&mention.strip_prefix('@').unwrap_or(mention).to_lowercase()).map(|i| (i, 0));
    match direct.or_else(|| if !mention.is_empty() { markup() } else { None }) {
        Some((index, skip)) => {
            json!({"index":index,"skip":skip,"to":if a["owner"]==index {"router"} else {"bot-home"}})
        }
        None => Value::Null,
    }
}

fn live(t: &Value) -> bool {
    on(t) && !on(&t["archived"]) && t["outcome"] != "stopped"
}
fn question(t: &Value) -> bool {
    !on(&t["ended"])
        && !on(&t["archived"])
        && t["status"] == "question"
        && number(&t["human"]).max(number(&t["requester"])) <= number(&t["at"])
}

fn inbound(a: &Value) -> Value {
    let strict = a["kind"] != "panel" && !on(&a["root"]) && !on(&a["custom"]);
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    for (idx, t) in list(&a["rows"]).iter().enumerate() {
        if !on(&t["matches"])
            || !t["live"].as_bool().unwrap_or_else(|| live(t))
            || (strict && !question(t))
            || !seen.insert(t["key"].as_u64())
        {
            continue;
        }
        targets.push(idx);
        // A bare whole-chat reply with two possible questions must go to the
        // router. Delivering to either (or both) would assume the addressee.
        if strict && targets.len() > 1 {
            return json!([]);
        }
    }
    json!(targets)
}

fn rotate(a: &Value) -> &'static str {
    if number(&a["tasks"]) <= 0. {
        return "";
    }
    let quiet = number(&a["quiet"]);
    let hours = number(&a["hours"]);
    if hours > 0. && quiet >= hours * 3_600_000. {
        return "idle";
    }
    let max = number(&a["max"]);
    if max > 0.
        && number(&a["prompt"]) >= max * 1000.
        && (a["trigger"] == "user" || a["trigger"] == "sweep" && quiet >= number(&a["wait"]))
    {
        return "context";
    }
    ""
}

fn sequence(a: &Value) -> Option<usize> {
    let at = a["at"].as_f64()?;
    let events = list(&a["events"]);
    let limit = at + number(&a["slack"]);
    let mine = events
        .iter()
        .take_while(|e| number(&e[0]) <= limit)
        .count()
        .checked_sub(1)?;
    if on(&a["person"]) {
        if let Some(own) = events
            .iter()
            .position(|e| e[1] == "user/message" && number(&e[0]) >= at - 50.)
        {
            return Some(
                events[own..]
                    .iter()
                    .position(|e| e[1] == "turn/end")
                    .map_or(own, |i| i + own),
            );
        }
    }
    Some(mine)
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "address" => address(a),
        "live" => json!(live(a)),
        "question" => json!(question(a)),
        "inbound" => inbound(a),
        "reply" => json!(if !list(a)
            .iter()
            .any(|o| o["kind"] != "panel" || on(&o["root"]))
        {
            "panel"
        } else if list(a).len() == 1 {
            "thread"
        } else {
            "choose"
        }),
        "rotate" => json!(rotate(a)),
        "sequence" => json!(sequence(a)),
        "fork" => {
            if on(&a["thread"]) {
                a["thread"].clone()
            } else if on(&a["root"]) {
                a["root"].clone()
            } else if on(&a["fallback"]) {
                json!({"sessionId":a["fallback"]})
            } else {
                Value::Null
            }
        }
        _ => return Err(format!("unsupported routing operation {op}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mentions() {
        for s in ["@DEV：", "@dev!", "@dev，", "@dev。", "@dev "] {
            assert_eq!(prefix(s).as_deref(), Some("dev"))
        }
        for s in [
            "@-dev",
            "@devX中",
            "@dev_foo",
            "@dev/foo",
            "@123456789012345678901234567890123",
        ] {
            assert_eq!(prefix(s), None)
        }
    }
    #[test]
    fn chat() {
        let mut a = json!({"kind":"telegram","rows":[{"key":1,"status":"question","matches":true},{"key":2,"status":"question","matches":true}]});
        assert_eq!(inbound(&a), json!([]));
        a["rows"][0]["human"] = json!(3);
        assert_eq!(inbound(&a), json!([1]));
        a["root"] = json!(true);
        assert_eq!(inbound(&a), json!([0, 1]));
        a["rows"][0]["outcome"] = json!("stopped");
        assert_eq!(inbound(&a), json!([1]));
    }
}
