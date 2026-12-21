use super::{list, on, text};
use serde_json::{json, Value};

fn ready(a: &Value) -> bool {
    if !on(&a["sid"])
        || a["status"] != "running"
        || on(&a["aborted"])
        || on(&a["nested"])
        || !on(&a["call"])
        || a["current"] != true
        || on(&a["archived"])
        || on(&a["asking"])
        || on(&a["pending"])
    {
        return false;
    }
    let t = &a["ticket"];
    if t.is_null() {
        return !on(&a["activeId"]) && a["home"] == true;
    }
    t["sessionId"] == a["sid"]
        && t["id"] == a["activeId"]
        && !on(&t["ended"])
        && !on(&t["archivedAt"])
        && a["stage"] == "working"
        && !on(&a["parked"])
        && (!on(&t["parentId"])
            || (on(&a["parent"]) && !on(&a["parent"]["ended"]) && !on(&a["parent"]["archivedAt"])))
}
fn can_return(a: &Value) -> bool {
    let r = &a["requester"];
    !on(&a["ended"])
        && !on(&a["archivedAt"])
        && matches!(text(&a["stage"]), "working" | "queued")
        && !on(&a["archived"])
        && r["kind"] == "session"
        && r["sessionId"] == a["sid"]
        && r["botId"] == a["botId"]
        && if on(&a["mine"]) {
            r["ticketId"] == a["mine"] && a["parentId"] == a["mine"]
        } else {
            !on(&r["ticketId"]) && !on(&a["parentId"])
        }
}

fn direct(a: &Value) -> bool {
    (on(&a["wake"]) || on(&a["dispatch"]))
        && a["direct"] == true
        && text(&a["scope"]).starts_with("weixin:")
        && !on(&a["via"])
        && a["origin"]["kind"] == "panel"
        && a["origin"]["sessionId"] == a["requester"]
        && (!on(&a["showIn"]) || a["showIn"] == a["thread"])
}

// The final explicitly posted reply has precedence. An unresolved, amended or
// partial set of reports must never make it to the external delivery queue.
fn summary(a: &Value) -> Option<usize> {
    let keys = list(&a["keys"]);
    let mut fallback = None;
    for (i, row) in list(&a["rows"]).iter().enumerate().rev() {
        let reports = list(&row["reports"]);
        if row["reply"] != true
            || reports.len() != keys.len()
            || !reports.iter().all(|r| {
                let id = format!(
                    "bots:report:{}:{}:{}",
                    text(&r["ticketId"]),
                    r["index"],
                    r["at"]
                );
                keys.iter().any(|k| k == &id)
            })
        {
            continue;
        }
        if row["explicit"] == true {
            return Some(i);
        }
        fallback.get_or_insert(i);
    }
    fallback
}

// A background check may yield to the event loop. Callers resubmit fresh
// session/ticket state before releasing capacity or concluding the turn.
fn idle(a: &Value) -> &'static str {
    if on(&a["ended"])
        || a["held"] != true
        || a["status"] != "idle"
        || on(&a["pending"])
        || on(&a["parked"])
    {
        return "hold";
    }
    match text(&a["stage"]) {
        "question" | "failed" | "stalled" => "release",
        "working" if list(&a["children"]).iter().any(|ended| ended == false) => {
            match a["background"].as_bool() {
                None => "probe",
                Some(false) => "yield",
                Some(true) => "hold",
            }
        }
        _ => "hold",
    }
}

fn progress(a: &Value) -> bool {
    let children = list(&a["children"]);
    a["ready"] == true
        && on(&a["call"])
        && !children.is_empty()
        && children.iter().all(|c| c["canReturn"] == true)
        && (a["sole"] == a["call"]
            || (a["report"] == a["call"]
                && a["committed"] == true
                && children.iter().any(|c| c["id"] == a["child"])))
}

fn wait(a: &Value) -> &'static str {
    let ids = list(&a["ids"]);
    if !on(&a["call"])
        || !ids.contains(&a["call"])
        || a["wait"] == false
        || a["ready"] != true
        || a["canConclude"] != true
        || a["canReturn"] != true
        || (on(&a["direct"])
            && (a["report"] == "thread"
                || !text(&a["scope"]).starts_with("weixin:")
                || a["panel"] != true
                || on(&a["via"])
                || (on(&a["showIn"]) && a["showIn"] != a["thread"])))
    {
        "ignore"
    } else if ids.last() == Some(&a["call"]) {
        "last"
    } else {
        "record"
    }
}

fn finish(a: &Value) -> Option<Vec<&str>> {
    let rows = list(&a["rows"]);
    if a["same"] != true
        || a["ready"] != true
        || a["background"] != false
        || rows.last()?["id"] != a["call"]
        || !on(&a["call"])
    {
        return None;
    }
    let mut marked = Vec::new();
    for row in rows {
        if (row["id"] != a["call"] && row["committed"] != true) || row["canReturn"] != true {
            return None;
        }
        let id = row["ticket"].as_str()?;
        if !on(&row["marked"]) && !marked.contains(&id) {
            marked.push(id)
        }
    }
    Some(marked)
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "idle" => json!(idle(a)),
        "progress" => json!(progress(a)),
        "wait" => json!(wait(a)),
        "finish" => json!(finish(a)),
        "ready" => json!(ready(a)),
        "return" => json!(can_return(a)),
        "direct" => json!(direct(a)),
        "summary" => json!(summary(a)),
        "manage" => json!(
            a["role"] != "primary"
                || (a["requester"]["botId"] == a["id"]
                    && (a["requester"]["sessionId"] == a["sid"]
                        || (!on(&a["requester"]["ticketId"]) && a["home"] == true))
                    && a["head"] == a["target"]
                    && on(&a["target"]))
        ),
        "resolve" => json!(
            a["role"] != "primary"
                || (on(&a["target"])
                    && (a["target"] == a["id"]
                        || (on(&a["head"])
                            && (a["delegate"] == true || a["head"] == a["target"]))))
        ),
        _ => return Err("Unknown handoff operation".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn report_chain_must_match() {
        let a = json!({"mine":"t1","parentId":"t2","botId":"b","sid":"s","stage":"queued",
 "requester":{"kind":"session","sessionId":"s","botId":"b","ticketId":"t1"}});
        assert!(!can_return(&a));
    }

    #[test]
    fn recheck_before_yield_or_conclusion() {
        let mut state =
            json!({"held":true,"status":"idle","stage":"working","children":[true,false]});
        assert_eq!(idle(&state), "probe");
        state["background"] = json!(false);
        assert_eq!(idle(&state), "yield");
        state["pending"] = json!(1);
        assert_eq!(idle(&state), "hold");
        let mut a = json!({"same":true,"ready":true,"background":false,"call":"b","rows":[
            {"id":"a","committed":true,"canReturn":true,"ticket":"ta","marked":true},
            {"id":"b","canReturn":true,"ticket":"tb"}]});
        assert_eq!(finish(&a), Some(vec!["tb"]));
        a["rows"][0]["committed"] = json!(false);
        assert!(finish(&a).is_none());
        a["rows"][0]["committed"] = json!(true);
        a["background"] = json!(true);
        assert!(finish(&a).is_none());
    }
}
