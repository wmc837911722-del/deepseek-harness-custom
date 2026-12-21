//! Codingns4DSH 0.3.0-rc.3 portable policy. Host identities, subscriptions,
//! callbacks and credentials stay in their originating process.
use serde_json::{json, Value};
use std::collections::HashSet;
mod approval;
mod binding;
mod delivery;
mod history;
mod quota;
mod roles;
mod session;

fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn trim(s: &str) -> &str {
    // ECMAScript WhiteSpace + LineTerminator (not Unicode NEXT LINE).
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}
fn text(v: &Value) -> Option<&str> {
    v.as_str().map(trim).filter(|s| !s.is_empty())
}
fn nonempty(v: &Value) -> bool {
    text(v).is_some()
}

fn native_model(a: &Value) -> Result<Value, String> {
    let id = text(&a["requested"]).unwrap_or("provider-default");
    let default = &a["default"];
    let mut matching = Vec::new();
    let mut qualified = Vec::new();
    for group in rows(&a["groups"]) {
        let Some(provider) = group["id"]
            .as_str()
            .filter(|p| !trim(p).is_empty() && !p.starts_with("codingns-cli-"))
        else {
            continue;
        };
        for item in rows(&group["models"]) {
            let Some(model) = item["id"].as_str().filter(|m| !trim(m).is_empty()) else {
                continue;
            };
            let choice = (provider, model, &item["efforts"]);
            if id == "provider-default" {
                if default["provider"] == provider && default["model"] == model {
                    matching.push(choice)
                }
            } else if format!("{provider}/{model}") == id {
                qualified.push(choice)
            } else if model == id {
                matching.push(choice)
            }
        }
    }
    let choices = if qualified.is_empty() {
        matching
    } else {
        qualified
    };
    let Some(&(provider, model, levels)) = choices.first() else {
        return Err(if id == "provider-default" {
            "DELEGATE_DSH_ROUTE_UNAVAILABLE: 当前 DSH 默认供应商与模型不可用，请在委派菜单中重新选择。".into()
        } else {
            format!("DELEGATE_DSH_MODEL_NOT_FOUND: DSH 模型目录不包含 {id}，请重新选择。")
        });
    };
    if id != "provider-default" && choices.len() != 1 {
        return Err(format!(
            "DELEGATE_DSH_MODEL_AMBIGUOUS: {id} 属于多个供应商，请在委派菜单中选择具体供应商。"
        ));
    }
    let mut result = json!({"provider":provider,"model":model});
    let fallback = if id == "provider-default" {
        default["reasoningEffort"].as_str()
    } else {
        None
    };
    if let Some(effort) = text(&a["effortId"])
        .filter(|s| *s != "default")
        .or(fallback)
        .filter(|s| !s.is_empty() && *s != "default")
    {
        if !rows(levels).iter().any(|v| v == effort) {
            return Err(format!("DELEGATE_DSH_EFFORT_UNSUPPORTED: 当前 DSH 模型不支持思考强度 {effort}，请重新选择。"));
        }
        result["reasoningEffort"] = json!(effort);
    }
    Ok(result)
}

fn plan(v: &Value, field: &str) -> Option<Value> {
    let input = v.as_array()?;
    if input.len() > 200 {
        return None;
    }
    let mut items = vec![];
    let mut seen = HashSet::new();
    for row in input {
        let content = text(&row[field])?;
        if content.encode_utf16().count() > 2000 {
            return None;
        }
        let status = match row["status"].as_str()? {
            "skipped" if field == "title" => continue,
            "done" | "completed" => "completed",
            "inProgress" | "in_progress" => "in_progress",
            "pending" => "pending",
            _ => return None,
        };
        if !seen.insert(content) {
            return None;
        }
        items.push(json!({"content":content,"status":status}));
    }
    Some(Value::Array(items))
}

fn tool_plan(a: &Value) -> Option<Value> {
    let (key, field) = match a["name"].as_str()?.to_ascii_lowercase().as_str() {
        "todowrite" | "write_todos" => ("todos", "content"),
        "update_plan" => ("plan", "step"),
        _ => return None,
    };
    let raw = a["input"].as_str()?;
    if raw.encode_utf16().count() > 128_000 {
        return None;
    }
    let args: Value = serde_json::from_str(raw).ok()?;
    plan(&args[key], field)
}

// The host rechecks reader activity before closing any chosen handle.
fn sweep(a: &Value) -> Value {
    let handles = rows(&a["handles"]);
    let Some(max) = a["cap"].as_u64() else {
        return json!([]);
    };
    let Some(ttl) = a["ttl"].as_f64() else {
        return json!([]);
    };
    let Some(now) = a["now"].as_f64() else {
        return json!([]);
    };
    if ttl <= 0. || max == 0 {
        return json!([]);
    }
    let mut candidates: Vec<_> = handles
        .iter()
        .enumerate()
        .filter_map(|(i, v)| {
            if v["eligible"] != true {
                return None;
            }
            Some((i, v["at"].as_f64()?))
        })
        .collect();
    candidates.sort_by(|a, b| a.1.total_cmp(&b.1));
    let excess = (handles.len() as u64).saturating_sub(max);
    Value::Array(
        candidates
            .into_iter()
            .enumerate()
            .filter_map(|(n, (i, at))| {
                if now - at >= ttl {
                    Some(json!([i, "ttl"]))
                } else if (n as u64) < excess {
                    Some(json!([i, "cap"]))
                } else {
                    None
                }
            })
            .collect(),
    )
}

fn compact(a: &Value) -> bool {
    let Some(ratio) = a["ratio"].as_f64() else {
        return false;
    };
    if let Some(tokens) = a["tokens"].as_f64().filter(|v| *v >= 0.) {
        let by_window = a["window"].as_f64().filter(|v| *v > 0.).map(|w| w * ratio);
        let native = a["threshold"].as_f64().filter(|v| *v > 0.);
        let target = if a["overridden"] == true {
            by_window.or(native)
        } else {
            native.or(by_window)
        };
        if let Some(t) = target {
            return tokens >= t;
        }
    }
    a["used"].as_f64().is_some_and(|v| v >= ratio)
}

pub fn dispatch(op: &str, a: Value) -> Result<Value, String> {
    Ok(match op {
        "role" => return roles::validate(&a),
        "children" => roles::children(&a),
        "handoff" => json!(rows(&a)
            .last()
            .filter(|_| rows(&a).iter().all(|v| v["completed"] == true))
            .map(|v| &v["id"])),
        "history" => history::inspect(&a),
        "nativeModel" => return native_model(&a),
        "plan" => plan(&a["value"], a["field"].as_str().unwrap_or("")).unwrap_or_default(),
        "toolPlan" => tool_plan(&a).unwrap_or_default(),
        "sweep" => sweep(&a),
        "compact" => json!(compact(&a)),
        "catalog" => json!(
            a["fallback"] != true
                && rows(&a["counts"])
                    .iter()
                    .any(|v| v.as_u64().unwrap_or_default() > 0)
        ),
        "fresh" => json!(a["ttl"]
            .as_f64()
            .is_some_and(|ttl| ttl > 0. && a["age"].as_f64().is_some_and(|v| v < ttl))),
        "quota" => quota::collapse(&a),
        _ if op.starts_with("binding.") => return binding::dispatch(&op[8..], a),
        _ if op.starts_with("approval.") => return approval::dispatch(&op[9..], a),
        _ if op.starts_with("session.") => return session::dispatch(&op[8..], a),
        _ if op.starts_with("delivery.") => return delivery::dispatch(&op[9..], a),
        _ => return Err(format!("Unsupported CodingNS operation {op}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stale_active_sessions_reset_only_on_startup() {
        let item = json!({"dshSessionId":"session","adapterId":"codebuddy-cn",
            "createdAt":"first","updatedAt":"second","status":"active","providerState":"untrusted"});
        for reset in [true, false] {
            let v = dispatch(
                "session.hydrate",
                json!({"resetActive":reset,"record":item}),
            )
            .unwrap();
            assert_eq!(v["adapterId"], "codebuddy");
            assert_eq!(v["status"], if reset { "idle" } else { "active" });
            assert!(v.get("providerState").is_none());
        }
        assert!(dispatch(
            "session.hydrate",
            json!({"existingNewer":true,"record":item})
        )
        .unwrap()
        .is_null());
    }

    #[test]
    fn provider_refresh_avoids_disk_churn() {
        let before = json!({"providerState":"available","rawStoreRef":"ref"});
        for (state, persist) in [("available", false), ("unreachable", true)] {
            let v = dispatch(
                "session.probe",
                json!({"before":before,"patch":{"state":state,"checkedAt":"now"}}),
            )
            .unwrap();
            assert_eq!(v["persist"], persist);
            assert_eq!(v["reference"], "ref");
        }
    }
    #[test]
    fn assignment_is_scoped_to_exact_role() {
        let mut data = json!({"targets":[{"adapterId":"p","roleSlug":"a","assignmentIds":["id"]}],
            "adapterId":"p","roleSlug":"b","assignmentId":"id"});
        assert_eq!(dispatch("session.start", data.clone()).unwrap(), false);
        data["roleSlug"] = json!("a");
        assert_eq!(dispatch("session.start", data).unwrap(), true);
    }
    #[test]
    fn compaction_respects_provider_and_user_overrides() {
        let mut data = json!({"tokens":80,"window":100,"threshold":91,"ratio":0.8});
        assert!(!compact(&data));
        data["overridden"] = json!(true);
        assert!(compact(&data));
    }
    #[test]
    fn writers_and_active_handles_survive_capacity_pressure() {
        let data = json!({"now":110,"ttl":100,"cap":2,"handles":[
            {"at":1,"eligible":false},{"at":50,"eligible":true},
            {"at":10,"eligible":true},{"at":30,"eligible":true}]});
        assert_eq!(sweep(&data), json!([[2, "ttl"], [3, "cap"]]));
    }
}
