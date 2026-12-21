//! Snapshot admission for native Harness ticket sessions. No message content
//! crosses this boundary. The host reserves slots synchronously before doing I/O.
use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::HashSet;

fn can_acquire(used: u64, cap: u64, human: bool) -> bool {
    used < cap || (human && used == cap)
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    let mut used = a["used"].as_u64().ok_or("missing worker count")?;
    let cap = a["max"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("invalid worker limit")?;
    match op {
        "acquire" => Ok(json!(can_acquire(used, cap, a["human"] == true))),
        "plan" => {
            let mut seen = HashSet::new();
            let mut plan = Vec::new();
            for (index, row) in list(&a["queue"]).iter().enumerate() {
                let id = text(&row["id"]);
                if id.is_empty()
                    || !seen.insert(id)
                    || on(&row["busy"])
                    || on(&row["attempted"])
                    || on(&row["ended"])
                {
                    continue;
                }
                let started = on(&row["started"]);
                let awaiting = list(&row["human"]);
                if started && awaiting.is_empty() {
                    continue;
                }
                if !started && row["available"] != true {
                    plan.push(json!({"index": index, "action":"stop"}));
                    continue;
                }
                let human = awaiting.iter().any(on);
                if !on(&row["held"]) {
                    if !can_acquire(used, cap, human) {
                        continue;
                    }
                    used = used.saturating_add(1);
                }
                plan.push(json!({"index":index, "human":human, "action":if started{"deliver"}else{"launch"}}));
            }
            Ok(json!(plan))
        }
        _ => Err("Unknown queue operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserve_oldest_first_and_one_extra_human_slot() {
        let a = json!({"used":1,"max":2,"queue":[
            {"id":"a","available":true,"busy":true},
            {"id":"b","available":true},{"id":"b","available":true},
            {"id":"c","available":true},
            {"id":"d","started":true,"human":[false,true]},
            {"id":"e","started":true,"human":[true]},
            {"id":"f","held":true,"started":true,"human":[false]},
            {"id":"g","available":false},
        ]});
        assert_eq!(
            call("plan", &a).unwrap(),
            json!([
                {"index":1,"human":false,"action":"launch"},
                {"index":4,"human":true,"action":"deliver"},
                {"index":6,"human":false,"action":"deliver"},
                {"index":7,"action":"stop"},
            ])
        );
        assert!(!can_acquire(3, 2, true));
    }
}
