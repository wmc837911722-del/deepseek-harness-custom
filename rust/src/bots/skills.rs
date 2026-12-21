use super::{list, on, text};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

static ROLES: LazyLock<Vec<Value>> =
    LazyLock::new(|| serde_json::from_str(include_str!("roles.json")).unwrap());
static CUES: LazyLock<HashMap<String, Regex>> = LazyLock::new(|| {
    let patterns: HashMap<String, String> =
        serde_json::from_str(include_str!("cues.json")).unwrap();
    patterns
        .into_iter()
        .map(|(k, v)| (k, Regex::new(&v).unwrap()))
        .collect()
});

fn canonical(name: &str) -> &str {
    match name {
        "scm-code" => "project-code",
        "scm-qa" => "project-qa",
        "scm-e2e" => "project-e2e",
        "scm-release" => "project-release",
        _ => name,
    }
}
fn defaults(a: &Value) -> Value {
    static PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:初级|中级|高级|资深)\s*|^(?:junior|senior)\s+").unwrap());
    let dev = a["team"] == "dev";
    let scope = dev || !on(&a["team"]);
    let handle = text(&a["handle"]).trim().to_lowercase();
    if a["role"] == "primary"
        || handle.starts_with("wx-")
        || (!scope && (!on(&a["departmentName"]) || a["departmentName"] == "董事长办公室"))
    {
        return Value::Null;
    }
    let full = text(&a["name"]).trim().to_lowercase();
    let title = PREFIX.replace(&full, "");
    let matched = |items: &Value| {
        list(items)
            .iter()
            .any(|name| text(name).to_lowercase() == title)
    };
    let Some(role) = ROLES
        .iter()
        .find(|r| matched(&r["names"]) || dev && matched(&r["template"]))
    else {
        return Value::Null;
    };
    let names: HashSet<_> = list(&a["chosen"])
        .iter()
        .map(|v| canonical(&text(v).trim().to_lowercase()).to_owned())
        .collect();
    let mut skills: Vec<_> = list(&role["skills"]).iter().map(text).collect();
    if matches!(
        title.as_ref(),
        "研发经理" | "研发负责人" | "engineering manager"
    ) {
        skills.push("project-release")
    }
    skills.retain(|s| !names.contains(*s) && (scope || !s.starts_with("project-")));
    json!({"tests":role["tests"],"skills":skills,"descriptions":role["descriptions"]})
}
fn named(task: &str, name: &str) -> bool {
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:用|按|加载|调用|启用|遵循|采用|参考|使用|请)\s*(?:技能\s*)?[$‘“"'\x60]?\s*$|(?-u:\b)(?:use|invoke|load|apply|follow)\s+(?:the\s+)?(?:skill\s+)?[$"\x60']?\s*$|(?:^|\s)\$$"#).unwrap()
    });
    static AFTER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(?:\s*[:：，,]|\s+(?:this|for)(?-u:\b))").unwrap());
    if name.is_empty() {
        return false;
    }
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    task.match_indices(&name.to_lowercase())
        .any(|(at, matched)| {
            let prefix = &task[..at];
            let suffix = &task[at + matched.len()..];
            !prefix.ends_with(word)
                && !suffix.starts_with(word)
                && ((prefix.trim().is_empty()
                    && (suffix.trim().is_empty() || AFTER.is_match(suffix)))
                    || COMMAND.is_match(prefix))
        })
}
fn contact(a: &Value) -> bool {
    static EXCLUDE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)微信(?:小程序|支付|开放平台|开发平台)|微信.{0,8}(?:SDK|登录接口)|wechat.{0,12}(?:sdk|mini.program)").unwrap()
    });
    static CHAT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:你|再|帮我|麻烦|请)\s*)*(?:看看|看一下|看下)[吧呢？?。！!\s]*$|聊天记录|微信.{0,12}(?:记录|聊天|语音|消息|图片)|(?:看[一下看]*|查看|回复|回她|回他|刷新|读取).{0,12}微信|怎么(?:回|接)|回复她|回复他|该不该回|回她|回他|最新消息|最近消息|关系进度|暧昧|相亲|chat history|wechat (?:chat|messages)|how (?:should|do) I repl").unwrap()
    });
    let task = text(&a["text"]).trim();
    list(&a["apps"]).iter().any(|app| {
        on(&app["enabled"])
            && app["template"] == "mcp-stdio"
            && app["serverName"] == "secretary"
            && app["mode"] == "context"
    }) && !EXCLUDE.is_match(task)
        && CHAT.is_match(task)
}

fn select(a: &Value) -> Vec<usize> {
    static SKIP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:不要|不用|别|无需).{0,5}(?:加载|用|调用|排查|审查|分析|诊断)|(?:解释|说明|介绍).{0,8}(?:文件名|名称|技能名)|(?:只|仅)(?:需|要)?(?:回答|概述|说明)|(?-u:\b)(?:do not|don't) (?:load|use)(?-u:\b)").unwrap()
    });
    static SELF: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?:你|负责人)(?:本人|亲自|自己).{0,8}(?:执行|完成|分析|审查|做|开发)").unwrap()
    });
    static DELEGATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\[Department routing\]|(?:安排|指派|转交|派给|分派|分配|交给|分给|委托|找|让|由).{0,32}(?:助理|专员|工程师|同事|组员|小组|团队|部门|负责|处理|执行|@)|(?:请|让).{0,18}(?:助理|工程师).{0,15}(?:处理|执行|核实)|(?-u:\b)(?:delegate|assign|hand off) (?:this|the task|to)(?-u:\b)").unwrap()
    });
    static ASSIGN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("安排|转派|交给|指派|分派|派给").unwrap());
    static AT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"@\S+").unwrap());
    static REPLY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("怎么(?:回|接)|回复|回她|回他|关系|暧昧|相亲|看看|建议|话术|聊天分析").unwrap()
    });
    let task = &text(&a["text"]).to_lowercase();
    if task.trim().is_empty()
        || on(&a["router"])
        || SKIP.is_match(task)
        || (on(&a["hasReports"])
            && !SELF.is_match(task)
            && (DELEGATE.is_match(task) || AT.is_match(task) && ASSIGN.is_match(task)))
    {
        return vec![];
    }
    let mut explicit = vec![];
    let mut automatic = vec![];
    let chat = contact(a);
    for (i, skill) in list(&a["skills"]).iter().enumerate() {
        if !on(&skill["enabled"]) || !on(&skill["runtime"]) {
            continue;
        }
        let name = text(&skill["name"]);
        let key = canonical(name);
        if named(task, key)
            || (key != name && named(task, name))
            || named(task, text(&skill["runtime"]))
        {
            explicit.push(i)
        } else if (chat
            && (name == "tracememo-reader" || name == "goutoujunshi" && REPLY.is_match(task)))
            || CUES.get(key).is_some_and(|r| r.is_match(task))
        {
            automatic.push(i)
        }
    }
    explicit.into_iter().chain(automatic).take(2).collect()
}
fn version(s: &str) -> Option<[u64; 3]> {
    let mut parts = s.split('.');
    let mut triple = [0; 3];
    for n in &mut triple {
        let part = parts.next()?;
        if (part.starts_with('0') && part.len() > 1) || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *n = part.parse().ok()?;
    }
    parts.next().is_none().then_some(triple)
}

fn valid_skill_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

// Paths are joined and checked against realpath by the OS-specific adapter.
// Return only relative, validated components from this policy.
fn location(a: &Value) -> Result<Value, String> {
    let name = text(&a["name"]);
    if !valid_skill_name(name) {
        return Err("Invalid skill identifier".into());
    }
    let dirs = list(&a["dirs"]);
    Ok(match name {
        "impeccable" => json!({"root":"codex","path":[name]}),
        "python-pro" => {
            let candidates: Vec<_> = dirs
                .iter()
                .map(text)
                .filter(|n| {
                    n.strip_prefix("python-pro-").is_some_and(|id| {
                        !id.is_empty()
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    })
                })
                .collect();
            match candidates.as_slice() {
                [dir] => json!({"root":"custom","path":[dir]}),
                _ => json!({"root":"custom"}),
            }
        }
        "verification-before-completion" => {
            if let Some(value) = dirs
                .iter()
                .map(text)
                .filter(|v| version(v).is_some())
                .max_by_key(|v| version(v))
            {
                json!({"root":"superpowers","path":[value,"skills",name]})
            } else {
                json!({"root":"superpowers"})
            }
        }
        key if key.starts_with("project-") && a["project"] == true => {
            json!({"root":"project","path":[key]})
        }
        _ => {
            json!({"root":"agents","path":[if name=="vercel-react-best-practices" {"react-best-practices"}else{name}]})
        }
    })
}

fn upgrades(a: &Value) -> Value {
    let Some(saved) = version(text(&a["version"])) else {
        return Value::Null;
    };
    if !valid_skill_name(text(&a["name"])) {
        return Value::Null;
    }
    let mut choices: Vec<_> = list(&a["dirs"])
        .iter()
        .filter_map(|v| {
            let candidate = version(text(v))?;
            (candidate[0] == saved[0] && candidate > saved).then_some((candidate, v))
        })
        .collect();
    choices.sort_unstable_by_key(|(candidate, _)| std::cmp::Reverse(*candidate));
    json!(choices.iter().map(|(_, dir)| dir).collect::<Vec<_>>())
}

fn development(a: &Value) -> Value {
    let installed: HashSet<_> = list(&a["installed"]).iter().map(text).collect();
    let local = list(&a["local"]);
    let disabled = list(&a["disabled"]);
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    for item in list(&a["requested"]).iter().chain(disabled) {
        let name = text(item);
        if !seen.insert(name) {
            continue;
        }
        let key = canonical(name);
        let enabled = !disabled.contains(item);
        let source = if installed.contains(name) { name } else { key };
        if installed.contains(source) {
            rows.push(json!({"name":name,"installed":source,"enabled":enabled}));
        } else if let Some(i) = local.iter().position(|v| canonical(text(v)) == key) {
            rows.push(json!({"name":name,"local":i,"enabled":enabled}));
        }
    }
    json!(rows)
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "development" => development(a),
        "location" => return location(a),
        "upgrades" => upgrades(a),
        "defaults" => defaults(a),
        "canonical" => json!(canonical(text(a))),
        "contact" => json!(contact(a)),
        "select" => json!(select(a)),
        _ => return Err("Unknown skill operation".into()),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn linked_cache_never_crosses_major_or_selects_unsafe_components() {
        let a = json!({"name":"test","version":"2.0.1","dirs":["../2.1.0","3.0.0","2.4.0","2.12.1","2.0.1","2.09.0"]});
        assert_eq!(upgrades(&a), json!(["2.12.1", "2.4.0"]));
        assert!(location(&json!({"name":"../unsafe"})).is_err());
    }
    #[test]
    fn explicit_priority_and_legacy_alias() {
        let mut a = json!({"skills":[{"enabled":true,"name":"scm-release","runtime":"scm-release"},{"enabled":true,"name":"code-review","runtime":"code-review"}],"text":"使用 code-review 检查项目发布"});
        assert_eq!(select(&a), vec![1, 0]);
        a["text"] = json!("不要使用 code-review");
        assert!(select(&a).is_empty());
        assert!(CUES.len() > 10);
    }

    #[test]
    fn development_matches_installed_before_local_and_preserves_opt_out() {
        let a = json!({"requested":["scm-qa","scm-code","missing"],"disabled":["scm-code","extra"],"installed":["project-qa","extra"],"local":["project-code","project-qa"]});
        assert_eq!(
            development(&a),
            json!([{"name":"scm-qa","installed":"project-qa","enabled":true},{"name":"scm-code","local":0,"enabled":false},{"name":"extra","installed":"extra","enabled":false}])
        );
    }
}
