//! Decide which scoped metadata may be read before selection. Return only
//! image IDs and local array indices. Attachment bytes remain in Harness.
use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::HashSet;

fn has_media(row: &Value) -> bool {
    !list(&row["images"]).is_empty() || on(&row["files"])
}

fn image_ids(input: &Value, mobile: bool) -> Result<Vec<&str>, String> {
    const INVALID: &str = "Choose valid image IDs from this conversation.";
    let rows = if input.is_array() {
        list(input)
    } else if mobile {
        return Err(INVALID.into());
    } else {
        std::slice::from_ref(input)
    };
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for item in rows {
        let id = text(item).trim();
        let id = id.strip_prefix("image/").unwrap_or(id);
        if !(6..=160).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
        {
            if mobile {
                return Err(INVALID.into());
            }
        } else if seen.insert(id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

fn route(a: &Value) -> Result<Value, String> {
    let mine = on(&a["mine"]);
    let origins = list(&a["origins"]);
    let home = text(&a["home"]);
    let hint = match text(&a["chosen"]) {
        "panel" => home,
        s => s,
    };
    let ticket = if mine {
        ""
    } else {
        ["scope", "verified", "thread"]
            .iter()
            .map(|k| text(&a[*k]))
            .find(|s| !s.is_empty())
            .unwrap_or_default()
    };
    let keys = |s: &str| !s.is_empty() && origins.iter().any(|r| r["key"] == s);
    let key = if mine {
        text(&a["sid"])
    } else if keys(hint) {
        hint
    } else if keys(ticket) {
        ticket
    } else if origins.len() == 1 {
        text(&origins[0]["key"])
    } else if !hint.is_empty() {
        hint
    } else if !ticket.is_empty() {
        ticket
    } else {
        home
    };
    let source = origins.iter().find(|row| row["key"] == key);
    if origins.len() > 1
        && origins.iter().any(has_media)
        && (source.is_none() || (!mine && hint.is_empty() && ticket.is_empty()))
    {
        return Err("Attachments came from separate conversations. Choose the source thread; send separate requests for unaddressable inputs.".into());
    }
    let current = source.unwrap_or(&Value::Null);
    if has_media(current)
        && !mine
        && ((!hint.is_empty() && hint != key && !(hint == home && origins.len() == 1))
            || (!ticket.is_empty() && ticket != key))
    {
        return Err("These attachments came from another conversation. Add them from the task’s own source.".into());
    }
    let files = &a["files"];
    let incoming = list(&current["images"]);
    if current["inputs"].as_u64().unwrap_or_default() > 1
        && ((!incoming.is_empty() && a["images"].is_null())
            || (on(&current["files"]) && files.is_null()))
    {
        return Err("Multiple messages share this turn and at least one carries attachments. Select the image IDs in images and the file IDs or filenames in files for this recipient; [] sends none of that type.".into());
    }
    let mobile = !mine && key.starts_with("weixin:");
    let images = if a["images"].is_null() {
        incoming.iter().map(text).collect()
    } else {
        image_ids(&a["images"], mobile)?
    };
    if !files.is_null() && !files.is_array() {
        return Err("files must be an array".into());
    }
    if images.len() > 10 {
        return Err(if mobile {"Too many images to dispatch at once. Select at most ten image IDs per batch and account for all remaining images."} else {"a message carries at most 10 images"}.into());
    }
    let missing = images.iter().any(|id| !incoming.iter().any(|v| v == id));
    let file_lookup = !list(files).is_empty();
    let lookup = if mobile && (missing || file_lookup) {
        "mobile"
    } else if (mine && file_lookup) || (missing && (mine || !on(&a["sender"]))) {
        "session"
    } else if missing {
        "store"
    } else {
        ""
    };
    Ok(
        json!({"route":key,"mobile":mobile,"ticketKey":ticket,"lookup":lookup,"images":images,
        "taskFiles":mine && file_lookup, "olderFiles":mobile && file_lookup}),
    )
}

fn select(a: &Value) -> Result<Value, String> {
    let plan = &a["plan"];
    let mut allowed: HashSet<_> = list(&a["current"]).iter().map(text).collect();
    for row in list(&a["history"]) {
        let accept = match text(&plan["lookup"]) {
            "mobile" => true, // prefiltered by bots.delivery.uploads
            "session" => row["kind"] == "user/message" && (on(&a["mine"]) || !on(&row["rpc"])),
            "store" => {
                row["to"] == a["sender"]
                    && !on(&row["ticket"])
                    && (if on(&row["scope"]) {
                        &row["scope"]
                    } else {
                        &row["thread"]
                    }) == &plan["route"]
            }
            _ => false,
        };
        if accept {
            allowed.extend(list(&row["images"]).iter().map(text));
        }
    }
    if on(&a["mine"]) {
        allowed.extend(list(&a["mineImages"]).iter().map(text));
    }
    if list(&plan["images"])
        .iter()
        .any(|id| !allowed.contains(text(id)))
    {
        return Err("Choose images received in the selected conversation or task.".into());
    }
    let refs = list(&a["files"]);
    let attachments = list(&a["attachments"]);
    let candidates: Vec<_> = refs.iter().chain(attachments.iter()).collect();
    let mut selected = HashSet::new();
    let all = a["selectors"].is_null();
    for selector in list(&a["selectors"]) {
        let key = text(selector);
        if plan["mobile"] == true {
            if let Some(i) = attachments.iter().position(|f| f["attachmentId"] == key) {
                selected.insert(i + refs.len());
                continue;
            }
        }
        let mut matches = candidates.iter().enumerate().filter(|(_, f)| {
            !key.is_empty()
                && ["path", "attachmentId", "name"]
                    .iter()
                    .any(|k| f[*k] == key)
        });
        let Some((idx, _)) = matches.next().filter(|_| matches.next().is_none()) else {
            return Err(
                "Choose a unique file ID, received filename or referenced path from this input."
                    .into(),
            );
        };
        selected.insert(idx);
    }
    Ok(json!({
        "files":(0..refs.len()).filter(|i|all || selected.contains(i)).collect::<Vec<_>>(),
        "attachments":(0..attachments.len()).filter(|i|all || selected.contains(&(refs.len()+i))).collect::<Vec<_>>()
    }))
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    match op {
        "route" => route(a),
        "select" => select(a),
        "older" => {
            let requested: HashSet<_> = list(&a["selectors"])
                .iter()
                .filter_map(Value::as_str)
                .collect();
            Ok(json!(list(&a["rows"])
                .iter()
                .enumerate()
                .filter_map(|(i, r)| {
                    (requested.contains(text(&r["name"]))
                        || requested.contains(text(&r["attachmentId"])))
                    .then_some(i)
                })
                .collect::<Vec<_>>()))
        }
        "remember" => {
            let ids = list(&a["images"]);
            let skip = if text(&a["thread"]).starts_with("weixin:") {
                0
            } else {
                ids.len().saturating_sub(10)
            };
            Ok(json!(&ids[skip..]))
        }
        _ => Err("Unknown attachment operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn avoid_cross_thread_and_oversized_mobile_dispatch() {
        let mut a = json!({"origins":[{"key":"weixin:a","files":1},{"key":"weixin:b"}]});
        assert!(route(&a).is_err());
        a["chosen"] = json!("weixin:a");
        a["scope"] = json!("weixin:b");
        assert!(route(&a).is_err());
        a["scope"] = json!("weixin:a");
        a["images"] = json!((0..11).map(|n| format!("mobile-{n}")).collect::<Vec<_>>());
        assert!(route(&a).unwrap_err().contains("ten image IDs"));
        a["images"] = json!(["image/mobile-1", "mobile-1"]);
        assert_eq!(route(&a).unwrap()["images"], json!(["mobile-1"]));
    }
    #[test]
    fn mobile_ids_take_priority_and_filenames_must_be_unique() {
        let mut a = json!({"plan":{"mobile":true},"attachments":[{"attachmentId":"aa1234","name":"file"},{"attachmentId":"bb1234","name":"file"},{"attachmentId":"cc1234","name":"aa1234"}],"selectors":["file"]});
        assert!(select(&a).is_err());
        a["selectors"] = json!(["aa1234"]);
        assert_eq!(select(&a).unwrap()["attachments"], json!([0]));
        a["plan"]["mobile"] = json!(false);
        assert!(select(&a).is_err());
    }
}
