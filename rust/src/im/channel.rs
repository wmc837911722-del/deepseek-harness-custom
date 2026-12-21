//! Transition rules shared by the IM channel adapters. Keep opaque handles,
//! message bodies, approval requests and translation in the host.
use super::*;

fn command(input: &str) -> Option<&'static str> {
    let token = trim(input).strip_prefix('/')?.split(space).next()?;
    ["batch", "send", "cancel"]
        .into_iter()
        .find(|name| token.eq_ignore_ascii_case(name))
}

pub(super) fn batch(a: &V) -> V {
    let phase = s(&a["phase"]);
    let count = int(&a["count"]).unwrap_or_default();
    let limit = int(&a["limit"]).unwrap_or_default();
    let text = trim(s(&a["prefix"]));
    let name = command(text);
    let full = count >= limit;
    let action = match (phase, name) {
        (_, Some(cmd)) if text.len() != cmd.len() + 1 => "invalid",
        ("idle", None) | ("submitting", None) => "ignore",
        ("idle", Some("batch")) if a["plain"] != true => "startUnsupported",
        ("idle", Some("batch")) => "start",
        ("idle", Some("cancel")) => "nothingToCancel",
        ("idle", Some("send")) => "nothingToSend",
        ("submitting", Some("send")) => "duplicate",
        ("submitting", Some("cancel")) => "tooLate",
        ("submitting", Some("batch")) => "wait",
        ("collecting", Some("batch")) => "status",
        ("collecting", Some("cancel")) => "cancel",
        ("collecting", Some("send")) if count == 0 => "empty",
        ("collecting", Some("send")) => "submit",
        ("collecting", None) if a["plain"] != true || !a["prefix"].is_string() => "unsupported",
        ("collecting", None) if text.starts_with('/') => "blocked",
        ("collecting", None) if full => "full",
        ("collecting", None) => "collect",
        _ => "ignore",
    };
    json!({"action":action,"name":name,"full":full,"fills":count+1==limit})
}

// Last matching approval wins, unless a decision was recorded after the
// request. Both exclusive channel owners and concurrent UI clients use this.
pub(super) fn pending(a: &V) -> Option<V> {
    let mut unavailable: HashSet<_> = rows(&a["claimed"]).iter().collect();
    for e in rows(&a["events"]).iter().rev() {
        let id = &e["id"];
        if e["type"] == "approval/decided" {
            unavailable.insert(id);
        } else if e["type"] == "approval/asked"
            && truth(id)
            && !unavailable.contains(id)
            && a["callId"] == e["callId"]
        {
            return Some(id.clone());
        }
    }
    None
}

pub(super) fn response(a: &V) -> V {
    let v = &a["value"];
    json!(
        if a["competitive"] == true && a["ok"] == false && a["error"] == "unavailable" {
            "withdraw"
        } else if a["ok"] == true
            && present(&a["sessionId"])
            && truth(&a["approvalId"])
            && v["sessionId"] == a["sessionId"]
            && v["approvalId"] == a["approvalId"]
            && matches!(s(&v["outcome"]), "allowed-once" | "rejected")
        {
            "settle"
        } else {
            "reject"
        }
    )
}

pub(super) fn reconcile(a: &V) -> bool {
    a["bound"] == true
        || (s(&a["sessionId"]).starts_with("ticket-")
            && (a["type"] == "turn/end" || (a["type"] == "tool/result" && a["ticket"] == true)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_shot_decisions() {
        let e = json!({"type":"approval/asked","id":"pending","callId":"t"});
        let mut a = json!({"events":[e,{"type":"approval/asked","id":"new","callId":"t"},{"type":"approval/decided","id":"new"}],"callId":"t"});
        assert_eq!(pending(&a), Some(json!("pending")));
        a["claimed"] = json!(["pending"]);
        assert_eq!(pending(&a), None);
        let mut r = json!({"ok":true,"sessionId":"s","approvalId":"a","value":{"outcome":"allowed-once","approvalId":"a","sessionId":"s"}});
        assert_eq!(response(&r), "settle");
        r["value"]["approvalId"] = json!("b");
        assert_eq!(response(&r), "reject");
        r["competitive"] = json!(true);
        r["ok"] = json!(false);
        r["error"] = json!("unavailable");
        assert_eq!(response(&r), "withdraw");
    }

    #[test]
    fn batch_transitions() {
        let decide = |phase, prefix, plain, count| {
            batch(&json!({"phase":phase,"prefix":prefix,"plain":plain,"count":count,"limit":10}))
                ["action"]
                .clone()
        };
        assert_eq!(decide("idle", "/Batch", true, 0), "start");
        assert_eq!(decide("idle", "/batch a", true, 0), "invalid");
        assert_eq!(decide("idle", "/batch", false, 0), "startUnsupported");
        assert_eq!(decide("collecting", "/send", false, 1), "submit");
        assert_eq!(decide("collecting", "hi", false, 1), "unsupported");
        assert_eq!(decide("collecting", "hi", true, 10), "full");
        assert_eq!(decide("submitting", "/send", true, 2), "duplicate");
    }
}
