//! Catalog choices and workspace mutations for IM. Provider calls, canonical
//! paths and opaque incarnation tokens stay under the host's session lock.
use super::*;

pub(super) fn selection(a: &V) -> bool {
    let left = &a["actual"];
    let right = &a["requested"];
    left.get("provider") == right.get("provider")
        && left.get("model") == right.get("model")
        && ((a["allowDefault"] == true && right.get("reasoningEffort").is_none())
            || left.get("reasoningEffort") == right.get("reasoningEffort"))
}

fn number(value: &str) -> Option<V> {
    if value.is_empty() || !value.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let index = value
        .parse::<u64>()
        .ok()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n));
    Some(json!({"index":index}))
}

// Parse once before entering the binding lock. Unknown slash commands remain
// ordinary user prompts. Invalid requests and pending interactions must never
// cause a provider lookup or create a session.
pub(super) fn command(a: &V) -> V {
    let input = trim(s(&a["text"]));
    let verb = input.split(space).next().unwrap_or_default();
    let (kind, usage, max_args) = match verb.to_ascii_lowercase().as_str() {
        "/model" => ("model", "modelUsage", 2),
        "/models" => ("models", "modelsUsage", 0),
        "/reasoning" => ("reasoning", "reasoningUsage", 1),
        "/reasonings" | "/reasoninglist" => ("reasonings", "reasoningsUsage", 0),
        _ => return V::Null,
    };
    if a["images"] == true {
        return json!({"error":"images"});
    }
    let tail = &input[verb.len()..];
    let args = tail
        .split([' ', '\t'])
        .filter(|s| !s.is_empty())
        .take(3)
        .collect::<Vec<_>>();
    if args.len() > max_args || args.iter().any(|s| s.contains(space)) {
        return json!({"error":usage});
    }
    let Some(&request) = args.first() else {
        let operation = match kind {
            "models" => "list",
            "model" => "select",
            _ => "reasoning-list",
        };
        return json!({"kind":kind,"operation":operation,"write":false});
    };
    if kind == "model" {
        match number(request) {
            Some(n) if n["index"].is_null() => {
                return json!({"error":"modelIndex","requested":request})
            }
            None if !request.contains('/')
                || request.starts_with('/')
                || request.ends_with('/') =>
            {
                return json!({"error":usage})
            }
            _ => {}
        }
    }
    if a["pending"] == true {
        return json!({"error":"pending"});
    }
    let operation = if kind == "reasoning" {
        "reasoning-select"
    } else {
        "select"
    };
    json!({"kind":kind,"operation":operation,"write":true,"requested":request,"effort":args.get(1)})
}

pub(super) fn route(a: &V) -> &'static str {
    let p = &a["plan"];
    if p["write"] == true && a["busy"] == true {
        return "busy";
    }
    if a["bound"] == true {
        return "bound";
    }
    match (s(&p["kind"]), p["write"] == true) {
        ("models", false) => "catalog",
        ("model", true) => "create",
        ("model", false) => "noSession",
        _ => "noReasoningSession",
    }
}

pub(super) fn target(a: &V) -> V {
    let p = &a["plan"];
    let request = &p["requested"];
    if p["write"] != true || !present(request) {
        return json!({"error":"invalid"});
    }
    let choices = rows(&a["choices"]);
    if p["kind"] == "reasoning" {
        let current = &a["current"];
        if !present(&current["provider"]) || !present(&current["model"]) {
            return json!({"error":"noReasoningSession"});
        }
        let mut selection = json!({"provider":current["provider"],"model":current["model"]});
        if !s(request).eq_ignore_ascii_case("--default") {
            let model = choices
                .iter()
                .find(|v| v["provider"] == current["provider"] && v["model"] == current["model"]);
            let Some(efforts) = model.and_then(|m| m["efforts"].as_array()) else {
                return json!({"error":"unsupported","selection":selection});
            };
            // Literal effort IDs take precedence over numbered list positions.
            selection["reasoningEffort"] = if efforts.contains(request) {
                request.clone()
            } else if let Some(index) = number(s(request)) {
                let Some(id) = int(&index["index"])
                    .and_then(|n| usize::try_from(n - 1).ok())
                    .and_then(|i| efforts.get(i))
                else {
                    return json!({"error":"effortIndex"});
                };
                id.clone()
            } else {
                return json!({"error":"unsupported","selection":selection});
            };
        }
        return json!({"selection":selection});
    }
    if p["kind"] != "model" {
        return json!({"error":"invalid"});
    }
    let choice = if let Some(n) = number(s(request)) {
        let Some(row) = int(&n["index"])
            .and_then(|x| usize::try_from(x - 1).ok())
            .and_then(|i| choices.get(i))
        else {
            return json!({"error":"modelIndex"});
        };
        row
    } else {
        let Some(row) = choices
            .iter()
            .find(|v| format!("{}/{}", s(&v["provider"]), s(&v["model"])) == s(request))
        else {
            return json!({"error":"missing"});
        };
        row
    };
    let mut selection = json!({"provider":choice["provider"],"model":choice["model"]});
    if let Some(effort) = p["effort"].as_str() {
        if !rows(&choice["efforts"]).iter().any(|id| id == effort) {
            return json!({"error":"unsupported","selection":selection});
        }
        selection["reasoningEffort"] = json!(effort);
    }
    json!({"selection":selection})
}

#[test]
fn malformed_busy_and_unavailable_model_changes_do_not_write() {
    assert_eq!(
        command(&json!({"text":"/model 0","pending":true}))["error"],
        "modelIndex"
    );
    assert_eq!(
        command(&json!({"text":"/model a/b\nhigh"}))["error"],
        "modelUsage"
    );
    assert_eq!(
        command(&json!({"text":"/reasoning low","pending":true}))["error"],
        "pending"
    );
    let p = command(&json!({"text":"/model 1 high"}));
    assert_eq!(route(&json!({"plan":p,"busy":true,"bound":true})), "busy");
    assert_eq!(route(&json!({"plan":p,"bound":false})), "create");
    assert_eq!(
        target(&json!({"plan":p,"choices":[{"provider":"a","model":"x","efforts":["low"]}]}))
            ["error"],
        "unsupported"
    );
    let effort = command(&json!({"text":"/reasoning --default"}));
    assert_eq!(
        route(&json!({"plan":effort,"bound":false})),
        "noReasoningSession"
    );
}

pub(super) fn mutation(a: &V) -> V {
    match s(&a["operation"]) {
        "bindBot" => json!(
            !truth(&a["selected"])
                || (!truth(&a["current"]) && !rows(&a["assigned"]).contains(&a["selected"]))
        ),
        "write" => {
            json!(a["exists"] == true && (a["fenced"] == false || a["sameIncarnation"] == true))
        }
        "mode" => json!(if a["preserve"] == true {
            "preserve"
        } else if a["managed"] == true {
            "managed"
        } else {
            "editable"
        }),
        "bindSession" => {
            let clear_override = a["override"] == true && a["matchesOverride"] != true;
            let reset = if a["sameWorkspace"] != true {
                "bot"
            } else if clear_override {
                "conversation"
            } else {
                "none"
            };
            json!({"reset":reset,"clearOverride":clear_override})
        }
        _ => V::Null,
    }
}

#[test]
fn selections_and_fences() {
    let choices = json!([{"provider":"a","model":"x"},{"provider":"b","model":"x"}]);
    for (text, provider) in [("/model 02", "b"), ("/model a/x", "a")] {
        let plan = command(&json!({"text":text}));
        assert_eq!(
            target(&json!({"plan":plan,"choices":choices}))["selection"]["provider"],
            provider
        );
    }
    assert_eq!(
        mutation(
            &json!({"operation":"bindSession","sameWorkspace":true,"override":true,"matchesOverride":false})
        )["reset"],
        "conversation"
    );
    assert_eq!(
        interaction::failure(&json!({"expiry":true,"attempt":100}))["wait"],
        300_000
    );
    assert_eq!(
        interaction::reply(&json!({"claimed":true,"current":false})),
        "discard"
    );
}
