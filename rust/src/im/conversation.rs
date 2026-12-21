//! Channel-neutral question, command and conversation navigation rules.
use super::*;

pub(super) fn command(a: &V) -> bool {
    if a["always"] == true {
        return true;
    }
    if a["files"] == true {
        return false;
    }
    if a["control"] == true {
        return true;
    }
    if a["images"] == true {
        return false;
    }
    a["navigation"] == true || matches!(s(&a["simple"]), "/help" | "/status" | "/new")
}

fn option<'a>(value: &str, labels: &'a [V]) -> Option<&'a str> {
    let token = trim(value);
    if token.is_empty() {
        return None;
    }
    if token.bytes().all(|c| c.is_ascii_digit()) {
        let index = token.parse::<usize>().ok()?.checked_sub(1)?;
        return labels
            .get(index)?
            .as_str()
            .filter(|label| !label.is_empty());
    }
    labels
        .iter()
        .filter_map(V::as_str)
        .find(|label| *label == token)
}

pub(super) fn answer(a: &V) -> V {
    let input = s(&a["text"]);
    let options = rows(&a["labels"]);
    if let Some(label) = option(input, options) {
        return json!({"selected":[label]});
    }
    if options.is_empty() || a["multiple"] != true {
        return json!({"selected":[],"custom":input});
    }
    let mut selected = Vec::new();
    let mut seen = HashSet::new();
    let mut custom = Vec::new();
    for token in input
        .split([',', '，', '、', ';', '；', '\n'])
        .map(trim)
        .filter(|t| !t.is_empty())
    {
        if let Some(label) = option(token, options) {
            if seen.insert(label) {
                selected.push(label);
            }
        } else {
            custom.push(token);
        }
    }
    let mut result = json!({"selected":selected});
    if !custom.is_empty() {
        result["custom"] = json!(custom.join("、"));
    }
    result
}

// Visits are entry numbers. Session IDs, title strings and full ring entries
// stay in the host, where the store holds the live objects by reference.
pub(super) fn navigate(a: &V) -> V {
    let Some(n) = int(&a["n"]).filter(|n| *n >= 1) else {
        return V::Null;
    };
    let mut visits = rows(&a["visits"])
        .iter()
        .filter_map(int)
        .collect::<Vec<_>>();
    let mut cursor = int(&a["cursor"]).unwrap_or(-1);
    let position = visits.iter().position(|&v| v == n);
    match s(&a["operation"]) {
        "drop" => {
            if let Some(i) = position {
                visits.remove(i);
                if (i as i64) < cursor {
                    cursor -= 1;
                }
            }
            cursor = cursor.clamp(-1, visits.len() as i64 - 1);
        }
        "keep" => {
            visits = vec![n];
            cursor = 0;
        }
        "go" => {
            if let Some(i) = position {
                visits.truncate(i + 1);
            } else {
                if cursor >= 0 {
                    visits.truncate((cursor as usize).saturating_add(1));
                }
                visits.push(n);
            }
            cursor = visits.len() as i64 - 1;
        }
        "append" => {
            if let Some(i) = position {
                visits.remove(i);
            }
            visits.push(n);
            cursor = visits.len() as i64 - 1;
        }
        _ => return V::Null,
    }
    json!({"visits":visits,"visitIndex":cursor})
}

pub(super) fn restore(a: &V) -> V {
    let mut indices = rows(&a["entries"])
        .iter()
        .enumerate()
        .filter(|(_, entry)| int(&entry["n"]).is_some_and(|n| n > 0) && entry["valid"] == true)
        .map(|(i, _)| i)
        .collect::<Vec<_>>();
    indices.sort_by_key(|&idx| int(&a["entries"][idx]["n"]));
    let visits = rows(&a["visits"])
        .iter()
        .filter_map(int)
        .filter(|n| *n > 0)
        .collect::<Vec<_>>();
    let cursor = int(&a["cursor"])
        .filter(|&n| n >= -1 && n < visits.len() as i64)
        .unwrap_or(-1);
    let next = int(&a["next"]).filter(|&n| n > 0).unwrap_or(1);
    json!({"next":next,"indices":indices,"visits":visits,"visitIndex":cursor})
}

#[test]
fn options_and_navigation() {
    assert_eq!(
        answer(&json!({"labels":["a","b"],"multiple":true,"text":"2、b;1, custom"})),
        json!({"selected":["b","a"],"custom":"custom"})
    );
    assert_eq!(
        navigate(&json!({"operation":"append","visits":[1,2,3],"cursor":1,"n":2})),
        json!({"visits":[1,3,2],"visitIndex":2})
    );
    assert_eq!(
        navigate(&json!({"operation":"go","visits":[1,2,3],"cursor":1,"n":4})),
        json!({"visits":[1,2,4],"visitIndex":2})
    );
}
