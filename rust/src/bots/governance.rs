//! Roster, assignment and human-approval policies. The host supplies an ordered
//! projection of the roster, applies the delta, then writes the file once.
use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::HashSet;

fn profile(b: &Value) -> Value {
    let team = text(&b["team"]);
    let primary = b["primary"] == true;
    let mut role = json!({"role":if primary {"primary"} else {"bot"}});
    if (1..=40).contains(&team.len())
        && team
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        role["team"] = json!(team);
        if !primary
            && b["lead"] == true
            && (b["previous"].is_null() || b["previous"] == team || b["appointed"] == true)
        {
            role["lead"] = json!(true);
        }
    }
    if b["autoApprove"] == true {
        role["autoApprove"] = json!(true)
    }
    role
}

fn roster(a: &Value) -> Result<Value, String> {
    let rows = list(&a["rows"]);
    let action = text(&a["action"]);
    let index = a["index"]
        .as_u64()
        .map(|n| n as usize)
        .filter(|&n| n < rows.len());
    let mut handle = text(&a["handle"]).to_owned();
    let mut primary = rows.iter().position(|b| b["primary"] == true);
    let mut replace = None;
    match action {
        "save" => {
            let candidate = index.unwrap_or(rows.len());
            let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
            if !(1..=32).contains(&handle.len())
                || !handle.starts_with(|c: char| c.is_ascii_alphanumeric())
                || !handle.ends_with(|c: char| c.is_ascii_alphanumeric())
                || !handle.bytes().all(|b| alnum(b) || b == b'-')
            {
                return Err(format!(
                    "handle \"{handle}\" must be lowercase letters, digits and dashes"
                ));
            }
            let used: HashSet<&str> = rows
                .iter()
                .enumerate()
                .filter(|(i, _)| Some(*i) != index)
                .map(|(_, b)| text(&b["handle"]))
                .collect();
            if used.contains(handle.as_str()) {
                if index.is_some() || on(&a["named"]) {
                    return Err(format!("handle @{handle} is taken"));
                }
                let base = handle;
                let mut i = 2;
                loop {
                    // Validated handles are ASCII. Reserve room before checking
                    // uniqueness so normalization on reload cannot undo the suffix.
                    let suffix = format!("-{i}");
                    let head = &base[..base.len().min(32 - suffix.len())];
                    handle = format!("{}{suffix}", head.trim_end_matches('-'));
                    if !used.contains(handle.as_str()) {
                        break;
                    }
                    i += 1;
                }
            }
            let mut names = HashSet::new();
            for app in list(&a["servers"]) {
                let name = text(app);
                if !names.insert(name) {
                    return Err(format!("two apps share the server name \"{name}\""));
                }
            }
            if a["primary"] == true {
                primary = Some(candidate)
            } else if primary == index || primary.is_none() {
                primary = Some(0)
            }
            if a["lead"] == true && primary != Some(candidate) {
                replace = Some(&a["team"])
            }
        }
        "select" if index.is_some() => primary = index,
        "remove" if index.is_some() => {
            if primary == index {
                primary = (0..rows.len()).find(|n| Some(*n) != index)
            }
        }
        _ => return Err("invalid roster update".into()),
    }
    let mut clear = vec![];
    let mut demote = vec![];
    for (i, b) in rows.iter().enumerate() {
        if action == "remove" && index == Some(i) {
            continue;
        }
        if b["primary"] == true && Some(i) != primary {
            demote.push(i)
        }
        if b["lead"] == true
            && (Some(i) == primary || (Some(i) != index && replace == Some(&b["team"])))
        {
            clear.push(i)
        }
    }
    Ok(json!({"handle":handle,"primary":primary,"demote":demote,"clear":clear}))
}

fn answers(a: &Value) -> Result<Value, String> {
    let questions = list(&a["questions"]);
    let incoming = list(&a["answers"]);
    if !a["answers"].is_array() || questions.len() != incoming.len() {
        return Err(format!(
            "give one answer for each of the {} question(s)",
            questions.len()
        ));
    }
    let mut out = Vec::new();
    for q in questions {
        let id = text(&q["id"]);
        let mut mine = incoming
            .iter()
            .filter(|r| r.is_object() && q["id"] == r["id"]);
        let r = match (mine.next(), mine.next()) {
            (Some(r), None) => r,
            _ => return Err(format!("answer question \"{id}\" exactly once")),
        };
        let Some(labels) = r["selected"]
            .as_array()
            .filter(|v| v.iter().all(|x| x.is_string()))
        else {
            return Err(format!(
                "\"selected\" of question \"{id}\" must be a list of option labels"
            ));
        };
        let mut seen = HashSet::new();
        let mut selected = Vec::new();
        for label in labels {
            if !seen.insert(text(label)) {
                continue;
            }
            if !list(&q["options"]).contains(label) {
                return Err(format!(
                    "\"{}\" is not an option of question \"{id}\"",
                    text(label)
                ));
            }
            selected.push(label);
        }
        let custom = text(&r["custom"]);
        let count = selected.len() + usize::from(!custom.is_empty());
        if count == 0 {
            return Err(format!("question \"{id}\" has no answer"));
        }
        if count > 1 && !on(&q["multiSelect"]) {
            return Err(format!("question \"{id}\" takes one answer"));
        }
        let mut item = json!({"id":q["id"],"selected":selected});
        if !custom.is_empty() {
            item["custom"] = json!(custom)
        }
        out.push(item);
    }
    Ok(json!(out))
}

fn assignment(a: &Value) -> Result<Value, String> {
    if !on(&a["body"]) {
        return Err("text must not be empty".into());
    }
    if on(&a["same"])
        && !(a["phase"] == "coordinate"
            && a["team"] == "dev"
            && a["lead"] == true
            && on(&a["home"]))
    {
        return Err(if on(&a["router"]){"you are the dispatcher: hand the work to a teammate, the closest fit (any of them can look things up and write); answer yourself only from what you already know"}else{"a bot cannot message itself"}.into());
    }
    if on(&a["targetRouter"]) {
        return Err(format!("@{} is the dispatcher and takes no tasks; message it without a task, or give the work to the teammate who does it",text(&a["target"])));
    }
    Ok(json!(true))
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "draft" => json!({"first":a["count"]==0,"grant":a["default"]==true&&a["allowed"]==true}),
        "profiles" => Value::Array(list(a).iter().map(profile).collect()),
        "profile" => profile(a),
        "roster" => return roster(a),
        "assignment" => return assignment(a),
        "append" => json!(
            !on(&a["collaboration"])
                && (on(&a["same"])
                    || on(&a["router"])
                    || on(&a["author"]) && !on(&a["nested"]) && on(&a["home"]))
        ),
        "answers" => answers(a).unwrap_or_else(Value::String),
        "approval" => json!(if a["enabled"] != true
            || text(&a["tool"]).trim().is_empty()
            || text(&a["tool"])
                .chars()
                .any(|c| c.is_control() || c == '\u{fffd}')
            || !a["interactive"].is_array()
            || list(&a["interactive"]).contains(&a["tool"])
        {
            "ask"
        } else if a["aborted"] == true {
            "cancelled"
        } else {
            "allowed-once"
        }),
        "outcome" => json!(matches!(text(&a["outcome"]), "allowed-once" | "rejected")),
        _ => return Err(format!("unsupported governance operation {op}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn approval() {
        for enabled in [json!(false), json!(true), json!("true"), json!(1)] {
            for tool in ["desktop", "screenshot", "ordinary"] {
                let req =
                    json!({"enabled":enabled,"tool":tool,"interactive":["desktop","screenshot"]});
                assert_eq!(
                    call("approval", &req).unwrap() == "allowed-once",
                    enabled == true && tool == "ordinary"
                );
            }
        }
    }
    #[test]
    fn questions() {
        let mut a = json!({"questions":[{"id":"q","options":["a","b"]}],"answers":[{"id":"q","selected":["a","a"]}]});
        assert_eq!(answers(&a).unwrap()[0]["selected"], json!(["a"]));
        a["answers"][0]["custom"] = json!("other");
        assert!(answers(&a).is_err());
        a["questions"][0]["multiSelect"] = json!(true);
        assert_eq!(answers(&a).unwrap()[0]["custom"], "other");
        a["answers"][0]["selected"] = json!(["unknown"]);
        assert!(answers(&a).is_err());
    }
    #[test]
    fn self_assignment() {
        let mut a = json!({"body":true,"same":true,"lead":true,"team":"dev","phase":"coordinate","home":true});
        assert!(assignment(&a).is_ok());
        for k in ["lead", "team", "phase", "home"] {
            let prev = a[k].take();
            assert!(assignment(&a).is_err());
            a[k] = prev;
        }
    }
}
