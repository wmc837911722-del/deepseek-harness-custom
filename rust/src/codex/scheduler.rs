//! Admission, backpressure and recovery decisions. A host actor owns the
//! queues, deadlines and abort handles. Inputs are bounded counters and ids,
//! never the queued messages, environment or CLI handles.
use super::*;
pub(super) const FRAME_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PENDING: u64 = 128;

fn busy(reason: &str) -> Value {
    fault("BUSY", reason)
}

pub(super) fn dispatch(a: &Value) -> Output {
    let op = text(&a["op"]);
    let flag = |key: &str| a[key] == true;
    match op {
        "admit" => {
            if flag("mutating") && flag("uncertain") {
                return Err(busy("Codex has not confirmed the previous request."));
            }
            if count(&a["pending"]).is_none_or(|n| n >= MAX_PENDING) {
                return Err(busy("The Codex app-server has too many active requests."));
            }
            Ok(Value::Null)
        }
        "settled" => {
            if flag("unsettled") || flag("uncertain") {
                return Err(busy(
                    "Codex has not confirmed that the previous turn ended.",
                ));
            }
            Ok(Value::Null)
        }
        "begin" => {
            if flag("occupied")
                || flag("goal")
                || flag("pendingGoal")
                || count(&a["count"]).is_none_or(|n| n >= MAX_PENDING)
            {
                return Err(busy(
                    "The Codex thread cannot start another operation right now.",
                ));
            }
            Ok(Value::Null)
        }
        "enqueue" => {
            let total = count(&a["bytes"])
                .zip(count(&a["added"]))
                .map(|(bytes, added)| bytes + added);
            if count(&a["count"]).is_none_or(|n| n >= MAX_PENDING * 16)
                || total.is_none_or(|n| n > FRAME_BYTES)
            {
                let reason = if flag("goal") {
                    "The pending Codex goal exceeded the event buffer limit."
                } else {
                    "The Codex turn exceeded the event buffer limit."
                };
                return Ok(json!({"failure":fault("INVALID_RESPONSE",reason)}));
            }
            Ok(json!({"bytes":total}))
        }
        "release" => {
            let action = if !flag("requireTerminal") || flag("closed") || !valid_id(&a["turn"]) {
                "done"
            } else if flag("completed") {
                "publish"
            } else if flag("overflow") {
                "retire"
            } else {
                "quarantine"
            };
            Ok(json!(action))
        }
        "retire" => Ok(json!(
            ["leases", "operations", "pending", "pendingGoals"]
                .iter()
                .all(|k| count(&a[*k]) == Some(0))
                && !flag("activeGoal")
        )),
        "recover" => {
            // A single beat of silence is not evidence that dispatch failed.
            if !flag("idle") || flag("recovering") || flag("closed") {
                return Ok(Value::Null);
            }
            let timeout = count(&a["timeout"]).unwrap_or(0);
            Ok(json!(timeout.min(5000)))
        }
        "turn" => Ok(json!(if a["id"] != a["turn"] {
            "background"
        } else if a["method"] == "turn/started" {
            "ignore"
        } else if a["method"] != "turn/completed" {
            "yield"
        } else if flag("recovering") && a["status"] == "interrupted" {
            "interrupted"
        } else {
            "complete"
        })),
        "availability" => {
            if a.get("model").is_some() && !flag("available") {
                return Err(fault(
                    "UNKNOWN_MODEL",
                    "当前 Codex 连接无法使用此型号。请核对型号和 CLI 目录后重试。",
                ));
            }
            Ok(Value::Null)
        }
        "catalogUpdate" => Ok(json!(count(&a["request"])
            .zip(count(&a["cached"]))
            .is_some_and(|(request, cached)| request > cached))),
        _ => Err(fault(
            "INVALID_REQUEST",
            "Unknown Codex scheduling operation.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn admission_and_recovery_are_scoped_to_an_exact_turn() {
        assert!(
            dispatch(&json!({"op":"admit","pending":127,"uncertain":true,"mutating":false}))
                .is_ok()
        );
        assert!(
            dispatch(&json!({"op":"admit","pending":127,"uncertain":true,"mutating":true}))
                .is_err()
        );
        assert!(dispatch(&json!({"op":"admit","pending":128})).is_err());
        assert!(dispatch(&json!({"op":"begin","count":2,"pendingGoal":true})).is_err());
        assert!(
            dispatch(&json!({"op":"enqueue","bytes":FRAME_BYTES,"added":1,"count":0})).unwrap()
                ["failure"]
                .is_object()
        );
        let mut event = json!({"op":"turn","id":"other","turn":"owned","method":"turn/completed","status":"interrupted","recovering":true});
        assert_eq!(dispatch(&event).unwrap(), "background");
        event["id"] = json!("owned");
        assert_eq!(dispatch(&event).unwrap(), "interrupted");
        let mut done = json!({"op":"release","turn":"owned","requireTerminal":true});
        assert_eq!(dispatch(&done).unwrap(), "quarantine");
        done["completed"] = json!(true);
        assert_eq!(dispatch(&done).unwrap(), "publish");
    }
}
