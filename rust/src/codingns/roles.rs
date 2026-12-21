//! Validate the canonical role fields before persistence. The host owns
//! Markdown, local portrait assets, templates, clocks and notification I/O.
use super::*;

fn avatar(v: &Value, builtin: &Value) -> bool {
    let Some(id) = v.as_str() else { return false };
    if let Some(key) = id.strip_prefix("builtin:") {
        return rows(builtin).iter().any(|v| v == key);
    }
    let Some((name, ext)) = id.strip_prefix("custom:").and_then(|s| s.split_once('.')) else {
        return false;
    };
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        && matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "svg")
}

pub(super) fn validate(a: &Value) -> Result<Value, String> {
    let show = |k: &str| {
        a[k].as_str().map_or_else(
            || {
                if a.get(k).is_none() {
                    "undefined".to_owned()
                } else {
                    a[k].to_string()
                }
            },
            String::from,
        )
    };
    let id = a["slug"].as_str().unwrap_or_default();
    if session::slug(&a["slug"]) != Some(id) {
        return Err(format!(
            "Invalid role slug \"{}\". Use lowercase letters, numbers, and hyphens.",
            show("slug")
        ));
    }
    let name = text(&a["name"]).unwrap_or_default();
    if !(1..=80).contains(&name.encode_utf16().count()) {
        return Err("Role name must be between 1 and 80 characters.".into());
    }
    let description = text(&a["description"]).unwrap_or_default();
    if description.encode_utf16().count() > 500 {
        return Err("Role description must be at most 500 characters.".into());
    }
    if !avatar(&a["avatar"], &a["portraits"]) {
        return Err(format!("Invalid role avatar \"{}\".", show("avatar")));
    }
    if !matches!(
        a["accentColor"].as_str(),
        Some("stone" | "rose" | "mist" | "sage" | "amber" | "aqua")
    ) {
        return Err(format!(
            "Invalid role accentColor \"{}\".",
            show("accentColor")
        ));
    }
    let adapter = text(&a["adapterId"]).unwrap_or_default();
    if !(1..=64).contains(&adapter.len())
        || adapter.bytes().enumerate().any(|(i, c)| {
            !(c.is_ascii_lowercase() || c.is_ascii_digit() || (i > 0 && matches!(c, b'-' | b'_')))
        })
    {
        return Err(format!("Invalid role adapterId \"{}\".", show("adapterId")));
    }
    let mut value = json!({"slug":id,"name":name,"description":description,"avatar":a["avatar"],
        "accentColor":a["accentColor"],"adapterId":adapter});
    for (key, limit) in [
        ("providerId", 128),
        ("modelId", 512),
        ("effortId", 64),
        ("serviceTierId", 64),
    ] {
        if let Some(raw) = a.get(key) {
            let field = raw
                .as_str()
                .map(trim)
                .ok_or("Role configuration field is invalid.")?;
            if field.is_empty() {
                continue;
            }
            if field.encode_utf16().count() > limit || field.chars().any(char::is_control) {
                return Err(if key == "modelId" {
                    "Role modelId is invalid or contains control characters."
                } else {
                    "Role configuration field is invalid."
                }
                .into());
            }
            value[key] = json!(field);
        }
    }
    if a["instructionsLength"].as_u64().unwrap_or(0) > 100_000 {
        return Err("Role instructions exceed 100000 characters.".into());
    }
    Ok(value)
}

// Only ask the host about live handles belonging to this exact assignment.
pub(super) fn children(a: &Value) -> Value {
    let children = rows(&a["children"]);
    let id = if let Some(child) = a.get("childId") {
        children
            .iter()
            .find(|v| &v[0] == child)
            .and_then(|v| text(&v[1]))
    } else {
        text(&a["assignmentId"])
    };
    let Some(id) = id else { return Value::Null };
    let matches: Vec<_> = children
        .iter()
        .filter(|v| v[1] == id)
        .map(|v| &v[0])
        .collect();
    if matches.is_empty() {
        return Value::Null;
    }
    let started: HashSet<_> = children.iter().filter_map(|v| v[1].as_str()).collect();
    let mut remaining = Vec::new();
    for row in rows(&a["targets"]) {
        let ids: Vec<_> = rows(&row["assignmentIds"])
            .iter()
            .filter(|item| item.as_str().is_some_and(|s| !started.contains(s)))
            .collect();
        if !ids.is_empty() {
            remaining.push(json!({"adapterId":row["adapterId"],"roleSlug":row["roleSlug"],"assignmentIds":ids}));
        }
    }
    if remaining.is_empty() {
        return Value::Null;
    }
    json!({"id":id,"children":matches,"remaining":remaining})
}
