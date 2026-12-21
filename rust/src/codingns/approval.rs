use super::*;

fn modes(agent: &str) -> &'static [&'static str] {
    match agent {
        "codex" => &[
            "manual",
            "auto-review",
            "read-only",
            "full-access-confirm",
            "full-access",
        ],
        "claude-code" => &["full-access-confirm"],
        "zcode" => &[
            "manual",
            "auto-review",
            "read-only",
            "accept-edits",
            "full-access",
        ],
        "antigravity" => &["manual", "accept-edits", "read-only", "full-access"],
        _ => &[],
    }
}
pub(super) fn valid(agent: &str, v: &Value) -> bool {
    !modes(agent).is_empty()
        && v.as_str()
            .is_some_and(|s| s == "inherit" || modes(agent).contains(&s))
}
fn unattended(p: &Value) -> bool {
    p["sandboxMode"] == "danger-full-access" && p["approvalPolicy"] == "never"
}
fn readonly(p: &Value) -> bool {
    p["sandboxMode"] == "read-only" || p["nativeApprovalMode"] == "read-only"
}
fn child<'a>(agent: &str, p: &'a Value) -> Option<&'a str> {
    let choices = modes(agent);
    let supported = |m| choices.contains(&m);
    if let Some(mode) = p["nativeApprovalMode"].as_str().filter(|m| supported(*m)) {
        return Some(mode);
    }
    let mode = match (p["sandboxMode"].as_str()?, p["approvalPolicy"].as_str()) {
        ("danger-full-access", Some("never")) => "full-access",
        ("danger-full-access", Some("ask")) if supported("full-access-confirm") => {
            "full-access-confirm"
        }
        ("danger-full-access", Some("ask")) => "manual",
        _ if readonly(p) => "read-only",
        ("workspace-write", Some("never")) => "accept-edits",
        ("workspace-write", Some("ask")) => "manual",
        _ => return None,
    };
    supported(mode).then_some(mode)
}
fn resolve(agent: &str, mode: Option<&str>) -> Option<&'static str> {
    let choices = modes(agent);
    if choices.is_empty() {
        return None;
    }
    Some(
        choices
            .iter()
            .copied()
            .find(|m| Some(*m) == mode)
            .unwrap_or("manual"),
    )
}
fn effective(agent: &str, a: &Value, p: &Value) -> Value {
    let agy = agent == "antigravity";
    let mut requested = a["mode"].as_str();
    if !agy && !requested.is_some_and(|v| modes(agent).contains(&v)) {
        return p.clone();
    }
    if agy && a.get("mode").is_none() && a["origin"] == "subagent" {
        requested = child(agent, p)
    }
    let Some(mode) = resolve(agent, requested) else {
        return p.clone();
    };
    let mut out = json!({"nativeApprovalMode":mode,"approvalPolicy":"ask"});
    if agy && mode != "full-access" {
        return out;
    }
    match mode {
        "read-only" => out["sandboxMode"] = json!("read-only"),
        "full-access-confirm" => out["sandboxMode"] = json!("danger-full-access"),
        "full-access" => {
            out["sandboxMode"] = json!("danger-full-access");
            out["approvalPolicy"] = json!("never")
        }
        _ if agent == "codex" => out["sandboxMode"] = json!("workspace-write"),
        _ => (),
    }
    out
}
pub(super) fn dispatch(op: &str, a: Value) -> Result<Value, String> {
    let agent = a["agent"].as_str().unwrap_or("");
    let p = &a["permission"];
    Ok(match op {
        "modes" => json!(modes(agent)),
        "valid" => json!(valid(agent, &a["mode"])),
        "resolve" => json!(resolve(agent, a["mode"].as_str())),
        "full" => json!(unattended(p)),
        "child" => json!(child(agent, p)),
        "preset" => {
            if unattended(p) {
                json!("danger-full-access")
            } else if readonly(p) {
                json!("read-only")
            } else if p["sandboxMode"] == "workspace-write" {
                json!("workspace-write")
            } else {
                Value::Null
            }
        }
        "effective" => effective(agent, &a, p),
        _ => return Err("Unknown CodingNS approval action".into()),
    })
}
