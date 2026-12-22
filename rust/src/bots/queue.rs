//! Snapshot admission for native Harness ticket sessions. No message content
//! crosses this boundary. The host reserves slots synchronously before doing I/O.
use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::HashSet;

fn can_acquire(used: u64, cap: u64, human: bool) -> bool {
    used < cap || (human && used == cap)
}

// Fixed-width flags shared with ticket-queue.mjs. No strings, message bodies
// or per-ticket JSON objects are required on this hot path.
const BLOCKED: u8 = 1;
const STARTED: u8 = 2;
const AVAILABLE: u8 = 4;
const HELD: u8 = 8;
const PARKED: u8 = 16;
const HUMAN: u8 = 32;
const STOP: u8 = 1;
const LAUNCH: u8 = 2;
const DELIVER: u8 = 3;

fn decide(flags: u8, used: &mut u64, cap: u64) -> u8 {
    if flags & BLOCKED != 0 || flags & (STARTED | PARKED) == STARTED {
        return 0;
    }
    if flags & (STARTED | AVAILABLE) == 0 {
        return STOP;
    }
    let human = flags & HUMAN != 0;
    if flags & HELD == 0 {
        if !can_acquire(*used, cap, human) {
            return 0;
        }
        *used = used.saturating_add(1);
    }
    let action = if flags & STARTED == 0 {
        LAUNCH
    } else {
        DELIVER
    };
    action | (flags & HUMAN)
}

#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
mod fast {
    use super::*;
    #[unsafe(no_mangle)]
    pub extern "C" fn queue_acquire(used: u32, cap: u32, human: u32) -> bool {
        cap > 0 && can_acquire(used.into(), cap.into(), human == 1)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn queue_plan(used: u32, cap: u32) {
        let mut count = u64::from(used);
        crate::wasm::BUFFER.with_borrow_mut(|rows| {
            for flags in rows {
                *flags = if cap == 0 {
                    0
                } else {
                    decide(*flags, &mut count, cap.into())
                };
            }
        });
    }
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
                let awaiting = list(&row["human"]);
                let flags = if on(&row["started"]) { STARTED } else { 0 }
                    | if row["available"] == true {
                        AVAILABLE
                    } else {
                        0
                    }
                    | if on(&row["held"]) { HELD } else { 0 }
                    | if awaiting.is_empty() { 0 } else { PARKED }
                    | if awaiting.iter().any(on) { HUMAN } else { 0 };
                let result = decide(flags, &mut used, cap);
                match result & !HUMAN {
                    STOP => plan.push(json!({"index": index,"action":"stop"})),
                    LAUNCH | DELIVER => plan
                        .push(json!({"index":index, "human":result & HUMAN != 0,
                        "action":if result & !HUMAN == LAUNCH {"launch"} else {"deliver"}})),
                    _ => (),
                }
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
