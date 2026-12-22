use super::*;

fn external(v: &Value) -> bool {
    v["kind"] == "codingns-external-turn"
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

// Compact projection of the native event stream. Provider and turn IDs remain
// opaque to Rust. Each external notice gets its own nonzero ordinal. Repeated
// identities are folded into the native Map only when the host materializes it.
fn sync(a: &Value) -> Result<Value, String> {
    let start = &a["cursor"];
    let mut current = start["current"].as_i64().unwrap_or(0);
    let mut replied = start["replied"] == true;
    let mut ordinal = start["ordinal"].as_i64().unwrap_or(0);
    if !(0..=i32::MAX.into()).contains(&ordinal) || current.unsigned_abs() > ordinal as u64 {
        return Err("Invalid CodingNS replay cursor".into());
    }
    let mut queues: [Vec<i64>; 2] = [0usize, 1].map(|i| {
        rows(&start["queues"][i])
            .iter()
            .map(|v| v.as_i64().unwrap_or_default())
            .collect()
    });
    let mut delivered = Vec::new();
    let mut suppressed = Vec::new();
    let mut attempts = Vec::new();
    let mut edits = rows(&a["edits"]).iter();
    let tape = a["tape"].as_str().ok_or("Missing CodingNS recovery tape")?;
    for e in tape.bytes() {
        match e {
            b'S' => {
                current = 0;
                replied = false;
            }
            b'I' => {
                let edit = edits.next().ok_or("Missing inbox edit")?;
                let q = match edit[0].as_str() {
                    Some("next-turn") => &mut queues[0],
                    Some("next-step") => &mut queues[1],
                    _ => return Err("Invalid inbox target".into()),
                };
                let offset = edit[1].as_i64().unwrap_or(0);
                let start = if offset < 0 {
                    (q.len() as u64).saturating_sub(offset.unsigned_abs())
                } else {
                    (offset as u64).min(q.len() as u64)
                };
                let end = start
                    .saturating_add(edit[2].as_u64().unwrap_or_default())
                    .min(q.len() as u64);
                q.splice(
                    start as usize..end as usize,
                    rows(&edit[3]).iter().map(|v| {
                        if v == true {
                            ordinal += 1;
                            ordinal
                        } else {
                            0
                        }
                    }),
                );
            }
            b'U' | b'u' => {
                ordinal += 1;
                current = if e == b'U' { ordinal } else { -ordinal };
                attempts.push(ordinal);
            }
            b'R' => replied = true,
            b'C' | b'A' | b'E' => {
                if current > 0 && replied && e == b'C' {
                    delivered.push(current)
                } else if current != 0 && e == b'A' {
                    suppressed.push(current.abs())
                }
                current = 0;
                replied = false;
            }
            _ => return Err("Unknown CodingNS recovery event".into()),
        }
    }
    if edits.next().is_some() {
        return Err("Unused inbox edit".into());
    }
    let pending: Vec<_> = std::iter::once(current.abs())
        .chain(queues.iter().flatten().copied())
        .filter(|v| *v > 0)
        .collect();
    Ok(
        json!({"pending":pending,"delivered":delivered,"suppressed":suppressed,"attempts":attempts,
        "cursor":{"current":current,"replied":replied,"ordinal":ordinal,"queues":queues}}),
    )
}
fn supports(id: &Value) -> bool {
    matches!(id.as_str(), Some("claude-code" | "zcode"))
}

pub(super) fn dispatch(op: &str, a: Value) -> Result<Value, String> {
    Ok(match op {
        "read" => read(&a),
        "sync" => return sync(&a),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuation_preserves_an_unfinished_turn_and_inbox_order() {
        let first = sync(&json!({
            "tape":"ISUR","edits":[["next-step",0,0,[true,false,true]]]
        }))
        .unwrap();
        assert_eq!(first["attempts"], json!([3]));
        assert_eq!(first["pending"], json!([3, 1, 2]));
        let next = sync(&json!({
            "cursor":first["cursor"],"tape":"CISuRCSUA",
            "edits":[["next-step",-1,1,[true]]]
        }))
        .unwrap();
        assert_eq!(next["delivered"], json!([3]));
        assert_eq!(next["suppressed"], json!([6]));
        assert_eq!(next["pending"], json!([1, 4]));
        assert_eq!(next["attempts"], json!([5, 6]));
    }

    #[test]
    fn missing_edits_and_unknown_operations_cannot_advance_the_cursor() {
        for a in [
            json!({"tape":"IX"}),
            json!({"tape":"S?"}),
            json!({"tape":"SR","edits":[[]]}),
            json!({"tape":"C","cursor":{"ordinal":0,"current":1}}),
        ] {
            assert!(sync(&a).is_err());
        }
    }
}
