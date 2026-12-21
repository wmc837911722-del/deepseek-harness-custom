//! GitHub issue and comment trust. The connector passes API metadata only.
//! A label is never proof of permission. Only the collaborator endpoint's
//! 204 for the most recent distinct labeler can authorize a delegated issue.
use super::{list, text};
use serde_json::{json, Value};

fn login(s: &str) -> bool {
    let name = s.strip_suffix("[bot]").unwrap_or(s);
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        && name.bytes().any(|b| b.is_ascii_alphanumeric())
}
fn labeler(a: &Value) -> &str {
    let label = text(&a["label"]).to_lowercase();
    if label.is_empty() {
        return "";
    }
    // Both applying and removing the label supersede previous actors.
    // Choose the event first: an invalid final actor cannot revive an old one.
    for e in list(&a["events"]).iter().rev() {
        let kind = text(&e["event"]);
        if !matches!(kind, "labeled" | "unlabeled") {
            continue;
        }
        let name = text(&e["name"]);
        if name.is_empty() {
            return "";
        }
        if name.to_lowercase() != label {
            continue;
        }
        let actor = text(&e["actor"]);
        return if kind == "labeled" && login(actor) {
            actor
        } else {
            ""
        };
    }
    ""
}
fn route(a: &Value) -> Value {
    let author = text(&a["author"]);
    let by = text(&a["by"]);
    let me = text(&a["me"]);
    let issue = a["kind"] == "issue";
    let known = login(author);
    let skip = a["marked"] == true || (!me.is_empty() && me.eq_ignore_ascii_case(author));
    let direct = known && matches!(text(&a["association"]), "OWNER" | "MEMBER" | "COLLABORATOR");
    let verify =
        !skip && issue && !direct && known && login(by) && !author.eq_ignore_ascii_case(by);
    let delegated = verify && a["verified"] == true;
    json!({"skip":skip,"verify":verify,"trusted":!skip&&(issue||a["kind"]=="comment")&&(direct||delegated),"who":if delegated{by}else{author}})
}
pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "labeler" => json!(labeler(a)),
        "route" => route(a),
        "collaborator" => json!(a["status"] == 204),
        _ => return Err(format!("unknown GitHub policy {op}")),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn label_revocation_or_missing_actor_cannot_restore_an_earlier_grant() {
        let first = json!({"event":"labeled","name":"bots","actor":"operator"});
        for last in [
            json!({"event":"unlabeled","name":"BOTS","actor":"operator"}),
            json!({"event":"labeled","name":"bots"}),
            json!({"event":"labeled","name":"bots","actor":"not/a/login"}),
        ] {
            let args = json!({"label":"bots","events":[first,last]});
            assert_eq!(labeler(&args), "");
        }
        let args = json!({"label":"bots","events":[first,{"event":"unlabeled","name":"other"}]});
        assert_eq!(labeler(&args), "operator");
    }
    #[test]
    fn trust_requires_identity_and_explicit_authority() {
        let mut a = json!({"kind":"issue","author":"writer","by":"owner","association":"NONE","verified":true});
        assert_eq!(route(&a)["who"], "owner");
        a["verified"] = json!("true");
        assert_eq!(route(&a)["trusted"], false);
        a["verified"] = json!(true);
        a["kind"] = json!("comment");
        assert_eq!(route(&a)["trusted"], false);
        for role in ["OWNER", "MEMBER", "COLLABORATOR"] {
            a["association"] = json!(role);
            assert_eq!(route(&a)["trusted"], true);
        }
        a["author"] = Value::Null;
        assert_eq!(route(&a)["trusted"], false);
    }
}
