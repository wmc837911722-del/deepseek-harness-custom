//! Infer legacy CLI ownership from route metadata only. Native providers
//! sharing a name with a CLI are ambiguous without external evidence.
use super::*;

fn provider(value: &str) -> Option<&str> {
    value
        .strip_prefix("codingns-cli-")
        .filter(|id| !id.is_empty())
}
fn canonical(id: &str) -> &str {
    if id == "codebuddy-cn" {
        "codebuddy"
    } else {
        id
    }
}
fn known(set: &Value, id: &str) -> bool {
    rows(set).iter().any(|v| v == id)
}
fn candidate<'a>(ids: &mut HashSet<&'a str>, known_ids: &Value, raw: Option<&'a str>) {
    if let Some(raw) = raw {
        let id = canonical(provider(raw).unwrap_or(raw));
        if known(known_ids, id) {
            ids.insert(id);
        }
    }
}

pub(super) fn inspect(a: &Value) -> Value {
    let known_ids = &a["known"];
    let mut external = false;
    let mut candidates = HashSet::new();
    let mut legacy = HashSet::new();
    for e in rows(&a["events"]) {
        let source = text(&e["sourceAdapter"]);
        let source_provider = text(&e["sourceProvider"]);
        let plugin = e["plugin"] == "codingns4dsh";
        let route = matches!(
            e["type"].as_str(),
            Some("request/context" | "model/selection")
        );
        let p = source_provider.or_else(|| if route { text(&e["provider"]) } else { None });
        if plugin || source.or(source_provider) == Some("codingns-external") {
            external = true;
        }
        if let Some(id) = p.and_then(provider) {
            external = true;
            candidates.insert(canonical(id));
        }
        candidate(&mut candidates, known_ids, source);
        if plugin {
            candidate(&mut candidates, known_ids, source.or(source_provider));
        }
        match e["type"].as_str() {
            Some("request/context") => {
                candidate(&mut candidates, known_ids, text(&e["adapter"]));
                candidate(&mut legacy, known_ids, text(&e["provider"]));
            }
            Some("model/selection") => candidate(
                &mut candidates,
                known_ids,
                text(&e["adapter"]).or_else(|| text(&e["provider"])),
            ),
            _ => {}
        }
    }
    let ids = if candidates.is_empty() {
        legacy
    } else {
        candidates
    };
    let mut out = json!({"external":external});
    if external && ids.len() == 1 {
        if let Some(id) = ids.into_iter().find(|id| known(known_ids, id)) {
            out["adapterId"] = json!(id);
        }
    }
    out
}
