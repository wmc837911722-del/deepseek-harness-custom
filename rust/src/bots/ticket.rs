//! Ticket lifecycle. The host applies deltas to the existing object so thread
//! subscribers, callbacks, attachments and opaque native metadata keep identity.
use super::{list, on, text};
use serde_json::{json, Value};

const STATUSES: [&str; 4] = ["progress", "done", "blocked", "question"];
const END_BY: [&str; 4] = ["worker", "requester", "user", "system"];
const OUTCOMES: [&str; 3] = ["done", "stopped", "failed"];
const KEEP: usize = 200;
const ARCHIVES: usize = 500;

fn stage(t: &Value) -> &'static str {
    if on(&t["ended"]) {
        return match text(&t["outcome"]) {
            "failed" => "failed",
            "done" => "done",
            _ => "stopped",
        };
    }
    if unanswered(t) {
        match text(&t["status"]) {
            "question" => return "question",
            "blocked" => return "failed",
            _ => {}
        }
    }
    if on(&t["stalled"]) {
        "stalled"
    } else if !on(&t["started"]) || on(&t["parked"]) {
        "queued"
    } else {
        "working"
    }
}
pub(super) fn unanswered(t: &Value) -> bool {
    let at = |key: &str| t[key].as_f64().unwrap_or_default();
    at("human").max(at("requester")) <= at("at")
}
fn stopped(t: &Value) -> bool {
    t["by"] == "user" && t["outcome"] == "stopped"
}

fn transition(a: &Value) -> Result<Value, String> {
    let t = &a["current"];
    let at = &a["at"];
    let mut set = json!({"updatedAt":at});
    let mut unset: &[&str] = &[];
    let mut flush = true;
    let mut notify = false;
    let clear = &["nudgedAt", "stalledAt"];
    match text(&a["action"]) {
        "start" => {
            let sid = &a["sessionId"];
            set["sessionId"] = if !text(sid).is_empty() {
                sid.clone()
            } else if !t["sessionId"].is_null() {
                t["sessionId"].clone()
            } else {
                json!(format!("ticket-{}", text(&t["id"])))
            };
            if t["startedAt"].is_null() {
                set["startedAt"] = at.clone();
            }
            set["lastEventAt"] = at.clone();
        }
        "report" => {
            if !STATUSES.contains(&text(&a["status"])) {
                return Err(format!("a report status is one of {}", STATUSES.join(", ")));
            }
            unset = clear;
            set["lastEventAt"] = at.clone();
            if a["status"] == "done" && !on(&t["ended"]) && !on(&a["keepOpen"]) {
                set["ended"] = json!({"at":at,"by":"worker","outcome":"done"});
            }
            notify = true;
        }
        "end" => {
            if !END_BY.contains(&text(&a["by"])) {
                return Err(format!("a ticket is ended by one of {}", END_BY.join(", ")));
            }
            if !OUTCOMES.contains(&text(&a["outcome"])) {
                return Err(format!("a ticket ends as one of {}", OUTCOMES.join(", ")));
            }
            set["ended"] = json!({"at":at,"by":a["by"],"outcome":a["outcome"]});
            notify = true;
        }
        "resume" => {
            if on(&t["archivedAt"]) || (!on(&a["force"]) && stopped(t)) {
                return Ok(Value::Null);
            }
            unset = &["ended", "stalledAt", "nudgedAt"];
            set["retries"] = json!(0);
        }
        "touch" => {
            let human = on(&a["human"]);
            let requester = on(&a["requester"]);
            flush = human || requester;
            if flush {
                unset = clear;
                if human {
                    set["lastHumanAt"] = at.clone();
                }
                if requester {
                    set["lastRequesterAt"] = at.clone();
                }
            } else {
                set = json!({});
            }
            set["lastEventAt"] = at.clone();
        }
        "archive" => {
            if t["ended"] != true {
                set["ended"] = json!({"at":at,"by":"system","outcome":"stopped"});
            }
            if t["archivedAt"].is_null() {
                set["archivedAt"] = at.clone();
            }
        }
        _ => return Err("Unknown ticket transition".into()),
    }
    Ok(json!({"set":set,"unset":unset,"flush":flush,"notify":notify}))
}

fn prune(a: &Value) -> Value {
    let keep = a["keep"].as_f64().map_or(ARCHIVES, |n| n as usize);
    let mut archived: Vec<_> = list(&a["items"])
        .iter()
        .enumerate()
        .filter(|(_, t)| on(&t["archivedAt"]) && !on(&t["pending"]) && !on(&t["pinned"]))
        .collect();
    archived.sort_by(|(_, a), (_, b)| {
        let cmp = |k: &str| {
            a[k].as_f64()
                .unwrap_or_default()
                .total_cmp(&b[k].as_f64().unwrap_or_default())
        };
        cmp("archivedAt").then_with(|| cmp("createdAt"))
    });
    archived.truncate(archived.len().saturating_sub(keep));
    json!(archived.into_iter().map(|(i, _)| i).collect::<Vec<_>>())
}

fn requester(a: &Value) -> Value {
    let session =
        a["kind"] == "session" || (a["kind"] != "user" && !text(&a["sessionId"]).is_empty());
    let mut out = json!({"kind":if session {"session"} else {"user"}});
    for k in ["sessionId", "botId", "ticketId"] {
        if !text(&a[k]).is_empty() {
            out[k] = a[k].clone();
        }
    }
    out
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "rules" => {
            json!({"STAGES":["failed","question","stalled","queued","working","done","stopped"],
                 "REPORT_STATUSES":STATUSES,"END_BY":END_BY,"OUTCOMES":OUTCOMES,
                 "KEEP_REPORTS":KEEP,"KEEP_ENDED":ARCHIVES})
        }
        "stage" => json!(stage(a)),
        "stages" => json!(list(a).iter().map(stage).collect::<Vec<_>>()),
        "live" => json!(on(&a["exists"]) && !on(&a["archivedAt"]) && !stopped(a)),
        "change" => return transition(a),
        "prune" => prune(a),
        "requester" => requester(a),
        _ => return Err("Unknown ticket operation".into()),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ordering_and_answers() {
        let mut row = json!({"started":true,"parked":true,"stalled":true,"status":"question","at":8,"requester":8});
        assert_eq!(stage(&row), "question");
        row["requester"] = json!(9);
        assert_eq!(stage(&row), "stalled");
        row["stalled"] = json!(false);
        assert_eq!(stage(&row), "queued");
        row["ended"] = json!(true);
        row["outcome"] = json!("done");
        assert_eq!(stage(&row), "done");
    }
    #[test]
    fn protected_archives_and_stop() {
        let mut cmd = json!({"action":"resume","current":{"by":"user","outcome":"stopped"}});
        assert_eq!(transition(&cmd).unwrap(), Value::Null);
        cmd["force"] = json!(true);
        assert_eq!(transition(&cmd).unwrap()["set"]["retries"], 0);
        cmd["current"]["archivedAt"] = json!(40);
        assert_eq!(transition(&cmd).unwrap(), Value::Null);
        assert_eq!(
            prune(
                &json!({"keep":1,"items":[{"archivedAt":1,"pending":true},{"archivedAt":1,"pinned":true},{"archivedAt":2},{"archivedAt":3}]})
            ),
            json!([2])
        );
    }
}
