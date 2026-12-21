use super::{list, on, text, ticket_id, units};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn completed(ticket: &Value, rule: &Value) -> bool {
    let ended = &ticket["ended"];
    ticket_id(&ticket["id"])
        && ticket["id"] == rule["ticketId"]
        && ticket["botId"] == rule["botId"]
        && ended["by"] == "worker"
        && ended["outcome"] == "done"
        && matches!((ended["at"].as_f64(),rule["createdAt"].as_f64()),(Some(at),Some(created)) if at>=created)
}

fn active_prompt(target: &Value) -> Option<&str> {
    target["prompt"]
        .as_str()
        .filter(|p| target["status"] == "active" && !p.trim().is_empty())
}
fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}

const PROFILE: &str = "bots-profile-full-access";

fn rule_valid(rule: &Value, id: &Value) -> bool {
    ticket_id(id)
        && rule["ticketId"] == *id
        && !text(&rule["botId"]).is_empty()
        && (1..=180).contains(&units(text(&rule["scheduleId"])))
        && rule["createdAt"].is_number()
        && text(&rule["actionPromptHash"]).len() == 64
        && text(&rule["actionPromptHash"])
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
}

fn recovery(a: &Value) -> Value {
    // A Bot has only one home session. Keep its deliveries ordered, but do not
    // make an unrelated Bot wait for it. Reuse the host's worker limit.
    use std::collections::HashMap;
    let mut lanes: Vec<Vec<usize>> = Vec::new();
    let mut owner = HashMap::new();
    let limit = a["limit"].as_u64().unwrap_or(1).max(1);
    let mut rules: Vec<_> = list(&a["rules"]).iter().enumerate().collect();
    rules.sort_by_key(|(_, rule)| rule["createdAt"].as_u64());
    for (index, rule) in rules {
        let id = text(&rule["botId"]);
        let lane = *owner.entry(id).or_insert_with(|| {
            if (lanes.len() as u64) < limit {
                lanes.push(Vec::new());
            }
            lanes
                .iter()
                .enumerate()
                .min_by_key(|(_, jobs)| jobs.len())
                .unwrap()
                .0
        });
        lanes[lane].push(index);
    }
    json!(lanes)
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    let ticket = &a["ticket"];
    let rule = &a["rule"];
    match op {
        "rule" => Ok(json!(rule_valid(rule, &a["ticketId"]))),
        "recover" => Ok(recovery(a)),
        "list" => {
            let mut matches: Vec<_> = list(&a["rules"])
                .iter()
                .enumerate()
                .filter(|(_, r)| r["botId"] == a["botId"])
                .collect();
            matches.sort_by(|(_, left), (_, right)| {
                let time = |v: &Value| v["createdAt"].as_f64().unwrap_or_default();
                time(right).total_cmp(&time(left))
            });
            Ok(json!(matches.iter().map(|(i, _)| i).collect::<Vec<_>>()))
        }
        "cancel" => {
            if !rule_valid(rule, &a["ticketId"]) || rule["botId"] != a["botId"] {
                return Err("No event rule for this Bot and task.".into());
            }
            if on(&a["state"]) && a["state"] != "cancelled" {
                return Err("The event rule has already been processed.".into());
            }
            Ok(json!("cancelled"))
        }
        "trigger" => Ok(json!(
            ticket_id(&ticket["id"])
                && ticket["ended"]["by"] == "worker"
                && ticket["ended"]["outcome"] == "done"
        )),
        "target" => Ok(json!(
            on(&a["sessionId"])
                && a["target"]["kind"] == "session"
                && a["target"]["sessionId"] == a["sessionId"]
                && a["id"] == a["expectedId"]
        )),
        "deliver" => Ok(json!(
            on(&a["sessionId"])
                && a["target"]["sessionId"] == a["sessionId"]
                && active_prompt(&a["target"]).is_some_and(|p| a["prompt"] == p)
        )),
        "result" => Ok(json!(if a["failed"] == true {
            "unverified"
        } else if a["delivered"] == true {
            "delivered"
        } else {
            "unavailable"
        })),
        "confirm" => {
            if a["confirmed"] != true {
                return Err("Confirm the one-time automated launch before saving.".into());
            }
            if text(&a["botId"]).is_empty()
                || !ticket_id(&a["ticketId"])
                || !(1..=180).contains(&units(text(&a["scheduleId"])))
            {
                return Err("Choose a source task and an active schedule.".into());
            }
            Ok(Value::Null)
        }
        "owner" => {
            if ticket.is_null()
                || ticket["id"] != a["ticketId"]
                || ticket["botId"] != a["botId"]
                || on(&ticket["ended"])
                || on(&ticket["archivedAt"])
            {
                return Err("Choose a task still open and assigned to this Bot.".into());
            }
            Ok(Value::Null)
        }
        "confirmPrompt" => {
            let prompt =
                active_prompt(&a["target"]).ok_or("Choose an active schedule from this Bot.")?;
            if a["expected"] != prompt {
                return Err("Review the changed instruction and confirm again.".into());
            }
            Ok(json!(hash(prompt)))
        }
        "completed" => Ok(json!(completed(ticket, rule))),
        "waiting" => Ok(json!(if ticket.is_null()
            || ticket["botId"] != rule["botId"]
            || (on(&ticket["archivedAt"]) && !completed(ticket, rule))
        {
            "sourceUnavailable"
        } else {
            "waiting"
        })),
        "claim" => Ok(json!(if a["failed"] == true {
            "preflightFailed"
        } else if active_prompt(&a["target"]).is_some_and(|p| rule["actionPromptHash"] == hash(p)) {
            "claimed"
        } else {
            "unavailable"
        })),
        "preset" => Ok(json!(PROFILE)),
        "permission" => {
            let mut initialized = a["initialized"] == true;
            let mut active = a["active"] == true;
            for event in list(&a["events"]) {
                match text(&event["type"]) {
                    "permission/preset" if event["preset"] == PROFILE => {
                        initialized = true;
                        active = true
                    }
                    "permission/preset" | "sandbox/mode" | "approval/policy" => active = false,
                    _ => {}
                }
            }
            let grant = active
                .then(|| json!({"mode":"danger-full-access","approval":"ask","preset":"custom"}));
            Ok(json!({"initialized":initialized,"active":active,"grant":grant}))
        }
        _ => Err("Unknown event operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_serializes_each_home_and_bounds_concurrency() {
        let jobs = json!({"rules":[{"botId":"a"},{"botId":"a"},{"botId":"b"},{"botId":"c"},{"botId":"b"}],"limit":2});
        assert_eq!(recovery(&jobs), json!([[0, 1], [2, 3, 4]]));
    }
    #[test]
    fn no_replay_after_edit() {
        let mut a = json!({"rule":{"actionPromptHash":hash("before")},"target":{"status":"active","prompt":"after"}});
        assert_eq!(call("claim", &a).unwrap(), "unavailable");
        a["target"]["prompt"] = json!("before");
        assert_eq!(call("claim", &a).unwrap(), "claimed");
    }
}
