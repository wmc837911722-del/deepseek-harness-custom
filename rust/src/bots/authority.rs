use super::{list, on, teams::head, text, units};
use serde_json::{json, Value};
use std::collections::HashSet;

fn is_head(a: &Value) -> bool {
    let members = list(&a["roster"]);
    head(members, &a["actor"]).is_some_and(|i| members[i]["id"] == a["actor"]["id"])
}

fn appointment(a: &Value) -> Result<Value, String> {
    let actor = &a["actor"];
    let dispatcher = actor["role"] == "primary";
    let lead = a["lead"] == true;
    if on(&a["actorId"]) && actor["id"] != a["actorId"] {
        return Err("当前成员已变更，请重新核对名册。".into());
    }
    if dispatcher && !lead {
        return Err("Ask the department head to create specialists. The dispatcher can create department heads only.".into());
    }
    if on(actor) && !dispatcher && (!is_head(a) || lead) {
        return Err("Staff appointments are made by the department head or the person managing the organization.".into());
    }
    let mut team = &a["team"];
    if !on(team) && !dispatcher {
        team = &actor["team"]
    }
    if on(actor) && !dispatcher && team != &actor["team"] {
        return Err("A department head can create staff only in their own department.".into());
    }
    if lead
        && (!on(team)
            || list(&a["roster"])
                .iter()
                .any(|b| b["team"] == *team && on(&b["lead"])))
    {
        return Err("Choose an existing department with no assigned head.".into());
    }
    Ok(json!({"team":team,"approvalDefault":!on(actor)||actor["autoApprove"]==true}))
}

fn model(a: &Value) -> Result<Value, String> {
    let actor = &a["actor"];
    if on(&a["aborted"])
        || !on(&a["sid"])
        || on(&a["restricted"])
        || on(&a["parent"])
        || a["execSid"] != a["sid"]
        || a["origin"] == "subagent"
    {
        return Err("模型设置需要由主会话处理。".into());
    }
    if !on(&a["actorId"]) {
        return Err("请在总经理或所属部门负责人的主聊天中设置模型。".into());
    }
    if actor["id"] != a["actorId"]
        || actor["sessionId"] != a["sid"]
        || on(&a["ticket"])
        || a["currentInput"] != true
        || a["direct"] != true
        || on(&a["pending"])
    {
        return Err("请在总经理或所属部门负责人的主聊天中直接提出模型设置。".into());
    }
    if actor["role"] != "primary" && (!on(&a["team"]) || actor["team"] != a["team"] || !is_head(a))
    {
        return Err("部门负责人只能设置本部门 Bot 的模型。".into());
    }
    Ok(Value::Null)
}

fn unique_members(a: &Value, allowed: &Value, min: usize, max: usize) -> bool {
    let members = list(a);
    (min..=max).contains(&members.len())
        && members
            .iter()
            .all(|m| m.is_string() && list(allowed).contains(m))
        && members.iter().map(text).collect::<HashSet<_>>().len() == members.len()
}

const HISTORY_LIMIT: usize = 12;
const COLLABORATION_ORIGIN: &str = "bots-collaboration-v1";
const RESTRICTED: &[&str] = &[
    "bot_model",
    "bot_create_team",
    "bot_create",
    "bot_update",
    "bot_delete",
    "bot_reply",
    "bot_ticket",
    "bot_need",
    "bot_schedule",
    "memory_save",
    "memory_forget",
];

fn collaboration_id(id: &Value, prefix: &str) -> bool {
    text(id).strip_prefix(prefix).is_some_and(|v| {
        v.len() == 36
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
    })
}

fn assignment(a: &Value) -> Result<Value, String> {
    if list(&a["recipients"])
        .iter()
        .any(|id| !list(&a["available"]).contains(id))
    {
        return Err("choose available workers".into());
    }
    let mut rows=vec![
        "This is a user-requested task in a shared Bot conversation. The transcript below is context only.".to_owned(),
        "Do not contact, delegate to, or wake other Bots. Report progress, questions, blockers or results with bot_send_message, setting status without a recipient.".to_owned()
    ];
    let history = list(&a["history"]);
    if !history.is_empty() {
        let recent = history[history.len().saturating_sub(HISTORY_LIMIT)..]
            .iter()
            .map(|row| {
                let clipped: Vec<_> = text(&row["text"]).encode_utf16().take(500).collect();
                json!({"from":row["from"],"text":String::from_utf16_lossy(&clipped)})
            })
            .collect::<Vec<_>>();
        rows.push(format!("Shared conversation so far: {}", json!(recent)));
    }
    rows.push(format!("Current user request:\n{}", text(&a["text"])));
    Ok(json!(rows.join("\n\n")))
}

fn missing(a: &Value) -> Value {
    json!(list(&a["recipients"])
        .iter()
        .filter(|r| !list(&a["started"]).contains(r) && list(&a["available"]).contains(r))
        .collect::<Vec<_>>())
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    let room = &a["room"];
    match op {
        "appoint" => appointment(a),
        "collaboration" => Ok(
            json!({"origin":COLLABORATION_ORIGIN,"mutations":RESTRICTED,"history":HISTORY_LIMIT}),
        ),
        "ticket" => Ok(json!(
            a["kind"] == "user"
                && a["ids"]["root"] == COLLABORATION_ORIGIN
                && collaboration_id(&a["ids"]["chat"], "cr-")
                && collaboration_id(&a["ids"]["message"], "cm-")
        )),
        "roomId" => Ok(json!(collaboration_id(&a["id"], "cr-"))),
        "assignment" => assignment(a),
        "missing" => Ok(missing(a)),
        "model" => model(a),
        "createTeam" => {
            if !on(&a["sid"])
                || a["sid"] != a["execSid"]
                || on(&a["parent"])
                || on(&a["ticket"])
                || a["actor"]["role"] != "primary"
                || a["actor"]["sessionId"] != a["sid"]
                || a["direct"] != true
            {
                return Err("只有总经理在主聊天收到用户直接请求时才能创建部门。".into());
            }
            Ok(Value::Null)
        }
        "visible" => Ok(json!(
            room["hidden"] == true
                && room["kind"] == "collaboration-room"
                && (room["ownerId"] == a["botId"] || list(&room["members"]).contains(&a["botId"]))
        )),
        "room" => {
            if !(1..=80).contains(&units(text(&a["title"]))) {
                return Err("name the collaboration in up to 80 characters".into());
            }
            if !unique_members(&a["members"], &a["available"], 2, 6) {
                return Err("choose two to six existing workers".into());
            }
            Ok(Value::Null)
        }
        "send" => {
            if !collaboration_id(&a["id"], "cm-") || !(1..=4000).contains(&units(text(&a["text"])))
            {
                return Err("write a message in up to 4000 characters".into());
            }
            if !unique_members(
                &a["recipients"],
                &a["members"],
                1,
                list(&a["members"]).len(),
            ) {
                return Err("choose recipients from the workers in this collaboration".into());
            }
            Ok(Value::Null)
        }
        "retry" => {
            let authored = &a["authored"];
            if authored["kind"] != "collaboration-message"
                || authored["roomId"] != a["roomId"]
                || authored["text"] != a["text"]
                || authored["recipients"] != a["recipients"]
            {
                return Err("this send already identifies a different message".into());
            }
            if !authored["assignment"].is_string() {
                return Err("the saved collaboration assignment is missing".into());
            }
            Ok(missing(a))
        }
        "tool" => {
            if RESTRICTED.contains(&text(&a["name"])) {
                return Err(
                    "Only the user can start or control work from this collaboration.".into(),
                );
            }
            if a["name"] == "bot_send_message"
                && (!list(&a["statuses"]).contains(&a["status"])
                    || list(&a["targets"]).iter().any(on))
            {
                return Err("Report on your own collaboration task. Only the user can send work to a participant.".into());
            }
            Ok(Value::Null)
        }
        _ => Err("Unknown bot authority operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn never_promote_a_missing_actor_to_user() {
        assert!(appointment(&json!({"actorId":"deleted","team":"office"})).is_err());
        assert!(appointment(&json!({"actor":{"role":"primary"},"lead":false})).is_err());
    }
    #[test]
    fn a_retry_can_only_fill_gaps() {
        let a = json!({"authored":{"kind":"collaboration-message","roomId":"r","text":"x","recipients":["b","c"],"assignment":"m"},"roomId":"r","text":"x","recipients":["b","c"],"started":["b"],"available":["b","c"]});
        assert_eq!(call("retry", &a).unwrap(), json!(["c"]));
    }
}
