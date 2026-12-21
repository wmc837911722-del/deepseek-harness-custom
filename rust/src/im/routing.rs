use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

// Only structured Harness context notices may be ignored in an attested turn.
pub(super) fn source(a: &V) -> V {
    let src = &a["source"];
    let id = &a["messageId"];
    match (s(&src["kind"]), s(&src["form"])) {
        ("runtime-context" | "skill-catalog" | "time-context", _)
        | ("model-selection", "notice")
        | ("skill-invocation", "instructions") => json!({"context":true}),
        ("agent-message", "relay") if s(id).starts_with("bots:shown:") => json!({"context":true}),
        ("user", _)
            if !truth(&src["principal"])
                && present(&src["rpcId"])
                && present(id)
                && present(&a["sessionId"])
                && a["hasContent"] == true =>
        {
            json!({"rpc":src["rpcId"]})
        }
        _ => V::Null,
    }
}

pub(super) fn admit(a: &V) -> bool {
    let o = &a["origin"];
    o["channel"] == "weixin"
        && o["isOwner"] == true
        && o["sessionId"] == a["sessionId"]
        && o["rpcId"] == a["rpc"]
        && present(&o["botId"])
        && present(&o["sender"])
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    turn: V,
    origin: V,
    rpc_ids: Vec<String>,
    mixed: bool,
    calls: BTreeMap<String, Call>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Call {
    started: i64,
    rpc_ids: Vec<String>,
    prepared: V,
}

fn dispatch_args(raw: &V, session: &V) -> bool {
    let Some(args) = arguments(raw) else {
        return false;
    };
    if !present(&args["to"]) || !clear(&args, &["status", "ticket"]) {
        return false;
    }
    if args["thread"].is_null() {
        return true;
    }
    let Some(thread) = args["thread"].as_str() else {
        return false;
    };
    let thread = trim(thread);
    let thread = thread.strip_prefix("thread/").unwrap_or(thread);
    thread.is_empty() || thread.eq_ignore_ascii_case("panel") || thread == panel(session)
}

fn result(a: &V, state: &Turn, call: Call, now: i64) -> V {
    let (t, from, to) = (&a["ticket"], &a["from"], &a["to"]);
    let p = &call.prepared;
    let requester = &t["requester"];
    if a["isError"] != false
        || !present(&t["id"])
        || requester["kind"] != "bot"
        || !present(&requester["botId"])
        || requester["botId"] != from["id"]
        || t["botId"] != to["id"]
        || !present(&t["botId"])
        || !clear(t, &["via", "board"])
        || !int(&t["createdAt"]).is_some_and(|n| n >= call.started && n <= now)
        || (!p.is_null()
            && (p["ticketId"] != t["id"]
                || p["boundAt"] != t["createdAt"]
                || p["requester"] != requester["botId"]
                || p["worker"] != t["botId"]))
    {
        return if p.is_null() {
            json!({})
        } else {
            json!({"review":[p["ticketId"]]})
        };
    }
    if !p.is_null() {
        return json!({"confirm":p["ticketId"]});
    }
    let assignee = if truth(&to["name"]) {
        &to["name"]
    } else {
        &to["handle"]
    };
    json!({"bind":{"ticketId":t["id"], "sessionId":a["sessionId"], "botId":state.origin["botId"],
        "toUserId":state.origin["sender"],"boundAt":t["createdAt"], "rpcIds":call.rpc_ids, "assignee":assignee}})
}

// The host stores this reducer's state per session. A turn captures RPCs at
// call time, and consumes each result even when the result is invalid.
pub(super) fn capture(mut a: V) -> V {
    let old = a.get_mut("state").map(V::take).unwrap_or_default();
    let session = &a["sessionId"];
    if !present(session) || s(session).starts_with("ticket-") {
        return V::Null;
    }
    let state: Option<Turn> = serde_json::from_value(old).ok();
    let kind = s(&a["type"]);
    let turn = &a["turn"];
    let mut out = json!({});
    let mut state = match state {
        Some(value) => value,
        None if kind == "turn/start" => Turn::default(),
        None => return V::Null,
    };
    let reset = kind == "turn/start" || (kind == "turn/end" && state.turn == *turn);
    if !reset && !state.mixed {
        let o = &a["origin"];
        if kind == "user/message" {
            if !present(&a["rpc"])
                || !present(&o["botId"])
                || !present(&o["sender"])
                || (!state.origin.is_null()
                    && (state.origin["botId"] != o["botId"]
                        || state.origin["sender"] != o["sender"]))
            {
                state.mixed = true;
            } else {
                state.origin = json!({"botId":o["botId"],"sender":o["sender"]});
                let rpc = s(&a["rpc"]).to_owned();
                if !state.rpc_ids.contains(&rpc) {
                    state.rpc_ids.push(rpc);
                }
            }
        } else if state.turn == *turn && !state.origin.is_null() {
            if let Some(now) = int(&a["time"]) {
                let id = s(&a["callId"]);
                if kind == "tool/call"
                    && a["name"] == "bot_send_message"
                    && present(&a["callId"])
                    && dispatch_args(&a["arguments"], session)
                {
                    if state.calls.contains_key(id) {
                        state.mixed = true;
                    } else {
                        state.calls.insert(
                            id.to_owned(),
                            Call {
                                started: now,
                                rpc_ids: state.rpc_ids.clone(),
                                prepared: V::Null,
                            },
                        );
                    }
                }
                if kind == "tool/result" {
                    if let Some(call) = state.calls.remove(id) {
                        out = result(&a, &state, call, now);
                    }
                }
            }
        }
    }
    if reset || state.mixed {
        out["review"] = json!(state
            .calls
            .values()
            .filter_map(|c| c.prepared["ticketId"].as_str())
            .collect::<Vec<_>>());
        state.calls.clear();
    }
    out["state"] = match kind {
        "turn/start" => json!(Turn {
            turn: turn.clone(),
            ..Turn::default()
        }),
        "turn/end" if reset => V::Null,
        _ => json!(state),
    };
    out
}

pub(super) fn prepare(a: &V) -> Result<V, String> {
    let t = &a["ticket"];
    let state = &a["state"];
    let origin = &state["origin"];
    let Some(call) = a["callId"].as_str().and_then(|id| state["calls"].get(id)) else {
        return Ok(V::Null);
    };
    if origin.is_null() || truth(&state["mixed"]) {
        return Ok(V::Null);
    }
    if truth(&call["prepared"]) {
        return Err("Duplicate dispatch attempt.".into());
    }
    let (bot, user) = (&origin["botId"], &origin["sender"]);
    if int(&t["createdAt"]) < int(&call["started"])
        || !present(&t["mediaScope"])
        || scope(bot, user).as_deref() != t["mediaScope"].as_str()
    {
        return Err("The dispatch origin changed before ticket creation.".into());
    }
    Ok(
        json!({"ticketId":t["id"],"boundAt":t["createdAt"],"sessionId":t["requester"]["sessionId"],
        "botId":bot,"toUserId":user,"assignee":a["assignee"],"requester":t["requester"]["botId"],
        "worker":t["botId"],"rpcIds":call["rpcIds"]}),
    )
}

pub(super) fn proof(a: &V) -> bool {
    ["sessionId", "rpcId", "messageId", "hash"]
        .iter()
        .all(|k| present(&a[k]) && a["record"][k] == a[k])
}

pub(super) fn confirm(a: &V) -> &'static str {
    if !recover(a) {
        return "review";
    }
    match a["tickets"].as_array().map(|v| v.as_slice()) {
        Some([]) => "retry",
        Some([ticket]) if handoff(&json!({"ticket":ticket,"route":a["route"]})) => "bind",
        _ => "review",
    }
}

pub(super) fn recover(a: &V) -> bool {
    let route = &a["route"];
    !truth(&route["review"])
        && matches!((int(&a["now"]),int(&route["preparedAt"])), (Some(now),Some(at)) if (0..=WEEK).contains(&(now-at)))
}

pub(super) fn handoff(a: &V) -> bool {
    let r = &a["route"];
    let t = match a.get("tickets") {
        None => &a["ticket"],
        Some(values) => match rows(values) {
            [ticket] => ticket,
            _ => return false,
        },
    };
    let requester = &t["requester"];
    let panel = panel(&r["sessionId"]);
    if a["mode"] == "prepare"
        && (![
            "ticketId",
            "assignee",
            "worker",
            "botId",
            "toUserId",
            "requester",
            "sessionId",
        ]
        .iter()
        .all(|k| present(&r[k]))
            || int(&t["createdAt"]).is_none()
            || rows(&r["rpcIds"]).is_empty()
            || !rows(&r["rpcIds"]).iter().all(present))
    {
        return false;
    }
    if a["mode"] == "verify"
        && (a["bound"].is_null()
            || !["sessionId", "boundAt", "botId", "toUserId"]
                .iter()
                .all(|k| a["bound"][k] == r[k]))
    {
        return false;
    }
    if a["mode"] == "publication" && truth(&t["relay"]) {
        return false;
    }
    present(&r["ticketId"])
        && !truth(&r["review"])
        && clear(t, &["board", "parentId", "archivedAt"])
        && !truth(&requester["ticketId"])
        && requester["kind"] == "session"
        && !truth(&t["origin"]["via"])
        && t["id"] == r["ticketId"]
        && t["createdAt"] == r["boundAt"]
        && t.get("dispatchKey") == r.get("dispatchKey")
        && present(&t["mediaScope"])
        && scope(&r["botId"], &r["toUserId"]).as_deref() == t["mediaScope"].as_str()
        && requester["sessionId"] == r["sessionId"]
        && requester["botId"] == r["requester"]
        && t["botId"] == r["worker"]
        && t["origin"]["threadKey"] == panel
        && (!truth(&t["showIn"]) || t["showIn"] == panel)
}

// Paths are normalized by the host with the current platform's path rules.
pub(super) fn atlas(a: &V) -> Option<V> {
    let archived = a["archived"].as_array()?;
    let mut primaries = rows(&a["bots"]).iter().filter(|b| b["role"] == "primary");
    let bot = primaries.next()?;
    if primaries.next().is_some() || !present(&bot["id"]) || !present(&bot["sessionId"]) {
        return None;
    }
    let topic = &a["topics"][s(&bot["id"])];
    let enrolled = &a["enrolled"];
    if truth(enrolled) && *enrolled != bot["id"] {
        return None;
    }
    if *enrolled != bot["id"]
        && topic["current"]["sessionId"] != a["previous"]
        && !rows(&topic["history"])
            .iter()
            .any(|t| t["sessionId"] == a["previous"])
    {
        return None;
    }
    if a["stale"] == true {
        return Some(json!({"stale":true}));
    }
    let next = &bot["sessionId"];
    if topic["current"]["sessionId"] != *next || archived.contains(next) {
        return Some(json!({"keep":true}));
    }
    let mut owners = rows(&a["spaces"])
        .iter()
        .filter(|w| rows(&w["sessionIds"]).contains(next));
    if owners.next()?["path"] != a["workspace"] || owners.next().is_some() {
        return None;
    }
    Some(json!({"session":next,"id":bot["id"],"title":bot["name"]}))
}

#[test]
fn prepared_turn_requires_a_single_source() {
    let a = json!({"sessionId":"s","type":"user/message","rpc":"u","origin":{"botId":"b","sender":"other"},
        "state":{"turn":1,"mixed":false,"origin":{"botId":"b","sender":"owner"},"rpcIds":["r"],
        "calls":{"x":{"started":23,"rpcIds":["r"],"prepared":{"ticketId":"a"}}}}});
    let out = capture(a);
    assert_eq!(out["review"], json!(["a"]));
    assert_eq!(out["state"]["mixed"], true);
    assert_eq!(out["state"]["calls"], json!({}));
}

#[test]
fn recovery_decisions_are_tied_to_a_valid_preparation_window() {
    let mut a = json!({"route":{"preparedAt":100},"tickets":[],"now":101});
    assert_eq!(confirm(&a), "retry");
    a["tickets"] = json!([{}, {}]);
    assert_eq!(confirm(&a), "review");
    a["tickets"] = json!([]);
    for clock in [99, 101 + WEEK] {
        a["now"] = json!(clock);
        assert_eq!(confirm(&a), "review");
    }
}
