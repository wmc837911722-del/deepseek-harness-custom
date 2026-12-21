use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn direct(a: &Value) -> bool {
    let report = &a["report"];
    let last = &a["latest"];
    if last.is_null()
        || report.is_null()
        || ["at", "status", "text"]
            .iter()
            .any(|k| last[k] != report[k])
    {
        return false;
    }
    if a["rowId"]
        != format!(
            "msg-handoff-{}-{}-{}",
            text(&a["id"]),
            a["index"],
            report["at"]
        )
    {
        return false;
    }
    let end = &a["ended"];
    match text(&report["status"]) {
        "done" => end["by"] == "worker" && end["outcome"] == "done" && end["at"] == report["at"],
        "question" => !on(end) && a["stage"] == "question",
        "blocked" => !on(end) && a["stage"] == "failed",
        _ => false,
    }
}

// Rows are chronological. Duplicate IDs poison an entry, except for the one
// permitted manager summary commit. Return indices so message bodies never
// need to cross the JS/Rust boundary.
fn messages(rows: &[Value]) -> Value {
    let mut seen = HashMap::new();
    let mut selected: Vec<Option<(usize, Option<usize>)>> = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        let id = text(&row["id"]);
        if id.is_empty() {
            continue;
        }
        if let Some(&slot) = seen.get(id) {
            let state: &mut Option<(usize, Option<usize>)> = &mut selected[slot];
            *state = state.and_then(|(idx, commit)| {
                let prev = &rows[idx];
                (commit.is_none()
                    && row["patch"] == true
                    && row["fields"] == 3
                    && on(&row["summary"])
                    && on(&prev["pending"])
                    && !on(&prev["summary"])
                    && !on(&prev["ticket"]))
                .then_some((idx, Some(i)))
            });
        } else {
            seen.insert(id, selected.len());
            let ok = !on(&row["patch"])
                && row["kind"] == "reply"
                && row["to"] == "user"
                && !["hidden", "via", "error", "notSent", "movedTo"]
                    .iter()
                    .any(|k| on(&row[k]));
            selected.push(ok.then_some((i, None)));
        }
    }
    json!(selected.into_iter().flatten().collect::<Vec<_>>())
}

fn attachments(rows: &[Value]) -> Value {
    let mut indices = HashMap::new();
    let mut out = Vec::new();
    for row in rows {
        let id = text(&row["attachmentId"]);
        let name = text(&row["name"]);
        if !(6..=160).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
            || name.is_empty()
            || name.contains(['/', '\\', '\0'])
            || !matches!(row["bytes"].as_u64(), Some(0..=9_007_199_254_740_991))
        {
            continue;
        }
        let value = json!({"attachmentId":id,"name":name,"bytes":row["bytes"]});
        if let Some(&position) = indices.get(id) {
            out[position] = value;
        } else {
            indices.insert(id, out.len());
            out.push(value);
        }
    }
    json!(out)
}

fn approval_chain(a: &Value) -> Value {
    let Some(mut id) = text(&a["sessionId"]).strip_prefix("ticket-") else {
        return json!([]);
    };
    let mut seen = HashSet::new();
    let mut chain = Vec::new();
    let links = &a["links"];
    while !id.is_empty() && seen.insert(id) {
        let Some(next) = links.get(id) else {
            break;
        };
        chain.push(id);
        id = text(next);
    }
    json!(chain)
}

// Only read a ticket for a canonical relay id. Neither report text nor other
// message content is needed to attest the turn.
fn report_input(a: &Value) -> Value {
    let kind = text(&a["kind"]);
    let form = text(&a["form"]);
    if on(&a["mixed"])
        || matches!(
            (kind, form),
            ("runtime-context" | "time-context" | "skill-catalog", _)
                | ("model-selection", "notice")
                | ("skill-invocation", "instructions")
        )
    {
        return json!("ignore");
    }
    if kind != "agent-message" || on(&a["principal"]) || form != "relay" || a["role"] != "primary" {
        return Value::Null;
    }
    let parts = text(&a["id"]).split(':').collect::<Vec<_>>();
    let ["bots", "report", id, index, at] = parts.as_slice() else {
        return Value::Null;
    };
    if !super::ticket_id(&json!(id)) {
        return Value::Null;
    }
    let number = |s: &str| {
        s.parse::<u64>()
            .ok()
            .filter(|n| *n <= 9_007_199_254_740_991 && n.to_string() == s)
    };
    match (number(index), number(at)) {
        (Some(index), Some(at)) if at > 0 => json!({"ticketId":id,"index":index,"at":at}),
        _ => Value::Null,
    }
}

fn report_valid(a: &Value) -> bool {
    let r = &a["requester"];
    let key = &a["key"];
    on(&a["sid"])
        && on(&a["bot"])
        && on(&a["worker"])
        && a["worker"] == a["sender"]
        && a["id"] == key["ticketId"]
        && a["relay"] == true
        && !on(&a["parent"])
        && r["kind"] == "session"
        && !on(&r["ticketId"])
        && r["sessionId"] == a["sid"]
        && r["botId"] == a["bot"]
        && !on(&a["via"])
        && a["thread"] == a["panel"]
        && (!on(&a["showIn"]) || a["showIn"] == a["thread"])
        && a["at"] == key["at"]
        && matches!(text(&a["status"]), "done" | "question" | "blocked")
        && text(&a["scope"]).starts_with("weixin:")
        && a["verified"] == a["scope"]
}

fn public_summary(a: &Value) -> &'static str {
    let reports = list(&a["reports"]);
    if on(&a["mixed"])
        || reports.is_empty()
        || a["thread"] != a["panel"]
        || !on(&a["length"])
        || on(&a["silent"])
        || (on(&a["ticket"]) && !reports.iter().any(|r| r["ticketId"] == a["ticket"]))
    {
        "skip"
    } else if a["length"].as_u64().unwrap_or_default() > 8000 {
        "full"
    } else {
        "pending"
    }
}

fn notice(a: &Value) -> &'static str {
    let completion = !on(&a["parent"])
        && !on(&a["requesterTicket"])
        && a["status"] == "done"
        && a["key"] == format!("receipt:{}:{}", text(&a["id"]), a["at"]);
    if on(&a["only"]) && !completion && !(on(&a["dispatch"]) && on(&a["panel"])) {
        return "skip";
    }
    if !completion {
        return if on(&a["panel"]) && !on(&a["wake"]) {
            "ack"
        } else {
            "notify"
        };
    }
    if a["verified"].is_null() {
        return "verify";
    }
    if a["verified"] != true {
        return "wait";
    }
    if a["by"] != "worker" || a["outcome"] != "done" || a["endedAt"] != a["at"] {
        return "superseded";
    }
    match text(&a["delivery"]) {
        "sent" => "ack",
        "uncertain" => "manual",
        _ if a.get("delivery").is_none() => "read",
        _ => "wait",
    }
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    let scope = text(&a["scope"]);
    match op {
        "reportInput" => Ok(report_input(a)),
        "reportValid" => Ok(json!(report_valid(a))),
        "publicSummary" => Ok(json!(public_summary(a))),
        "notice" => Ok(json!(notice(a))),
        "recoverPanel" => Ok(json!(
            a["verified"] == true
                && a["thread"] == a["panel"]
                && (!on(&a["showIn"]) || a["showIn"] == a["panel"])
        )),
        "owns" => Ok(json!(
            a["needed"] == true
                && a["requester"] == a["sid"]
                && a["home"] == true
                && !on(&a["archived"])
        )),
        "replayable" => Ok(json!(
            on(&a["session"])
                && a["validStart"] == true
                && !["via", "hidden", "notSent", "movedTo"]
                    .iter()
                    .any(|k| on(&a[k]))
        )),
        "direct" => Ok(json!(direct(a))),
        "attachments" => Ok(attachments(list(a))),
        "approvalChain" => Ok(approval_chain(a)),
        "prepare" => Ok(json!(!on(&a["parentId"]) && scope.starts_with("weixin:"))),
        "messages" => Ok(messages(list(a))),
        "source" => Ok(json!(
            on(&a["bot"])
                && scope.starts_with("weixin:")
                && list(&a["origins"]) == std::slice::from_ref(&a["scope"])
                && (!on(&a["ticketKey"]) || a["ticketKey"] == scope)
        )),
        "uploads" => Ok(json!(list(&a["rows"])
            .iter()
            .enumerate()
            .filter_map(|(i, m)| {
                (m["kind"] == "user"
                    && m["from"] == "user"
                    && m["to"] == a["bot"]
                    && m["thread"] == a["thread"]
                    && m["mediaScope"] == scope
                    && !["ticket", "via", "hidden", "movedTo", "notSent"]
                        .iter()
                        .any(|k| on(&m[k])))
                .then_some(i)
            })
            .collect::<Vec<_>>())),
        _ => Err("Unknown delivery operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opaque_links_and_attachments() {
        let rows = json!([
            {"attachmentId":"valid-1","name":"ok","bytes":2,"path":"never"},
            {"attachmentId":"valid-2","name":"..\\file","bytes":2},
            {"attachmentId":"valid-3","name":"bad","bytes":9_007_199_254_740_992_u64},
            {"attachmentId":"valid-1","name":"later","bytes":0},
        ]);
        assert_eq!(
            attachments(list(&rows)),
            json!([{"attachmentId":"valid-1","name":"later","bytes":0}])
        );
        assert_eq!(
            approval_chain(
                &json!({"sessionId":"ticket-child","links":{"child":"parent","parent":"child"}})
            ),
            json!(["child", "parent"])
        );
    }

    #[test]
    fn validate_relay_and_transport() {
        let mut a = json!({"kind":"agent-message","form":"relay","role":"primary","id":"bots:report:tabcdefgh:0:12"});
        assert_eq!(report_input(&a)["index"], 0);
        a["id"] = json!("bots:report:tabcdefgh:00:12");
        assert!(report_input(&a).is_null());
        let mut b = json!({"status":"done","key":"receipt:tabcdefgh:12","id":"tabcdefgh","at":12,"verified":true,"by":"worker","outcome":"done","endedAt":12,"delivery":"pending"});
        assert_eq!(notice(&b), "wait");
        b["delivery"] = json!("uncertain");
        assert_eq!(notice(&b), "manual");
        b["delivery"] = json!("sent");
        assert_eq!(notice(&b), "ack");
        b["endedAt"] = json!(13);
        assert_eq!(notice(&b), "superseded");
    }
}
