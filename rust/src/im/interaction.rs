//! Shared inbound permissions and approval queue policy. The adapter validates
//! the persisted schema and resolves provider-specific identity aliases first.
use super::*;

pub(super) fn access(a: &V) -> &'static str {
    let users = rows(&a["users"]);
    let open = match s(&a["mode"]) {
        "open" => true,
        "allowlist" if users.is_empty() => return "sender-not-allowed",
        "allowlist" => false,
        _ => return "policy-unavailable",
    };
    if a["isCommand"] == false {
        return "allowed";
    }
    if a["isCommand"] != true {
        return "invalid-context";
    }
    let granted = if users.is_empty() {
        a["defaultAllowed"] == true
    } else {
        users.iter().all(|user| user["enabled"] == true)
    };
    let cmd = &a["command"];
    let scoped = present(cmd) && open && rows(&a["scopeAllow"]).contains(cmd);
    // All matching identities must agree. A permissive alias alone must not
    // bypass a restricted account.
    let named = present(cmd)
        && !users.is_empty()
        && users.iter().all(|user| rows(&user["names"]).contains(cmd));
    if granted || scoped || named {
        "allowed"
    } else {
        "command-not-allowed"
    }
}

pub(super) fn decision(text: &str) -> Option<&'static str> {
    match trim(text) {
        "批准" | "同意" => Some("allowed-once"),
        "拒绝" | "不同意" => Some("rejected"),
        word if word.eq_ignore_ascii_case("yes") => Some("allowed-once"),
        word if word.eq_ignore_ascii_case("no") => Some("rejected"),
        _ => None,
    }
}

pub(super) fn valid(a: &V) -> bool {
    a["type"] == "approval/requested"
        && ["sessionId", "approvalId", "toolName"]
            .iter()
            .all(|k| present(&a[k]))
        && (a.get("callId").is_none() || present(&a["callId"]))
        && a["validReason"] == true
}

pub(super) fn claim(a: &V) -> V {
    let decision = decision(s(&a["text"]));
    let defer = a["question"] == true && a["pending"] == true && a["completion"] == true;
    let action = if a["question"] == true && !defer {
        // A user's answer to ask_user_question must never approve a tool.
        "ignore"
    } else if a["pending"] != true || a["inactive"] == true {
        if int(&a["until"]).unwrap_or_default() <= int(&a["now"]).unwrap_or_default() {
            "expire"
        } else if decision.is_some() {
            "resolved"
        } else {
            "ignore"
        }
    } else if a["sameActor"] != true || (a["requiresMention"] == true && a["addressed"] != true) {
        if decision.is_some() {
            "denied"
        } else {
            "ignore"
        }
    } else {
        "process"
    };
    json!({"action":action,"deferredByQuestion":defer,"decision":decision})
}

pub(super) fn submit(a: &V) -> &'static str {
    if a["inactive"] != true && a["expiring"] == true {
        "expiring"
    } else if a["inactive"] == true || a["resolving"] == true {
        "resolved"
    } else if a["presentedWhenClaimed"] != true || a["presented"] != true {
        "prompt"
    } else if a["submitting"] == true {
        "busy"
    } else if matches!(s(&a["decision"]), "allowed-once" | "rejected") {
        "submit"
    } else if a["card"] == true {
        "ignore"
    } else {
        "repeat"
    }
}

pub(super) fn route(a: &V) -> bool {
    a["ready"] == true
        && a["canSend"] == true
        && present(&a["owner"])
        && a["owner"] == a["runtimeOwner"]
        && (a["deliver"] == false || a["owner"] == a["recipient"])
}

pub(super) fn failure(a: &V) -> V {
    if a["code"] == "interaction-not-pending" {
        return json!({"kind":"resolved"});
    }
    if a["inactive"] == true {
        return json!({"kind":"gone"});
    }
    if a["expiry"] == true {
        let attempt = int(&a["attempt"]).unwrap_or_default().clamp(0, 4);
        return json!({"kind":"retry","wait":(30_000_i64<<attempt).min(300_000),
            "notify":a["presented"]==true && a["notified"]!=true});
    }
    json!({"kind":if a["expired"]==true{"expire"}else{"retry"}})
}

pub(super) fn reply(a: &V) -> V {
    match s(&a["stage"]) {
        "submitError" => json!(if a["code"] == "interaction-not-pending" {
            "resolved"
        } else if a["current"] == true {
            "retry"
        } else {
            "gone"
        }),
        "advance" => {
            let index = int(&a["index"]).unwrap_or_default() + 1;
            json!({"next":index,"present":index<int(&a["count"]).unwrap_or_default()})
        }
        _ => json!(if a["current"] != true && a["claimed"] == true {
            "discard"
        } else if a["current"] != true || a["submitting"] == true {
            "enqueue"
        } else {
            "answer"
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_aliases_and_named_commands() {
        let mut p = json!({"mode":"allowlist","isCommand":true,"command":"stop","scopeAllow":["stop"],"users":[{"enabled":true},{"enabled":false,"names":["stop"]}]});
        assert_eq!(access(&p), "command-not-allowed");
        p["users"][0]["names"] = json!(["stop"]);
        assert_eq!(access(&p), "allowed");
        p["users"] = json!([]);
        assert_eq!(access(&p), "sender-not-allowed");
        p["mode"] = json!("open");
        assert_eq!(access(&p), "allowed");
        p["command"] = json!("clear");
        assert_eq!(access(&p), "command-not-allowed");
    }
    #[test]
    fn approvals_need_actor_and_presentation() {
        let mut p = json!({"text":"yes","sameActor":true,"pending":true,"question":true});
        assert_eq!(claim(&p)["action"], "ignore");
        p["question"] = json!(false);
        p["requiresMention"] = json!(true);
        assert_eq!(claim(&p)["action"], "denied");
        p["addressed"] = json!(true);
        assert_eq!(claim(&p)["decision"], "allowed-once");
        p["decision"] = json!("allowed-once");
        p["presented"] = json!(true);
        assert_eq!(submit(&p), "prompt");
        p["presentedWhenClaimed"] = json!(true);
        assert_eq!(submit(&p), "submit");
    }
}
