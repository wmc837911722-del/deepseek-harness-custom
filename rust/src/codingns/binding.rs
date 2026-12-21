//! Select the session's model and authority. Opaque host objects are represented
//! only by source indices, so instruction bodies and credentials stay in JS.
use super::*;
const ROUTE: [&str; 3] = ["modelId", "effortId", "serviceTierId"];
fn independent(v: &Value) -> bool {
    v.get("teamId").is_none()
        && v.get("parentSessionId").is_none()
        && v["origin"] != "subagent"
        && v.get("roleSlug").is_none()
}
fn field<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    v.get(k).filter(|v| !v.is_null())
}
fn copy(out: &mut Value, k: &str, value: Option<&Value>) {
    if let Some(v) = value {
        out[k] = v.clone()
    }
}
fn binding(a: &Value) -> Value {
    let c = &a["config"];
    let old = &a["previous"];
    let remembered = &a["remembered"];
    let same = c["adapterId"] == old["adapterId"];
    let base = if same { old } else { &Value::Null };
    let inherit = a["inherit"] != false;
    let prior = if inherit { base } else { &Value::Null };
    let team = field(c, "teamId").unwrap_or(&old["teamId"]);
    let pref = if inherit && !(c["adapterId"] == "dsh" && nonempty(team)) {
        remembered
    } else {
        &Value::Null
    };
    let isolated = nonempty(&c["teamId"])
        || nonempty(&old["teamId"])
        || c["origin"] == "subagent"
        || old["origin"] == "subagent";
    let mode = "nativeApprovalMode";
    let inherited = if same {
        prior.get(mode)
    } else if isolated {
        None
    } else {
        pref.get(mode)
    };
    let mut result = json!({"adapterId":c["adapterId"]});
    copy(&mut result, mode, field(c, mode).or(inherited));
    for k in ROUTE {
        if let Some(v) = text(&c[k])
            .or_else(|| prior[k].as_str().filter(|v| !v.is_empty()))
            .or_else(|| pref[k].as_str().filter(|v| !v.is_empty()))
        {
            result[k] = json!(v);
        }
    }
    let changed = c["providerSessionId"]
        .as_str()
        .is_some_and(|v| old["providerSessionId"] != trim(v));
    for k in [
        "providerId",
        "providerSessionId",
        "rawStoreRef",
        "parentSessionId",
        "continuationId",
        "teamId",
        "teamMemberId",
    ] {
        if let Some(s) = text(&c[k]) {
            result[k] = json!(s)
        } else if (k != "rawStoreRef" || !changed) && nonempty(&base[k]) {
            result[k] = base[k].clone();
        }
    }
    for k in [
        "translationEnabled",
        "credentialRefs",
        "zcodeReplyLanguage",
        "antigravityOrchestrator",
        "delegationDepth",
        "origin",
    ] {
        if (k == "zcodeReplyLanguage" && c["adapterId"] != "zcode")
            || (k == "antigravityOrchestrator" && c["adapterId"] != "antigravity")
        {
            continue;
        }
        let selected = field(c, k)
            .filter(|v| match k {
                "origin" => matches!(v.as_str(), Some("user" | "subagent" | "plugin")),
                "delegationDepth" => v.as_u64().is_some_and(|d| d <= 9_007_199_254_740_991),
                _ => true,
            })
            .or_else(|| base.get(k))
            .or_else(|| {
                if k == "translationEnabled" {
                    remembered.get(k)
                } else {
                    None
                }
            });
        copy(&mut result, k, selected);
    }
    let delegated = c
        .get("delegatedTargets")
        .or_else(|| old.get("delegatedTargets"))
        .unwrap_or(&a["cached"]);
    if delegated["length"].as_u64().is_some_and(|n| n > 0) {
        result["delegatedTargets"] = delegated["index"].clone()
    }
    if let Some(role) = c
        .get("roleSlug")
        .or_else(|| base.get("roleSlug"))
        .filter(|v| *v != "")
    {
        let same_role = role == &old["roleSlug"];
        result["roleSlug"] = role.clone();
        copy(
            &mut result,
            "roleSnapshot",
            c.get("roleSnapshot")
                .filter(|_| c.get("roleSlug").is_some())
                .or_else(|| old.get("roleSnapshot").filter(|_| same_role)),
        );
        if c["roleInstructionsDelivered"] == true
            || (same_role && !changed && old["roleInstructionsDelivered"] == true)
        {
            result["roleInstructionsDelivered"] = json!(true);
        }
    }
    let explicit = c.get(mode).is_some() && (!same || c[mode] != old[mode]);
    let remember = a["remember"] != false && independent(&result);
    json!({"config":result,"remember":remember,"mode":c["adapterId"]!="antigravity"||explicit})
}

fn preference(row: &Value, previous: &Value, mode: bool) -> Value {
    let mut out = json!({});
    for k in ROUTE {
        if let Some(v) = text(&row[k]).or_else(|| previous[k].as_str()) {
            out[k] = json!(v)
        }
    }
    for k in ["translationEnabled", "nativeApprovalMode"] {
        copy(
            &mut out,
            k,
            field(row, k)
                .filter(|_| mode || k != "nativeApprovalMode")
                .or_else(|| previous.get(k)),
        );
    }
    out
}
fn delegated(a: &Value) -> Value {
    let mut granted = rows(&a["grants"]).to_vec();
    let mut seen: HashSet<String> = granted
        .iter()
        .filter_map(|v| v["adapterId"].as_str().map(str::to_owned))
        .collect();
    for record in rows(&a["records"]) {
        if record["origin"] != "subagent" || record["parentSessionId"] != a["id"] {
            continue;
        }
        let Some(id) = record["adapterId"].as_str() else {
            continue;
        };
        if seen.insert(id.to_owned()) {
            let mut v = json!({"adapterId":id});
            if nonempty(&record["modelId"]) {
                v["modelId"] = record["modelId"].clone()
            }
            granted.push(v);
        }
    }
    Value::Array(granted)
}
// A plain provider name belongs to the native catalog. CLI routes have
// their own namespace and must still be enabled by the current registry.
fn cli(v: &Value) -> Option<&str> {
    v.as_str()?
        .strip_prefix("codingns-cli-")
        .filter(|v| !v.is_empty())
}
fn parent(a: &Value) -> Value {
    let current = &a["adapter"];
    if nonempty(&a["team"]) {
        return current.clone();
    }
    let selected = cli(&a["provider"]);
    let enabled = |id: &str| rows(&a["enabled"]).iter().any(|v| v == id);
    if a.get("provider").is_some() && selected.is_none() {
        return json!("dsh");
    }
    if a["prefer"] == true && selected.is_some_and(enabled) {
        return json!(selected);
    }
    if current != "dsh" {
        return current.clone();
    }
    if a.get("provider").is_none() && a.get("source").is_none() {
        return Value::Null;
    }
    let source = &a["source"];
    let candidate = selected.or_else(|| {
        if source.is_null() {
            cli(&a["last"])
        } else {
            let provider = text(&source["provider"]);
            provider
                .and_then(|p| p.strip_prefix("codingns-cli-").filter(|v| !v.is_empty()))
                .or_else(|| text(&source["adapterId"]))
                .or_else(|| provider.filter(|_| source["plugin"] == "codingns4dsh"))
        }
    });
    json!(candidate.filter(|v| enabled(v)).unwrap_or("dsh"))
}
fn child(a: &Value) -> Value {
    let role = if a["role"]["adapterId"] == a["adapter"] {
        &a["role"]
    } else {
        &Value::Null
    };
    let mut selection = json!({});
    for k in ROUTE {
        if let Some(s) = a["target"][k]
            .as_str()
            .or_else(|| text(&a["request"]).filter(|_| k == "modelId"))
            .or_else(|| role[k].as_str())
        {
            selection[k] = json!(s);
        }
    }
    if nonempty(&role["providerId"]) {
        selection["providerId"] = role["providerId"].clone();
    }
    selection
}

pub(super) fn dispatch(op: &str, a: Value) -> Result<Value, String> {
    Ok(match op {
        "select" => binding(&a),
        "parent" => parent(&a),
        "child" => child(&a),
        "delegated" => delegated(&a),
        "find" => rows(&a)
            .iter()
            .filter(|r| independent(r))
            .map(|r| preference(r, &Value::Null, true))
            .find(|r| r != &json!({}))
            .unwrap_or_default(),
        "change" => {
            let next = preference(&a["config"], &a["previous"], a["mode"] == true);
            if a["previous"] == next || next == json!({}) {
                Value::Null
            } else {
                next
            }
        }
        "sync" => {
            let mut output = Vec::new();
            for (name, row) in a.as_object().into_iter().flatten() {
                let id = if name == "codebuddy-cn" {
                    "codebuddy"
                } else {
                    name
                };
                let pref = preference(
                    row,
                    &Value::Null,
                    approval::valid(id, &row["nativeApprovalMode"]),
                );
                if pref != json!({}) || ROUTE.iter().any(|k| row[*k].is_string()) {
                    output.push(json!([id, pref]))
                }
            }
            Value::Array(output)
        }
        _ => return Err("Unknown binding action".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_child_never_borrows_route_or_approval() {
        let v = binding(
            &json!({"inherit":false,"config":{"adapterId":"codex","modelId":"chosen","origin":"subagent"},
            "remembered":{"modelId":"old","effortId":"high","nativeApprovalMode":"full-access"}}),
        );
        assert_eq!(v["remember"], false);
        assert_eq!(
            v["config"],
            json!({"adapterId":"codex","modelId":"chosen","origin":"subagent"})
        );
    }
    #[test]
    fn team_session_has_its_own_selection() {
        let v = binding(
            &json!({"config":{"adapterId":"dsh","teamId":"group","serviceTierId":"default"},
            "remembered":{"modelId":"old","effortId":"high","serviceTierId":"fast"}}),
        );
        assert_eq!(v["remember"], false);
        assert_eq!(
            v["config"],
            json!({"adapterId":"dsh","teamId":"group","serviceTierId":"default"})
        );
    }
}
