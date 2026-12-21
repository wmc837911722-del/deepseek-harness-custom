//! Board projections and dependency decisions. Resolve merged IDs and
//! references in the store, then validate the complete projected graph here.
use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
const MAX_AFTER: usize = 10;
const MAX_SETTLED: usize = 500;

fn status(a: &Value) -> Value {
    let tasks = list(&a["tasks"]);
    let mut waiting = Vec::new();
    let (mut done, mut failed, mut stalled, mut open) = (0, 0, 0, 0);
    let mut last = &Value::Null;
    for t in tasks {
        let closed = on(&t["ended"]);
        if !closed {
            open += 1
        }
        if t["at"].as_f64().unwrap_or_default() > last.as_f64().unwrap_or_default() {
            last = &t["at"]
        }
        match text(&t["stage"]) {
            "question" => waiting.push(&t["id"]),
            "failed" if !closed => waiting.push(&t["id"]),
            "failed" => failed += 1,
            "done" => done += 1,
            "stalled" => stalled += 1,
            _ => {}
        }
    }
    let snap = &a["snapshot"];
    let stage = if on(&a["closed"]) {
        if a["outcome"] == "done" {
            "done"
        } else {
            "stopped"
        }
    } else if tasks.is_empty() {
        if on(&a["todo"]) && !on(&a["hasTickets"]) {
            "todo"
        } else {
            snap["status"].as_str().unwrap_or("working")
        }
    } else if !waiting.is_empty() {
        "waiting"
    } else if open > 0 {
        "working"
    } else if done != 0 {
        "done"
    } else if failed != 0 {
        "failed"
    } else {
        "stopped"
    };
    let mut result = json!({"status":stage,"done":done,"failed":failed,"stalled":stalled,"total":tasks.len(),"waiting":waiting});
    if tasks.is_empty() {
        for k in ["total", "done"] {
            if !snap[k].is_null() {
                result[k] = snap[k].clone();
            }
        }
    }
    if open == 0 && !last.is_null() {
        result["endedAt"] = last.clone();
    }
    result
}

fn after(a: &Value) -> Value {
    let mut ids = Vec::new();
    for id in list(&a["after"]).iter().filter_map(Value::as_str) {
        if id.len() == 9
            && id.starts_with('n')
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && a["id"] != id
            && !ids.contains(&id)
        {
            ids.push(id);
            if ids.len() == MAX_AFTER {
                break;
            }
        }
    }
    let mut result = json!({});
    if !ids.is_empty() {
        result["after"] = json!(ids)
    }
    let who = text(&a["startWith"]).trim();
    if !who.is_empty() {
        result["startWith"] = json!(who.chars().take(100).collect::<String>());
    }
    result
}

fn dependencies(a: &Value) -> Result<Value, String> {
    let current = text(&a["id"]);
    let mut ids = Vec::new();
    for node in list(&a["refs"]) {
        let id = text(&node["id"]);
        if id.is_empty() {
            return Err(format!("no card {} to wait for", text(&node["ref"])));
        }
        if id == current {
            return Err("a card cannot wait for itself".into());
        }
        if !ids.contains(&id) {
            ids.push(id)
        }
        if ids.len() > MAX_AFTER {
            return Err(format!("a card waits for at most {MAX_AFTER} others"));
        }
    }
    let edges: HashMap<_, _> = list(&a["edges"])
        .iter()
        .map(|e| (text(&e["id"]), list(&e["after"])))
        .collect();
    let mut seen = HashSet::new();
    for &id in &ids {
        let mut pending = vec![id];
        while let Some(next) = pending.pop() {
            if next == current {
                let label = list(&a["refs"])
                    .iter()
                    .find(|r| r["id"] == id)
                    .and_then(|r| r["card"].as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(id);
                return Err(format!(
                    "{label} already waits for this card: they would wait for each other"
                ));
            }
            if seen.insert(next) {
                if let Some(&children) = edges.get(next) {
                    pending.extend(children.iter().filter_map(Value::as_str));
                }
            }
        }
    }
    Ok(json!(ids))
}

fn prune(a: &Value) -> Value {
    let items = list(&a["items"]);
    let by_id: HashSet<_> = items.iter().map(|n| text(&n["id"])).collect();
    let mut settled: Vec<_> = items
        .iter()
        .filter(|n| {
            !on(&n["mergedInto"])
                && !on(&n["archived"])
                && (matches!(text(&n["status"]), "done" | "failed" | "stopped")
                    || (n["status"].is_null() && on(&n["closed"])))
        })
        .collect();
    settled.sort_by(|a, b| {
        b["updatedAt"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&a["updatedAt"].as_f64().unwrap_or_default())
    });
    let keep = a["keep"].as_f64().map_or(MAX_SETTLED as i64, |v| v as i64);
    let start = if keep < 0 {
        settled
            .len()
            .saturating_sub(keep.unsigned_abs().min(usize::MAX as u64) as usize)
    } else {
        usize::try_from(keep).unwrap_or(usize::MAX)
    };
    let mut drop: HashSet<_> = settled.iter().skip(start).map(|t| text(&t["id"])).collect();
    for n in items {
        let to = text(&n["mergedInto"]);
        if !to.is_empty() && (!by_id.contains(to) || drop.contains(to)) {
            drop.insert(text(&n["id"]));
        }
    }
    json!(items
        .iter()
        .filter_map(|n| drop.contains(text(&n["id"])).then_some(&n["id"]))
        .collect::<Vec<_>>())
}

fn transition(a: &Value) -> Result<Value, String> {
    let mut set = json!({"updatedAt":a["at"]});
    let unset: &[&str] = match text(&a["action"]) {
        "close" => {
            set["closed"] =
                json!({"by":if a["by"]=="user"{"user"}else{"dispatcher"},"at":a["closedAt"]});
            if a["outcome"] == "done" {
                set["closed"]["outcome"] = json!("done")
            }
            &["todo"]
        }
        "start" => {
            if !text(&a["botId"]).is_empty() {
                set["botId"] = a["botId"].clone()
            }
            if on(&a["hasTickets"]) {
                &["todo", "closed", "archivedAt"]
            } else {
                &["todo", "closed", "archivedAt", "snapshot"]
            }
        }
        _ => return Err("Unknown card action".into()),
    };
    Ok(json!({"set":set,"unset":unset}))
}

fn asks(a: &Value) -> Value {
    let rows = list(&a["rows"]);
    let before = a["before"].as_u64().unwrap_or_default() as usize;
    let mut out: Vec<usize> = vec![];
    for (i, row) in rows.iter().enumerate() {
        if i >= before
            && out.iter().any(|&j| {
                if on(&row["id"]) {
                    row["id"] == rows[j]["id"]
                } else {
                    row["at"] == rows[j]["at"] && row["key"] == rows[j]["key"]
                }
            })
        {
            continue;
        }
        out.push(i)
    }
    let added = out.len() > before;
    if out.len() > 20 {
        out.drain(1..out.len() - 19);
    }
    if a["sort"] == true {
        out.sort_by_key(|&i| rows[i]["at"].as_i64().unwrap_or_default())
    }
    json!({"indices":out,"added":added})
}
fn merge(a: &Value) -> Value {
    let mut ids = list(&a["to"]).to_vec();
    for id in list(&a["from"]) {
        if !ids.contains(id) {
            ids.push(id.clone())
        }
    }
    let at = a["first"]
        .as_f64()
        .unwrap_or_default()
        .min(a["second"].as_f64().unwrap_or_default());
    json!({"tickets":ids,"activate":!ids.is_empty(),"createdAt":at})
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "merge" => merge(a),
        "asks" => asks(a),

        "rules" => {
            json!({"MAX_AFTER":MAX_AFTER,"KEEP_SETTLED":MAX_SETTLED,"NEED_STATUSES":["waiting","working","failed","done","stopped","todo"]})
        }
        "status" => status(a),
        "prune" => prune(a),
        "change" => return transition(a),
        "after" => after(a),
        "dependencies" => return dependencies(a),
        "state" => json!(if list(a).iter().all(|s| s == "done") {
            "ready"
        } else if list(a).iter().any(|s| s == "stopped" || s == "failed") {
            "stuck"
        } else {
            "waiting"
        }),
        "canWait" => {
            if on(&a["waiting"]) && a["status"] != "todo" {
                return Err(
                    "only a card in To do waits for others: this one is under way already".into(),
                );
            }
            json!(true)
        }
        "canStart" => json!(
            on(&a["todo"])
                && on(&a["waiting"])
                && !on(&a["busy"])
                && a["now"].as_f64().unwrap_or_default()
                    - a["failedAt"].as_f64().unwrap_or_default()
                    >= 240000.
        ),
        _ => return Err("Unknown board operation".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failures_wait_until_ended() {
        let mut a = json!({"tasks":[{"stage":"failed","id":"a"},{"ended":true,"at":30,"stage":"done","id":"b"}]});
        assert_eq!(status(&a)["status"], "waiting");
        a["tasks"][0]["ended"] = json!(true);
        assert_eq!(status(&a)["status"], "done");
        assert_eq!(status(&a)["endedAt"], 30);
    }
    #[test]
    fn detect_transitive_loop_and_deduplicate() {
        let mut a = json!({"id":"a","refs":[{"id":"b"},{"id":"b"}],"edges":[{"id":"b","after":["c"]},{"id":"c","after":["a"]}]});
        assert!(dependencies(&a).is_err());
        a["edges"][1]["after"] = json!(["b"]);
        assert_eq!(dependencies(&a).unwrap(), json!(["b"]));
    }
}
