use super::*;
fn sensitive(s: &str) -> bool {
    re!(r"(?i-u)(?:@[\w.-]+\.[a-z]{2,}\b|\b(?:sk-|ghp_|github_pat_|Bearer\s|https?://))")
        .is_match(s)
}
fn safe(v: &V) -> &str {
    if model(v) && !sensitive(strval(v)) {
        strval(v)
    } else {
        ""
    }
}
fn level(v: &V) -> String {
    if effort(v) && !sensitive(strval(v)) {
        strval(v).to_ascii_lowercase()
    } else {
        String::new()
    }
}
fn row(id: &str, label: &V, levels: &V, suggested: &V) -> V {
    let name = strval(label);
    let display = if len(name) > 100
        || name.trim().is_empty()
        || sensitive(name)
        || re!(r"[\p{C}\p{Zl}\p{Zp}]").is_match(name)
    {
        id
    } else {
        name.trim()
    };
    let mut row = json!({"id":id,"label":display});
    let mut efforts = vec![];
    let mut seen = HashSet::new();
    for v in list(levels).iter().take(32) {
        let name = if v.is_string() {
            v
        } else {
            &v["reasoningEffort"]
        };
        let id = level(name);
        if !id.is_empty() && seen.insert(id.clone()) {
            efforts.push(json!({"id":id,"name":name}))
        }
    }
    if !efforts.is_empty() {
        row["reasoning"] = json!({"efforts":efforts});
        let default = level(suggested);
        if seen.contains(&default) {
            row["reasoning"]["defaultEffort"] = json!(default)
        }
    }
    row
}
fn codex(a: &V, rows: &mut serde_json::Map<String, V>) -> (String, String) {
    let cfg = &a["config"];
    let mut fallback = "";
    for page in list(&a["pages"]).iter().take(4) {
        for item in list(&page["data"])
            .iter()
            .take(200)
            .filter(|v| !truth(&v["hidden"]))
        {
            let id = safe(if item["model"].is_null() {
                &item["id"]
            } else {
                &item["model"]
            });
            if fallback.is_empty() && item["isDefault"] == true {
                fallback = id
            }
            if id.is_empty() || rows.contains_key(id) || rows.len() >= 200 {
                continue;
            }
            let mut r = row(
                id,
                &item["displayName"],
                &item["supportedReasoningEfforts"],
                &item["defaultReasoningEffort"],
            );
            let offered = list(&item["serviceTiers"])
                .iter()
                .any(|t| t["id"] == "priority")
                || (item["serviceTiers"].is_null()
                    && list(&item["additionalSpeedTiers"])
                        .iter()
                        .any(|s| s == "fast"));
            if offered && cfg["features"]["fast_mode"] != false {
                let tier = if cfg["service_tier"].is_null() {
                    &item["defaultServiceTier"]
                } else {
                    &cfg["service_tier"]
                };
                r["fast"] = if tier.is_null() || tier == "default" {
                    json!(false)
                } else if tier == "priority" || tier == "fast" {
                    json!(true)
                } else {
                    V::Null
                };
            }
            rows.insert(id.to_owned(), r);
        }
    }
    let chosen = if cfg["model"].is_null() || cfg["model"] == "" {
        fallback
    } else {
        safe(&cfg["model"])
    };
    (chosen.to_string(), level(&cfg["model_reasoning_effort"]))
}
fn claude(a: &V, rows: &mut serde_json::Map<String, V>) -> (String, String) {
    let mut aliases = HashMap::new();
    let settings = &a["settings"];
    let effective = &settings["effective"];
    for item in list(&a["models"]).iter().take(200) {
        let value = safe(&item["value"]);
        if value.is_empty() || truth(&item["hidden"]) {
            continue;
        }
        let mut id = safe(&item["resolvedModel"]);
        if id.is_empty() {
            if value == "default" {
                continue;
            }
            id = value
        }
        aliases.insert(value, id);
        let label = if value == "default" {
            &V::Null
        } else {
            &item["displayName"]
        };
        let levels = if item["supportsEffort"] == false {
            &V::Null
        } else {
            &item["supportedEffortLevels"]
        };
        let r = rows
            .entry(id)
            .or_insert_with(|| row(id, label, levels, &V::Null));
        if item["supportsFastMode"] == true && effective.is_object() {
            r["fast"] =
                json!(effective["fastMode"] == true && effective["fastModePerSessionOptIn"] != true)
        }
    }
    let chosen = safe(&settings["applied"]["model"]);
    (
        aliases
            .get(chosen)
            .copied()
            .unwrap_or(if chosen == "default" { "" } else { chosen })
            .to_string(),
        level(&settings["applied"]["effort"]),
    )
}
pub(super) fn dispatch(op: &str, a: &V) -> Answer {
    let mut rows = serde_json::Map::new();
    let (current, effort) = if a["agent"] == "claude" {
        claude(a, &mut rows)
    } else {
        codex(a, &mut rows)
    };
    if op == "page" {
        let pages = list(&a["pages"]);
        let mut params = json!({"limit":50,"includeHidden":false});
        if !strval(&a["config"]["model_provider"]).is_empty() {
            params["modelProvider"] = a["config"]["model_provider"].clone()
        }
        if let Some(page) = pages.last() {
            let cursor = strval(&page["nextCursor"]);
            if pages.len() >= 4
                || rows.len() >= 200
                || !page["data"].is_array()
                || cursor.is_empty()
                || len(cursor) > 2048
                || pages[..pages.len() - 1]
                    .iter()
                    .any(|p| p["nextCursor"] == cursor)
            {
                return Ok(V::Null);
            }
            params["cursor"] = json!(cursor)
        }
        return Ok(params);
    }
    require(
        !current.is_empty() || !rows.is_empty(),
        "暂时无法读取 CLI 模型",
    )?;
    let mut out = json!({"current":current,"models":rows.values().collect::<Vec<_>>()});
    if rows.get(&current).is_some_and(|r| {
        list(&r["reasoning"]["efforts"])
            .iter()
            .any(|e| e["id"] == effort)
    }) {
        out["effort"] = json!(effort)
    }
    Ok(out)
}
