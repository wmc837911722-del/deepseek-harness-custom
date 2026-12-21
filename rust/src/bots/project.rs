//! Project keys, repository addresses, directory constraints and uniqueness.
//! The host reports filesystem metadata using its native path semantics.
use super::{list, on, text};
use serde_json::{json, Value};
fn clean(s: &str) -> String {
    s.to_uppercase()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .skip_while(char::is_ascii_digit)
        .take(6)
        .collect()
}
fn suggest(a: &Value) -> String {
    let mut name = text(&a["initials"]).to_owned();
    if name.is_empty() {
        let words: Vec<_> = text(&a["name"])
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|w| !w.is_empty())
            .collect();
        if words.len() > 1 {
            name = words.iter().map(|w| w.as_bytes()[0] as char).collect()
        } else if let Some(w) = words.first() {
            name = w.chars().take(3).collect()
        }
    }
    let mut base = clean(&name);
    base.truncate(5);
    if base.len() < 2 {
        base.push_str("PRJ");
        base.truncate(3)
    }
    let used = |s: &str| list(&a["taken"]).iter().any(|v| v == s);
    if used(&base) {
        for n in 2..1000 {
            let suffix = n.to_string();
            let candidate = format!("{}{}", &base[..base.len().min(6 - suffix.len())], suffix);
            if !used(&candidate) {
                return candidate;
            }
        }
    }
    base
}
fn normalize(a: &Value) -> Value {
    let id = text(&a["id"]);
    let key = clean(text(&a["key"]));
    if id.len() != 10
        || !id.starts_with("pj")
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        || key.len() < 2
        || !on(&a["name"])
    {
        return Value::Null;
    }
    let at = if on(&a["createdAt"]) {
        &a["createdAt"]
    } else {
        &a["now"]
    };
    let last = a["last"].as_u64().unwrap_or_default();
    json!({"key":key,"last":last,"createdAt":at,"updatedAt":if on(&a["updatedAt"]){&a["updatedAt"]}else{at}})
}

fn repo(s: &str) -> Option<String> {
    use regex::Regex;
    use std::sync::LazyLock;
    static PROTOCOL: LazyLock<[Regex; 3]> = LazyLock::new(|| {
        [
            Regex::new(r"(?i)^git@([^:/]+):(.+)$").unwrap(),
            Regex::new(r"(?i)^ssh://(?:[a-z0-9_.-]+@)?([^:/]+)(?::([0-9]{1,5}))?/(.+)$").unwrap(),
            Regex::new(r"(?i)^https?://([^/]+)/(.+)$").unwrap(),
        ]
    });
    static HOST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$",
        )
        .unwrap()
    });
    let valid_port = |s: &str| s.parse::<u16>().is_ok_and(|n| n > 0);
    if s.is_empty()
        || s.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '\u{feff}' | '\\' | '\u{fffd}')
        })
    {
        return None;
    }
    let mut host = String::new();
    let mut rest = s;
    let mut deep = false;
    if let Some(m) = PROTOCOL.iter().find_map(|p| p.captures(s)) {
        if m.len() == 4 && m.get(2).is_some_and(|v| !valid_port(v.as_str())) {
            return None;
        }
        host = m[1].to_ascii_lowercase();
        rest = m.get(m.len() - 1)?.as_str();
        deep = true;
    } else if let Some((h, path)) = s.split_once('/') {
        if (h.contains('.') || h.contains(':')) && path.contains('/') {
            host = h.to_ascii_lowercase();
            rest = path;
            deep = true
        }
    }
    if deep && host.is_empty() {
        return None;
    }
    if host == "www.github.com" || host.starts_with("www.github.com:") {
        host = host[4..].to_owned()
    }
    if !host.is_empty()
        && (!HOST.is_match(&host)
            || !host.contains(['.', ':'])
            || host
                .split_once(':')
                .is_some_and(|(_, port)| !valid_port(port)))
    {
        return None;
    }
    if matches!(host.as_str(), "github.com" | "github.com:443") {
        host.clear()
    }
    let mut parts = rest
        .split(['?', '#'])
        .next()?
        .trim_end_matches('/')
        .split('/');
    let owner = parts.next()?;
    let mut project = parts.next()?;
    if !deep && parts.next().is_some() {
        return None;
    }
    if project.to_ascii_lowercase().ends_with(".git") {
        project = &project[..project.len() - 4]
    }
    let valid = |s: &str| {
        s.len() <= 100
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            && s.bytes().any(|b| b != b'.')
    };
    if !valid(owner) || !valid(project) {
        return None;
    }
    Some(if host.is_empty() {
        format!("{owner}/{project}")
    } else {
        format!("{host}/{owner}/{project}")
    })
}
fn directory(a: &Value) -> Result<Value, String> {
    let raw = text(&a["raw"]);
    if raw.is_empty() {
        return Ok(json!(""));
    }
    if a["absolute"] != true {
        return Err(format!(
            "the folder must be a full path (like ~/code/app or /Users/me/app), not \"{raw}\""
        ));
    }
    let dir = text(&a["dir"]);
    if a["root"] != false || a["resolvedRoot"] == true {
        return Err(
            "a project folder cannot be the whole disk (/): pick the folder its work is in".into(),
        );
    }
    if dir.is_empty() || a["exists"] != true {
        return Err(format!("there is no folder {dir}"));
    }
    if a["directory"] != true {
        return Err(format!("{dir} is a file, not a folder"));
    }
    Ok(json!(dir))
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "repo" => json!(repo(text(a)).unwrap_or_default()),
        "dir" => return directory(a),

        "clean" => json!(clean(text(a))),
        "suggest" => json!(suggest(a)),
        "normalize" => normalize(a),
        "validate" => {
            if a["name"] == "" {
                return Err("a project needs a name".into());
            }
            let key = text(&a["key"]);
            if !a["key"].is_null() && key.len() < 2 {
                return Err(format!("a project key is 2–6 capital letters or digits and starts with a letter (like OPC), not \"{}\"",text(&a["typed"])));
            }
            if !key.is_empty() && list(&a["others"]).iter().any(|r| r["key"] == key) {
                return Err(format!("the key {key} is taken by another project"));
            }
            let repo = text(&a["repo"]);
            if !repo.is_empty() {
                if let Some(existing) = list(&a["others"])
                    .iter()
                    .find(|r| text(&r["repo"]).eq_ignore_ascii_case(repo))
                {
                    return Err(format!(
                        "{repo} belongs to project {} already",
                        text(&existing["key"])
                    ));
                }
            }
            Value::Null
        }
        _ => return Err(format!("unknown project operation {op}")),
    })
}
