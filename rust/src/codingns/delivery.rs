use super::*;

fn external(v: &Value) -> bool {
    v["kind"] == "codingns-external-turn"
}
fn identity(v: &Value) -> String {
    json!([v["providerSessionId"], v["externalTurnId"]]).to_string()
}
fn read(a: &Value) -> Value {
    for row in rows(a).iter().rev() {
        if row["role"] != "user" {
            continue;
        }
        let src = &row["source"];
        if external(src)
            && src["externalTurnId"].is_string()
            && src["providerSessionId"].is_string()
        {
            return json!({"turnId":src["externalTurnId"],"providerSessionId":src["providerSessionId"]});
        }
        if src["kind"] == "user" || !nonempty(&src["kind"]) {
            break;
        }
    }
    Value::Null
}

// Only message identities, inbox offsets and the presence of a text reply
// cross the boundary. Keep the log and the actual output on the host.
fn sync(a: &Value) -> Value {
    let mut queues: [Vec<Option<String>>; 2] = Default::default();
    let mut delivered = Vec::new();
    let mut suppressed = Vec::new();
    let mut attempts = serde_json::Map::new();
    let mut current = None;
    let mut replied = false;
    for e in rows(a) {
        match e["type"].as_str() {
            Some("turn/start") => {
                current = None;
                replied = false
            }
            Some("agent/inbox/spliced") => {
                let q = match e["target"].as_str() {
                    Some("next-turn") => &mut queues[0],
                    Some("next-step") => &mut queues[1],
                    _ => continue,
                };
                let offset = e["start"].as_i64().unwrap_or(0);
                let start = if offset < 0 {
                    (q.len() as u64).saturating_sub(offset.unsigned_abs())
                } else {
                    (offset as u64).min(q.len() as u64)
                };
                let end = start
                    .saturating_add(e["removedCount"].as_u64().unwrap_or_default())
                    .min(q.len() as u64);
                q.splice(
                    start as usize..end as usize,
                    rows(&e["inserted"])
                        .iter()
                        .map(|s| external(s).then(|| identity(s))),
                );
            }
            Some("user/message") if external(&e["source"]) => {
                let key = identity(&e["source"]);
                let count = attempts.entry(key.clone()).or_insert(json!(0));
                *count = json!(count.as_u64().unwrap_or_default() + 1);
                current = Some((
                    key,
                    e["source"]["providerSessionId"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty()),
                ));
            }
            Some("assistant/message") if e["text"] == true => replied = true,
            Some("turn/end") => {
                if let Some((key, bound)) = current.take() {
                    if bound && replied && e["outcome"] == "completed" {
                        delivered.push(key)
                    } else if e["outcome"] == "aborted" && e["reason"] == "user" {
                        suppressed.push(key)
                    }
                }
                replied = false;
            }
            _ => (),
        }
    }
    let pending: Vec<_> = current
        .into_iter()
        .map(|t| t.0)
        .chain(queues.into_iter().flatten().flatten())
        .collect();
    json!({"pending":pending,"delivered":delivered,"suppressed":suppressed,"attempts":attempts})
}
fn supports(id: &Value) -> bool {
    matches!(id.as_str(), Some("claude-code" | "zcode"))
}

pub(super) fn dispatch(op: &str, a: Value) -> Result<Value, String> {
    Ok(match op {
        "read" => read(&a),
        "sync" => sync(&a),
        "supports" => json!(supports(&a)),
        "policy" => json!({"cooldown":15000,"maxQueued":4096,"pollInterval":2000}),
        "bound" => json!(
            supports(&a["adapter"])
                && a["enabled"] == true
                && a["archiving"] == false
                && a["disposed"] != true
                && a["status"] != "archived"
                && a.get("driver").is_none_or(|driver| driver == &a["adapter"])
                && (a["hasStore"] == false
                    || (a["storedAdapter"] == a["adapter"]
                        && a["storedProvider"] == a["expected"]))
                && nonempty(&a["provider"])
                && a["provider"] == a["expected"]
        ),
        "recoverable" => {
            json!(a["status"] != "archived" && a["adapter"] == "zcode" && nonempty(&a["provider"]))
        }
        "retry" => json!(
            a["delivered"] == false
                && a["pending"] == false
                && a["suppressed"] == false
                && a["duplicate"] == false
                && a["attempts"].as_u64().is_some_and(|n| n < 3)
        ),
        _ => return Err("Unknown CodingNS delivery operation".into()),
    })
}
