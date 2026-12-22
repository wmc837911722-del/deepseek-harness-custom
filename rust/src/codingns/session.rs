use super::*;
const ROUTE: &[&str] = &["modelId", "effortId", "serviceTierId"];
const RESUME: &[&str] = &[
    "nativeApprovalMode",
    "providerSessionId",
    "rawStoreRef",
    "modelId",
    "effortId",
    "serviceTierId",
    "translationEnabled",
    "zcodeReplyLanguage",
    "antigravityOrchestrator",
    "delegatedTargets",
];
pub(super) fn slug(v: &Value) -> Option<&str> {
    text(v).filter(|id| {
        id.len() <= 64
            && !id.starts_with('-')
            && id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    })
}
fn adapter(s: &str) -> &str {
    if s == "codebuddy-cn" {
        "codebuddy"
    } else {
        s
    }
}

fn targets(v: &Value) -> Value {
    let mut ordered = serde_json::Map::new();
    for row in rows(v) {
        let Some(id) = text(&row["adapterId"]).map(adapter) else {
            continue;
        };
        let mut next = json!({"adapterId":id});
        if let Some(model) = text(&row["modelId"]) {
            next["modelId"] = json!(model);
            if let Some(effort) = text(&row["effortId"]) {
                next["effortId"] = json!(effort)
            }
        }
        let key = if let Some(role) = slug(&row["roleSlug"]) {
            next["roleSlug"] = json!(role);
            format!("role:{role}")
        } else {
            format!("adapter:{id}")
        };
        ordered.insert(key, next);
    }
    Value::Array(ordered.into_values().collect())
}

fn preferences(a: &Value) -> Value {
    let mut out = json!({});
    for source in [&a["legacy"], &a["configured"]] {
        for (name, row) in source.as_object().into_iter().flatten() {
            if name == "__proto__" {
                continue;
            }
            let mut item = out.get(name).cloned().unwrap_or_else(|| json!({}));
            let mut defined = false;
            for &k in ROUTE {
                if let Some(raw) = row[k].as_str() {
                    defined = true;
                    let value = trim(raw);
                    if !value.is_empty() {
                        item[k] = json!(value)
                    }
                }
            }
            for k in ["translationEnabled", "nativeApprovalMode"] {
                if let Some(val) = row.get(k) {
                    defined = true;
                    item[k] = val.clone()
                }
            }
            if defined {
                out[name] = item;
            }
        }
    }
    out
}

fn missing(a: &Value) -> bool {
    a["legacy"]
        .as_object()
        .into_iter()
        .flatten()
        .any(|(name, old)| {
            let now = &a["configured"][name];
            ROUTE
                .iter()
                .any(|k| old.get(*k).is_some() && !nonempty(&now[*k]))
                || old.get("translationEnabled").is_some()
                    && now.get("translationEnabled").is_none()
        })
}

fn selection(a: &Value) -> Value {
    if a["adapter"] != "dsh" {
        return Value::Null;
    }
    let Some(selected) = ["current", "session", "row"]
        .iter()
        .map(|k| &a[*k])
        .find(|v| v.is_object())
    else {
        return Value::Null;
    };
    let v = selected
        .get("val")
        .filter(|v| v.is_object())
        .unwrap_or(selected);
    let direct = nonempty(&v["provider"]) && nonempty(&v["model"]);
    let route = if direct {
        v
    } else {
        let Some(route) = ["pending", "next", "lastUsed"]
            .iter()
            .map(|k| &v[*k])
            .find(|v| v.is_object())
        else {
            return Value::Null;
        };
        route
    };
    let mut result = json!({});
    for (from, to) in [
        ("provider", "providerId"),
        ("model", "modelId"),
        ("reasoningEffort", "effortId"),
    ] {
        if let Some(s) = text(&route[from]) {
            result[to] = json!(s)
        }
    }
    result
}

fn resume(a: &Value) -> Value {
    if !a["stored"].is_object() || a["stored"]["adapterId"] != a["adapter"] {
        return Value::Null;
    }
    let mut patch = json!({});
    for &k in RESUME {
        if !rows(&a["keys"]).iter().any(|i| i == k) {
            if let Some(value) = a["stored"]
                .get(k)
                .filter(|v| k != "delegatedTargets" || !rows(v).is_empty())
            {
                patch[k] = value.clone()
            }
        }
    }
    patch
}

// Archive is a tombstone. Late turn notifications cannot unarchive it.
fn next_status(old: &Value, patch: &Value) -> Value {
    if old == "archived" {
        json!("archived")
    } else {
        patch
            .as_str()
            .or_else(|| old.as_str())
            .map_or_else(|| json!("idle"), Value::from)
    }
}

// Scalar updates with no role, provider probe, delegation or other dependent
// fields. Only normalized changes cross back. Never reuse this path for a
// different adapter: the full merge drops fields owned by the previous one.
fn scalar_patch(a: &Value) -> Value {
    let [agent, previous_status, next_agent, status, mode, title, fields @ ..] = rows(a) else {
        return Value::Null;
    };
    let Some(agent) = agent.as_str() else {
        return Value::Null;
    };
    let names = [
        "providerSessionId",
        "modelId",
        "effortId",
        "serviceTierId",
        "providerId",
        "cwd",
    ];
    if next_agent.as_str().is_some_and(|s| adapter(s) != agent) || fields.len() != names.len() {
        return Value::Null;
    }
    let mut patch = json!({"status":next_status(previous_status,status)});
    if approval::valid(agent, mode) {
        patch["nativeApprovalMode"] = mode.clone();
    }
    if nonempty(title) {
        patch["title"] = title.clone();
    }
    for (key, value) in names.into_iter().zip(fields) {
        if let Some(value) = text(value) {
            patch[key] = json!(value);
        }
    }
    patch
}

fn upsert(a: &Value) -> Value {
    let old = &a["previous"];
    let p = &a["patch"];
    let id = adapter(
        p["adapterId"]
            .as_str()
            .or_else(|| old["adapterId"].as_str())
            .unwrap_or("dsh"),
    );
    let base = if old["adapterId"] == id {
        old
    } else {
        &Value::Null
    };
    let changed = p["providerSessionId"]
        .as_str()
        .is_some_and(|s| base["providerSessionId"] != trim(s));
    let provider = if changed { &Value::Null } else { base };
    let mut next = json!({"dshSessionId":a["sessionId"],"adapterId":id,"updatedAt":a["now"]});
    next["createdAt"] = if base["createdAt"].is_null() {
        a["now"].clone()
    } else {
        base["createdAt"].clone()
    };
    next["status"] = next_status(&base["status"], &p["status"]);
    for &k in ROUTE.iter().chain(
        [
            "providerId",
            "providerSessionId",
            "rawStoreRef",
            "cwd",
            "lastError",
        ]
        .iter(),
    ) {
        let inherited = match k {
            "rawStoreRef" => provider,
            "lastError" => &Value::Null,
            _ => base,
        };
        if let Some(s) = text(&p[k]).or_else(|| inherited[k].as_str().filter(|s| !s.is_empty())) {
            next[k] = json!(s)
        }
    }
    for k in [
        "parentSessionId",
        "continuationId",
        "teamId",
        "teamMemberId",
    ] {
        if let Some(v) = p
            .get(k)
            .filter(|v| nonempty(v))
            .or_else(|| base.get(k).filter(|v| nonempty(v)))
        {
            next[k] = v.clone()
        }
    }
    for k in [
        "nativeApprovalMode",
        "origin",
        "delegationDepth",
        "translationEnabled",
        "credentialRefs",
        "title",
    ] {
        let accepts = |v: &&Value| match k {
            "nativeApprovalMode" => approval::valid(id, v),
            "origin" => matches!(v.as_str(), Some("user" | "plugin" | "subagent")),
            "delegationDepth" => v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991),
            "title" => nonempty(v),
            _ => true,
        };
        if let Some(v) = p
            .get(k)
            .filter(accepts)
            .or_else(|| base.get(k).filter(accepts))
        {
            next[k] = v.clone()
        }
    }
    if id == "zcode" {
        if let Some(s) = p["zcodeReplyLanguage"]
            .as_str()
            .or_else(|| base["zcodeReplyLanguage"].as_str())
            .filter(|s| matches!(*s, "auto" | "zh-CN" | "en-US"))
        {
            next["zcodeReplyLanguage"] = json!(s)
        }
    } else if id == "antigravity" {
        if let Some(v) = p
            .get("antigravityOrchestrator")
            .filter(|v| !v.is_null())
            .or_else(|| base.get("antigravityOrchestrator"))
        {
            next["antigravityOrchestrator"] = v.clone()
        }
    }
    let delegated = p
        .get("delegatedTargets")
        .map(targets)
        .unwrap_or_else(|| old["delegatedTargets"].clone());
    if !rows(&delegated).is_empty() {
        next["delegatedTargets"] = delegated
    }
    if p["roleSlug"] != "" {
        let role = slug(&p["roleSlug"]).or_else(|| base["roleSlug"].as_str());
        let same = role.is_some_and(|r| base["roleSlug"] == r);
        if let Some(s) = role {
            next["roleSlug"] = json!(s)
        }
        if let Some(value) = p
            .get("roleSnapshot")
            .or_else(|| base.get("roleSnapshot").filter(|_| same))
        {
            next["roleSnapshot"] = value.clone()
        }
        if p["roleInstructionsDelivered"] == true
            || (same && !changed && base["roleInstructionsDelivered"] == true)
        {
            next["roleInstructionsDelivered"] = json!(true)
        }
    }
    if let Some(state) = p
        .get("providerState")
        .or_else(|| provider.get("providerState"))
    {
        next["providerState"] = state.clone()
    }
    for k in ["providerCheckedAt", "providerStateReason"] {
        if let Some(s) = text(&p[k]).or_else(|| {
            provider[k]
                .as_str()
                .filter(|s| !s.is_empty() && p.get("providerState").is_none())
        }) {
            next[k] = json!(s)
        }
    }
    next
}

fn hydrate(a: &Value) -> Value {
    let p = &a["record"];
    if !nonempty(&p["dshSessionId"])
        || !nonempty(&p["adapterId"])
        || !matches!(
            p["status"].as_str(),
            Some("active" | "idle" | "error" | "archived")
        )
        || !p["createdAt"].is_string()
        || !p["updatedAt"].is_string()
        || a["existingNewer"] == true
    {
        return Value::Null;
    }
    let mut out = upsert(&json!({"sessionId":p["dshSessionId"],"now":p["updatedAt"],"patch":p}));
    out["createdAt"] = p["createdAt"].clone();
    if p["status"] == "active" && a["resetActive"] == true {
        out["status"] = json!("idle");
    }
    // Persisted identifiers are opaque. Trimming is only for new edits.
    for k in [
        "modelId",
        "effortId",
        "serviceTierId",
        "providerId",
        "providerSessionId",
        "rawStoreRef",
        "cwd",
        "lastError",
        "providerCheckedAt",
        "providerStateReason",
    ] {
        if nonempty(&p[k]) {
            out[k] = p[k].clone()
        }
    }
    let fields = out.as_object_mut().unwrap();
    if !p["translationEnabled"].is_boolean() {
        fields.remove("translationEnabled");
    }
    if !matches!(
        p["providerState"].as_str(),
        Some(
            "unchecked"
                | "available"
                | "missing"
                | "corrupt"
                | "unreachable"
                | "unknown"
                | "ephemeral"
        )
    ) {
        fields.remove("providerState");
    }
    if !matches!(slug(&p["roleSlug"]),Some(id) if p["roleSlug"]==id) {
        fields.remove("roleSlug");
    }
    if let Some(snapshot) = p.get("roleSnapshot") {
        fields.insert("roleSnapshot".into(), snapshot.clone());
    }
    if p["roleInstructionsDelivered"] == true {
        fields.insert("roleInstructionsDelivered".into(), json!(true));
    }
    out
}

fn probe(a: &Value) -> Value {
    let before = &a["before"];
    let p = &a["patch"];
    let reason = text(&p["reason"]);
    let reference = text(&p["rawStoreRef"]).or_else(|| before["rawStoreRef"].as_str());
    let persist = before["providerState"] != p["state"]
        || before["providerStateReason"].as_str() != reason
        || before["rawStoreRef"].as_str() != reference;
    json!({"persist":persist,"reason":reason,"reference":reference,"state":p["state"],"timestamp":p["checkedAt"]})
}

// Reverse input order is legal: resolve direct bindings first, then fork inheritance.
fn migrate(a: &Value) -> Value {
    let record = &a["record"];
    let e = &a["evidence"];
    let parent = &a["parent"];
    if record.get("adapterId").is_some_and(|v| v != "dsh") {
        return Value::Null;
    }
    let mut update = json!({"status":record.get("status").unwrap_or(&json!("idle"))});
    if let Some(id) = e.get("adapterId") {
        update["adapterId"] = id.clone();
    } else if e["external"] == true {
        return json!("unresolved");
    } else if e["seeded"] == true && e.get("parentSessionId").is_some() {
        if a.get("inherit").is_none() {
            return json!("defer");
        }
        if !nonempty(&parent["adapterId"]) || parent["adapterId"] == "dsh" {
            return Value::Null;
        }
        for key in [
            "adapterId",
            "nativeApprovalMode",
            "modelId",
            "effortId",
            "serviceTierId",
            "translationEnabled",
            "zcodeReplyLanguage",
            "antigravityOrchestrator",
            "cwd",
        ] {
            if let Some(value) = parent.get(key) {
                update[key] = value.clone();
            }
        }
    } else {
        return Value::Null;
    }
    if let Some(cwd) = e.get("cwd") {
        update["cwd"] = cwd.clone();
    }
    update
}
fn fork(a: &Value) -> Value {
    let Some(id) = text(&a["id"]) else {
        return Value::Null;
    };
    let reference = text(&a["reference"]);
    if Some(id) == text(&a["previousId"])
        || (reference.is_some() && reference == text(&a["previousReference"]))
    {
        return Value::Null;
    }
    let mut result = json!({"providerSessionId":id});
    if let Some(path) = reference {
        result["rawStoreRef"] = json!(path);
    }
    result
}
fn auth_targets(v: &Value) -> Value {
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();
    for row in rows(v) {
        let Some(id) = text(row).or_else(|| text(&row["adapterId"])) else {
            continue;
        };
        let role = text(&row["roleSlug"]);
        if !seen.insert((id, role)) {
            continue;
        }
        let mut next = json!({"adapterId":id});
        for k in ["roleSlug", "modelId", "effortId", "serviceTierId"] {
            if let Some(s) = text(&row[k]) {
                next[k] = json!(s)
            }
        }
        if !rows(&row["assignmentIds"]).is_empty() {
            next["assignmentIds"] = row["assignmentIds"].clone()
        }
        ordered.push(next);
    }
    Value::Array(ordered)
}
fn authorise(a: &Value, followup: bool) -> Value {
    let id = text(&a["assignmentId"]);
    let targets = rows(&a["targets"]);
    if id.is_none() && targets.iter().all(|v| rows(&v["assignmentIds"]).is_empty()) {
        return Value::Null;
    }
    if followup {
        return json!(id.is_some_and(|id| a["bound"] == id));
    }
    json!(id.is_some_and(|id| targets
        .iter()
        .find(|v| v["adapterId"] == a["adapterId"] && v.get("roleSlug") == a.get("roleSlug"))
        .is_some_and(|v| rows(&v["assignmentIds"]).iter().any(|v| v == id))))
}

pub(super) fn dispatch(op: &str, a: Value) -> Result<Value, String> {
    Ok(match op {
        "targets" => targets(&a),
        "authTargets" => auth_targets(&a),
        "start" => authorise(&a, false),
        "followup" => authorise(&a, true),
        "selection" => selection(&a),
        "resume" => resume(&a),
        "upsert" => upsert(&a),
        "scalarPatch" => scalar_patch(&a),
        "hydrate" => hydrate(&a),
        "migrate" => migrate(&a),
        "fork" => fork(&a),
        "probe" => probe(&a),
        "archive" => json!(a["status"] != "archived"),
        "visible" => Value::Array(
            rows(&a["items"])
                .iter()
                .enumerate()
                .filter_map(|(index, item)| {
                    ((a["archived"] == true || item["status"] != "archived")
                        && (a.get("filter").is_none() || a["filter"] == item["adapterId"]))
                        .then_some(json!(index))
                })
                .collect(),
        ),
        "allowed" => json!(
            a.get("targets").is_none()
                || rows(&a["targets"])
                    .iter()
                    .any(|row| row["adapterId"] == a["id"])
        ),
        "target" => json!(rows(&a["targets"])
            .iter()
            .position(|row| row["adapterId"] == a["id"] && row.get("roleSlug") == a.get("role"))),
        "preferences" => preferences(&a),
        "missing" => json!(missing(&a)),
        "single" => {
            let ordered = rows(&a["targets"]);
            if a["assignmentId"].as_str().is_some_and(|s| !s.is_empty()) {
                json!(ordered.iter().position(|r| rows(&r["assignmentIds"])
                    .iter()
                    .any(|v| v.as_str() == text(&a["assignmentId"]) && v.is_string())))
            } else if ordered.len() == 1 {
                json!(0)
            } else {
                Value::Null
            }
        }
        _ => return Err("Unknown CodingNS session operation".into()),
    })
}
