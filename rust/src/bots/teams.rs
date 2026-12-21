use super::{list, on, text};
use regex::Regex;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::LazyLock};
use unicode_normalization::UnicodeNormalization;

fn team_id(a: &Value) -> String {
    let mut base = String::new();
    let mut dash = false;
    for c in text(&a["name"])
        .to_lowercase()
        .nfkd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
    {
        if !c.is_ascii_alphanumeric() {
            dash = true;
            continue;
        }
        if dash && !base.is_empty() {
            base.push('-')
        }
        dash = false;
        base.push(c);
    }
    base.truncate(32);
    let stem = base.trim_end_matches('-');
    let word = match stem.len() {
        0 => "team".into(),
        1 => format!("team-{stem}"),
        _ => stem.to_string(),
    };
    let taken: HashSet<_> = list(&a["taken"]).iter().map(text).collect();
    if !taken.contains(word.as_str()) {
        return word;
    }
    let mut suffix = 2;
    while taken.contains(format!("{word}-{suffix}").as_str()) {
        suffix += 1
    }
    format!("{word}-{suffix}")
}

pub(super) fn head(roster: &[Value], member: &Value) -> Option<usize> {
    if !on(&member["team"]) || member["role"] == "primary" {
        return None;
    }
    let mut heads = roster.iter().enumerate().filter(|(_, b)| {
        b["team"] == member["team"] && b["lead"] == true && b["role"] != "primary"
    });
    let (i, _) = heads.next()?;
    heads.next().is_none().then_some(i)
}

fn office(a: &Value) -> bool {
    let bot = &a["bot"];
    let roster = list(&a["roster"]);
    if bot["lead"] != true || head(roster, bot).is_none() {
        return false;
    }
    let provision = &bot["provision"];
    if provision.is_null() {
        return false;
    }
    let same = |app: &Value| {
        app["args"][0] == provision["args"][0] && app["command"] == provision["command"]
    };
    let mut known: HashSet<_> = roster
        .iter()
        .filter(|b| {
            let app = &b["context"];
            let id = text(&app["args"][2]);
            on(&b["team"])
                && b["role"] != "primary"
                && !on(&b["lead"])
                && same(app)
                && !id.is_empty()
                && b["handle"] == crate::contact_handle(id)
        })
        .map(|b| text(&b["team"]))
        .collect();
    if let Some(prior) = roster
        .iter()
        .find(|b| coordinator(b) && on(&b["team"]) && same(&b["provision"]))
    {
        known.insert(text(&prior["team"]));
    }
    if known.is_empty() {
        if let Some(names) = a["teamNames"].as_object() {
            known.extend(
                names
                    .iter()
                    .filter(|(_, name)| matches!(text(name), "董事长办公室" | "秘书小队"))
                    .map(|(k, _)| k.as_str()),
            )
        }
    }
    known.len() == 1 && known.contains(text(&bot["team"]))
}

fn preflight(a: &Value) -> Result<Value, String> {
    let zh = a["zh"] == true;
    let aliases: HashSet<_> = list(&a["aliases"])
        .iter()
        .filter_map(Value::as_str)
        .map(|s| s.trim().to_lowercase())
        .collect();
    for t in list(&a["teams"]) {
        if t["id"] != a["id"]
            && [&t["id"], &t["name"]["en"], &t["name"]["zh"]]
                .iter()
                .any(|name| aliases.contains(&text(name).to_lowercase()))
        {
            let lang = if zh { "zh" } else { "en" };
            let msg = if zh {
                "部门名称已被占用，请先核对同名部门 "
            } else {
                "Team name already in use: "
            };
            return Err(format!(
                "{msg}{} ({})",
                text(&t["name"][lang]),
                text(&t["id"])
            ));
        }
    }
    for bot in list(&a["roster"]) {
        if (list(&a["handles"]).contains(&bot["handle"])
            && (bot["team"] != a["id"] || bot["role"] == "primary"))
            || (bot["team"] == a["id"] && on(&bot["lead"]) != (bot["handle"] == a["lead"]))
        {
            let msg = if zh {
                "请先核对研发部负责人及岗位标识 @"
            } else {
                "Check the engineering lead and handle @"
            };
            return Err(format!("{msg}{}", text(&bot["handle"])));
        }
    }
    Ok(Value::Null)
}
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}
fn names_bot(s: &str, bot: &Value) -> bool {
    let s = s.to_lowercase();
    let matches = |label: &str| {
        s.match_indices(&label.to_lowercase())
            .any(|(i, m)| !s[..i].ends_with(word) && !s[i + m.len()..].starts_with(word))
    };
    let first = text(&bot["name"])
        .split_whitespace()
        .next()
        .unwrap_or_default();
    (on(&bot["handle"]) && matches(&format!("@{}", text(&bot["handle"]))))
        || (first.len() >= 3 && first.chars().all(word) && matches(first))
}
fn coordinator(bot: &Value) -> bool {
    matches!(
        text(&bot["handle"]),
        "office-coordinator" | "secretary-coordinator"
    )
}
fn contact_label(bot: &Value) -> Option<&str> {
    let label = text(&bot["name"])
        .strip_prefix("董事长助理")
        .or_else(|| text(&bot["name"]).strip_prefix("联系人助理"))?
        .trim_start()
        .strip_prefix('·')?
        .trim();
    let id = text(&bot["contact"]);
    (label.chars().count() >= 2 && !id.is_empty() && bot["handle"] == crate::contact_handle(id))
        .then_some(label)
}
// Strip the channel envelope before matching either a role skill or a
// recipient. Quoted material and file names are never routing instructions.
fn message_body(mut s: &str) -> &str {
    static FILES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^\s*<dsh_im_files>").unwrap());
    let blank = |c: char| c.is_whitespace() || c == '\u{feff}';
    s = s.trim_matches(blank);
    while let Some(rest) = [
        ("<dsh_im_source>", "</dsh_im_source>"),
        ("<dsh_im_source_guidance>", "</dsh_im_source_guidance>"),
        ("<dsh_im_reply_to>", "</dsh_im_reply_to>"),
    ]
    .iter()
    .find_map(|(start, end)| s.strip_prefix(start)?.split_once(end).map(|(_, rest)| rest))
    {
        s = rest.trim_start_matches(blank);
    }
    FILES
        .find(s)
        .map_or(s, |m| &s[..m.start()])
        .trim_end_matches(blank)
}

fn skill_input(messages: &[Value]) -> Value {
    let mut body = String::new();
    let mut remaining = 5000;
    let mut first = true;
    for m in messages {
        if m["role"] != "user"
            || !matches!(text(&m["source"]), "user" | "agent-message")
            || text(&m["id"]).starts_with("bots:report:")
        {
            continue;
        }
        for block in list(&m["blocks"]) {
            for ch in (!first)
                .then_some('\n')
                .into_iter()
                .chain(message_body(text(block)).chars())
            {
                if remaining < ch.len_utf16() {
                    if remaining == 1 {
                        body.push(char::REPLACEMENT_CHARACTER);
                    }
                    return json!(body);
                }
                remaining -= ch.len_utf16();
                body.push(ch);
            }
            first = false;
        }
    }
    json!(body)
}

fn team_arg(a: &Value) -> Result<Value, String> {
    let value = text(&a["value"]);
    let key = value.trim().to_lowercase();
    if key.is_empty() || key == "none" {
        return Ok(json!(""));
    }
    if a["primary"] == true {
        return Err(
            "the dispatcher belongs to no team: it hands out the work of all of them".into(),
        );
    }
    let here = list(&a["teams"]);
    if let Some(team) = here.iter().find(|t| t["id"] == key) {
        return Ok(team["id"].clone());
    }
    let matches: Vec<_> = here
        .iter()
        .filter(|t| {
            [
                &t["name"]["en"],
                &t["name"]["zh"],
                &t["template"]["en"],
                &t["template"]["zh"],
            ]
            .iter()
            .any(|s| text(s).to_lowercase() == key)
        })
        .map(|t| text(&t["id"]))
        .collect();
    match matches.as_slice() {
        [id] => Ok(json!(id)),
        [] => {
            let known = if here.is_empty() {
                String::new()
            } else {
                format!(
                    "; the teams are {}",
                    here.iter()
                        .map(|t| format!("{} ({})", text(&t["id"]), text(&t["name"]["en"])))
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            };
            Err(format!("no team \"{value}\" is hired or made here{known}. A new team is made in the panel (Bots → Teams)"))
        }
        _ => Err(format!(
            "部门名重复，请使用部门 ID / Ambiguous team name, use a team ID: {}",
            matches.join(", ")
        )),
    }
}

fn validate_team(a: &Value) -> Result<Value, String> {
    let fields = &a["fields"];
    let color = text(&fields["color"]);
    if !color.is_empty()
        && !(color.len() == 7
            && color.starts_with('#')
            && color[1..].bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err("`color` is a CSS hex colour like #3b82f6".into());
    }
    if a["custom"] == true
        && (a["creating"] == true || fields.get("name").is_some())
        && !on(&fields["name"])
    {
        return Err("a team of your own needs a name".into());
    }
    Ok(fields.clone())
}

fn turn(a: &Value) -> bool {
    static NEG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:不要|别|不用|无需|不必|先不|暂不|禁止|请勿)\s*(?:再|直接)?\s*(?:找|给|派|交|查|看|分析|转|联系|委托|分给|安排|处理)").unwrap()
    });
    static CONTACT: LazyLock<Regex> = LazyLock::new(|| Regex::new("^wx-[a-f0-9]{24}$").unwrap());
    static HAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Han}").unwrap());
    let bot = &a["bot"];
    let roster = list(&a["roster"]);
    let texts = list(&a["texts"]);
    let requests: Vec<_> = texts
        .iter()
        .map(|v| {
            let s = message_body(text(v));
            let opening = s
                .split(['\r', '\n', '「', '『', '“', '"', '\'', '：', ':'])
                .next()
                .unwrap_or_default()
                .trim();
            if NEG.is_match(s) || opening.starts_with(['>', '\x60']) {
                ""
            } else {
                opening
            }
        })
        .collect();
    if !CONTACT.is_match(text(&bot["handle"])) {
        if requests.iter().any(|s| names_bot(s, bot)) {
            return true;
        }
        let name = text(&bot["name"]).trim();
        if !HAN.is_match(name)
            || name.chars().count() < 2
            || roster.iter().filter(|b| b["name"] == bot["name"]).count() != 1
        {
            return false;
        }
        let pattern = format!(
            r"^(?:请|让|找|交给|派给|安排|请教|咨询)?\s*{}(?:$|[\s\p{{P}}]|处理|负责|帮|去|看|做|先)",
            regex::escape(name)
        );
        return Regex::new(&pattern).is_ok_and(|r| requests.iter().any(|s| r.is_match(s)));
    }
    if texts.len() != 1
        || !roster
            .iter()
            .any(|m| coordinator(m) && on(&m["lead"]) && m["team"] == bot["team"])
    {
        return false;
    }
    let Some(name) = contact_label(bot) else {
        return false;
    };
    let s = message_body(text(&texts[0]));
    let mut matches = roster.iter().filter(|m| {
        contact_label(m).is_some_and(|other| {
            s.contains(other) || s.contains(&format!("@{}", text(&m["handle"])))
        })
    });
    if !matches.next().is_some_and(|m| m["id"] == bot["id"]) || matches.next().is_some() {
        return false;
    }
    let role = regex::escape(name);
    let handle = regex::escape(&format!("@{}", text(&bot["handle"])));
    let pattern = format!(
        r"^(?:(?:请|麻烦)(?:你)?\s*)?(?:(?:帮我|替我|我想|我要|我|你)\s*)?(?:看(?:看|一下)?|查看|分析|回复|怎么回(?:复)?|找|交给|派给|安排|让|给)\s*(?:{role}|{handle})(?:$|[\s\p{{P}}]|的|最近|怎么|发的|昨天|今天|上次|聊天|微信|回复)|^{handle}(?:$|[\s\p{{P}}])|^{role}[\s，,、]+(?:我(?:该|要)?怎么回|帮我看|看看|分析|怎么回)"
    );
    Regex::new(&pattern).is_ok_and(|r| r.is_match(requests[0]))
}
pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    let roster = list(&a["roster"]);
    Ok(match op {
        "id" => json!(team_id(a)),
        "resolve" => return team_arg(a),
        "fields" => return validate_team(a),
        "named" => {
            let name = text(&a["name"]).to_lowercase();
            json!(list(&a["teams"]).iter().position(|t| t["id"] != a["id"]
                && [&t["name"]["en"], &t["name"]["zh"]]
                    .iter()
                    .any(|n| text(n).to_lowercase() == name)))
        }
        "input" => skill_input(list(a)),
        "head" => json!(head(roster, &a["bot"])),
        "visible" => json!(roster
            .iter()
            .enumerate()
            .filter_map(|(i, b)| (a["role"] != "primary"
                || b["lead"] == true && head(roster, b) == Some(i))
            .then_some(i))
            .collect::<Vec<_>>()),
        "preflight" => return preflight(a),
        "office" => json!(office(a)),
        "turn" => json!(turn(a)),
        "names" => json!(names_bot(text(&a["text"]), &a["bot"])),
        _ => return Err("Unknown team operation".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn routing_discards_envelopes_and_report_content() {
        let text="<dsh_im_source>A</dsh_im_source> <dsh_im_reply_to>B</dsh_im_reply_to>hello\n<dsh_im_files>C";
        let a = json!([{"id":"bots:report:private","role":"user","source":"user","blocks":["sensitive"]},
            {"role":"user","source":"user","blocks":[text]}]);
        assert_eq!(skill_input(list(&a)), "hello");
        let a = json!([{"role":"user","source":"agent-message","blocks":[format!("{}😀", "x".repeat(4999))]}]);
        assert!(skill_input(list(&a))
            .as_str()
            .unwrap()
            .ends_with(char::REPLACEMENT_CHARACTER));
    }
    #[test]
    fn no_fallback_for_ambiguous_leads() {
        let b = json!({"lead":true,"team":"a"});
        assert_eq!(head(&[b.clone(), b.clone()], &b), None);
        assert_eq!(
            team_id(&json!({"name":"部门","taken":["team","team-2"]})),
            "team-3"
        );
    }
}
