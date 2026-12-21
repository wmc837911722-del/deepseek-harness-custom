//! Note policy and ordered search. Secret-looking operations are discarded
//! before entering Wasm. The store issues identifiers and writes the result.
use super::{list, on, text};
use serde_json::{json, Value};
use std::cmp::Reverse;

fn key(s: &str) -> String {
    static SKIP: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"[^\p{L}\p{N}]+").unwrap());
    SKIP.replace_all(&s.to_lowercase(), "").into_owned()
}
fn expired(n: &Value, today: &Value) -> bool {
    on(&n["until"]) && on(today) && text(&n["until"]) < text(today) && !on(&n["pinned"])
}
fn active(a: &Value) -> Value {
    let notes = list(&a["notes"]);
    let mut indices: Vec<_> = (0..notes.len())
        .filter(|&i| !expired(&notes[i], &a["today"]))
        .collect();
    if on(&a["prompt"]) {
        indices.sort_by_key(|&i| {
            Reverse((
                on(&notes[i]["pinned"]),
                notes[i]["updated"].as_i64().unwrap_or_default(),
            ))
        });
        let mut used = 0;
        let budget = a["budget"].as_u64().unwrap_or_default();
        let count = indices.len();
        let take = indices
            .iter()
            .take_while(|&&i| {
                let len = notes[i]["size"].as_u64().unwrap_or_default();
                if used > 0 && used + len > budget {
                    return false;
                }
                used += len + 1;
                true
            })
            .count();
        return json!({"indices":&indices[..take],"hidden":count-take});
    }
    json!(indices)
}

fn apply(a: &Value) -> Value {
    let mut notes = list(&a["notes"]).to_vec();
    let source = &a["source"];
    let now = &a["now"];
    let protected = |n: &Value| on(&n["pinned"]) && source != "user";
    let mut added = 0;
    let mut updated = 0;
    let mut removed = 0;
    let mut touched = vec![];
    for o in list(&a["ops"]) {
        let op = text(&o["op"]);
        if op == "add" {
            if !on(&o["text"]) {
                continue;
            }
            let needle = key(text(&o["text"]));
            if let Some(n) = notes.iter_mut().find(|n| key(text(&n["text"])) == needle) {
                n["updated"] = now.clone();
                if on(&o["until"]) && !protected(n) {
                    n["until"] = o["until"].clone()
                }
                touched.push(n["id"].clone());
            } else {
                let mut n = json!({"id":o["newId"],"text":o["text"],"kind":o["kind"].as_str().unwrap_or("fact"),"source":source,"at":now,"updated":now});
                if on(&o["until"]) {
                    n["until"] = o["until"].clone()
                }
                touched.push(n["id"].clone());
                notes.push(n);
                added += 1;
            }
            continue;
        }
        let idx = if op == "merge" {
            let ids = list(&o["ids"]);
            let mut keep = None;
            let mut i = 0;
            notes.retain(|n| {
                if ids.contains(&n["id"]) && !protected(n) {
                    if keep.is_some() {
                        removed += 1;
                        return false;
                    }
                    keep = Some(i);
                }
                i += 1;
                true
            });
            keep
        } else {
            notes.iter().position(|n| n["id"] == o["id"])
        };
        let Some(i) = idx else { continue };
        if protected(&notes[i]) {
            continue;
        }
        if op == "remove" {
            notes.remove(i);
            removed += 1;
            continue;
        }
        if !matches!(op, "update" | "merge") {
            continue;
        }
        let n = &mut notes[i];
        n["text"] = o["text"].clone();
        if on(&o["kind"]) {
            n["kind"] = o["kind"].clone()
        }
        if on(&o["until"]) {
            n["until"] = o["until"].clone()
        } else if op == "update" && o["until"] == "" {
            if let Some(m) = n.as_object_mut() {
                m.remove("until");
            }
        }
        if op == "merge" && source == "dream" {
            n["source"] = source.clone()
        }
        n["updated"] = now.clone();
        touched.push(n["id"].clone());
        updated += 1;
    }
    let cap = a["cap"].as_u64().unwrap_or(u64::MAX);
    while notes.len() as u64 > cap {
        let Some((victim, _)) = notes
            .iter()
            .enumerate()
            .filter(|(_, n)| !on(&n["pinned"]))
            .min_by_key(|(_, n)| {
                (
                    !matches!(text(&n["source"]), "auto" | "dream"),
                    n["updated"].as_i64().unwrap_or_default(),
                )
            })
        else {
            break;
        };
        notes.remove(victim);
        removed += 1;
    }
    touched.retain(|id| notes.iter().any(|n| n["id"] == *id));
    json!({"notes":notes,"added":added,"updated":updated,"removed":removed,"touched":touched})
}

fn search(a: &Value) -> Value {
    let words = list(&a["words"]);
    let mut out = Vec::new();
    let mut last = None;
    for row in list(&a["rows"]) {
        if last == Some(&row[0]) {
            continue;
        }
        let s = text(&row[2]).to_lowercase();
        if words.iter().all(|w| s.contains(text(w))) {
            last = Some(&row[0]);
            out.push(json!([row[0], row[1]]));
        }
    }
    json!(out)
}
const KINDS: [&str; 6] = [
    "fact",
    "preference",
    "person",
    "project",
    "procedure",
    "lesson",
];

fn instructions(a: &Value) -> Value {
    let mut out = vec![];
    for (index, r) in list(a).iter().take(60).enumerate() {
        if !r.is_object() {
            continue;
        }
        let op = if r["op"].is_null() {
            if on(&r["hasId"]) {
                "update"
            } else {
                "add"
            }
        } else {
            text(&r["op"])
        };
        let mut item = json!({"index":index,"op":op});
        match op {
            "remove" | "delete" | "forget" if r["id"].is_string() => {
                out.push(json!({"index":index,"op":"remove","id":r["id"]}));
                continue;
            }
            "update" if r["id"].is_string() => item["id"] = r["id"].clone(),
            "merge" if !list(&r["ids"]).is_empty() => {
                item["ids"] = json!(list(&r["ids"]).iter().take(20).collect::<Vec<_>>())
            }
            "add" => {}
            _ => continue,
        }
        if !on(&r["content"]) {
            continue;
        }
        if KINDS.contains(&text(&r["kind"])) {
            item["kind"] = r["kind"].clone()
        }
        if on(&r["until"]) {
            item["until"] = r["until"].clone()
        } else if op == "update" && r["clear"] == true {
            item["until"] = json!("")
        }
        out.push(item)
    }
    json!(out)
}

// Only panel operations may override pins. Background edits enter apply()
// directly and never use this manual path.
fn manual(a: &Value) -> Result<Value, String> {
    let mut notes = list(&a["notes"]).to_vec();
    let id = &a["id"];
    if a["remove"] == true {
        let before = notes.len();
        notes.retain(|r| r["id"] != *id);
        return Ok(json!({"changed":notes.len()!=before,"notes":notes}));
    }
    let found = if on(id) {
        Some(
            notes
                .iter()
                .position(|n| n["id"] == *id)
                .ok_or("no such note")?,
        )
    } else {
        None
    };
    let mut item = if let Some(i) = found {
        notes[i].clone()
    } else {
        if !on(&a["text"]) {
            return Err("write the note first".into());
        }
        let wanted = key(text(&a["text"]));
        if let Some(n) = notes.iter().find(|n| key(text(&n["text"])) == wanted) {
            return Ok(json!({"changed":false,"item":n}));
        }
        let source = match text(&a["source"]) {
            "auto" | "dream" | "tool" => text(&a["source"]),
            _ => "user",
        };
        json!({"id":a["newId"],"at":a["now"],"kind":"fact","source":source})
    };
    if on(&a["text"]) {
        item["text"] = a["text"].clone()
    }
    if KINDS.contains(&text(&a["kind"])) {
        item["kind"] = a["kind"].clone()
    }
    if let Some(m) = item.as_object_mut() {
        if a["hasUntil"] == true {
            if on(&a["until"]) {
                m.insert("until".into(), a["until"].clone());
            } else {
                m.remove("until");
            }
        }
        if let Some(pin) = a["pinned"].as_bool() {
            if pin {
                m.insert("pinned".into(), json!(true));
            } else {
                m.remove("pinned");
            }
        }
    }
    item["updated"] = a["now"].clone();
    if let Some(i) = found {
        notes[i] = item.clone()
    } else {
        notes.push(item.clone());
        if notes.len() as u64 > a["cap"].as_u64().unwrap_or(u64::MAX) {
            let pruned = apply(&json!({"notes":notes,"cap":a["cap"]}));
            return Ok(json!({"changed":true,"item":item,"notes":pruned["notes"]}));
        }
    }
    Ok(json!({"changed":true,"item":item,"notes":notes}))
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "manual" => return manual(a),
        "instructions" => instructions(a),

        "apply" => apply(a),
        "expired" => json!(expired(&a["note"], &a["today"])),
        "active" => active(a),
        "order" => {
            let mut order: Vec<_> = list(a)
                .iter()
                .enumerate()
                .filter(|(_, t)| !t.is_null())
                .collect();
            order.sort_by(|(_, x), (_, y)| {
                y.as_f64()
                    .unwrap_or_default()
                    .total_cmp(&x.as_f64().unwrap_or_default())
            });
            json!(order.into_iter().map(|(i, _)| i).collect::<Vec<_>>())
        }
        "search" => search(a),
        _ => return Err(format!("unknown memory operation {op}")),
    })
}
