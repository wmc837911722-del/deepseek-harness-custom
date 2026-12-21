use super::{list, on, text, ticket_id, units};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::LazyLock;

fn field(v: &Value, limit: usize) -> Option<&str> {
    let s = v.as_str()?;
    (units(s) <= limit && !s.contains('\0') && !s.trim().is_empty()).then(|| s.trim())
}
fn drive_path(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && s.as_bytes().get(1) == Some(&b':')
        && matches!(s.as_bytes().get(2), Some(b'/' | b'\\'))
}

// The same Wasm is shipped on both platforms. Resolve Windows components
// independently of the build host. Preserve distinct drive and share roots.
fn directory(v: &Value) -> Option<String> {
    let raw = field(v, 4096)?;
    if raw.contains(['\n', '\r']) {
        return None;
    }
    let drive = drive_path(raw);
    let share = raw.starts_with(r"\\") || raw.starts_with("//");
    let windows = drive || share;
    let s = if windows {
        raw.replace('\\', "/")
    } else {
        raw.to_owned()
    };
    let valid = |name: &str| {
        !name.is_empty()
            && !name.ends_with([' ', '.'])
            && !name.contains([':', '?', '*', '"', '<', '>', '|'])
            && !name.chars().any(char::is_control)
    };
    let (root, rest) = if drive {
        (s[..3].to_ascii_uppercase(), &s[3..])
    } else if share {
        let mut unc = s[2..].splitn(3, '/');
        let host = unc.next()?;
        let volume = unc.next()?;
        if !valid(host) || !valid(volume) {
            return None;
        }
        (format!("//{host}/{volume}/"), unc.next().unwrap_or(""))
    } else {
        ("/".to_owned(), s.strip_prefix('/')?)
    };
    let mut parts = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other if !windows || valid(other) => parts.push(other),
            _ => return None,
        }
    }
    Some(format!("{root}{}", parts.join("/")))
}

fn contains(source: &str, path: &str) -> bool {
    !source.is_empty()
        && source.starts_with("//") == path.starts_with("//")
        && (path == source
            || path
                .strip_prefix(source)
                .is_some_and(|suffix| source.ends_with('/') || suffix.starts_with('/')))
}

fn normalize(input: &Value) -> Option<Value> {
    let phase = text(&input["phase"]);
    if !matches!(phase, "coordinate" | "reproduce" | "diagnose") {
        return None;
    }
    let mut result = json!({"phase":phase});
    if let Some(dir) = input.get("sourceDir") {
        result["sourceDir"] = json!(directory(dir)?)
    }
    if let Some(entry) = input.get("entrypoint") {
        result["entrypoint"] = json!(field(entry, 1000).filter(|s| !s.contains(['\n', '\r']))?);
    }
    if let Some(ticket) = input.get("evidenceTicket") {
        if !ticket_id(ticket) {
            return None;
        }
        result["evidenceTicket"] = ticket.clone()
    }
    Some(result)
}
fn evidence(input: &Value) -> Option<Value> {
    let reference = field(&input["reference"], 1000)?;
    let observed = field(&input["observed"], 4000)?;
    let expected = field(&input["expected"], 4000)?;
    if observed == expected {
        return None;
    }
    let mut result = json!({ "reference":reference,"observed":observed,"expected":expected });
    if let Some(id) = field(&input["execution"], 160) {
        result["execution"] = json!(id)
    }
    Some(result)
}
fn architect(bot: &Value) -> bool {
    static HANDLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            "(?i)^@?(?:archit|architect|(?:software|system|solutions?)-architect)(?:-[a-z0-9]+)*$",
        )
        .unwrap()
    });
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)架构师|(?-u:\b)architect(?-u:\b)").unwrap());
    HANDLE.is_match(text(&bot["handle"]).trim()) || NAME.is_match(text(&bot["name"]))
}
fn citation(reference: &str, filename: &str) -> Option<usize> {
    let normalized;
    let reference = if drive_path(filename) || filename.starts_with("//") {
        normalized = reference.replace('\\', "/");
        normalized.as_str()
    } else {
        reference
    };
    let lower_drive;
    let (prefix, suffix) = if drive_path(filename) && !reference.contains(filename) {
        lower_drive = format!("{}{}", filename[..1].to_ascii_lowercase(), &filename[1..]);
        reference.split_once(&lower_drive)?
    } else {
        reference.split_once(filename)?
    };
    if prefix
        .chars()
        .next_back()
        .is_some_and(|c| !c.is_whitespace() && !"\"'\x60(<".contains(c))
    {
        return None;
    }
    let unquoted = suffix.strip_prefix(['"', '\'', '\x60']).unwrap_or(suffix);
    if let Some(line) = unquoted
        .strip_prefix(':')
        .or_else(|| unquoted.strip_prefix("#L"))
    {
        let digits = line.bytes().take_while(u8::is_ascii_digit).count();
        if (1..=9).contains(&digits) && !line.starts_with('0') {
            return line[..digits].parse().ok();
        }
    }
    (suffix.is_empty()
        || suffix.starts_with(|c: char| c.is_whitespace() || "\"'\x60)>，。".contains(c)))
    .then_some(0)
}
fn shows_citation(value: &str, filename: &str, line: usize) -> bool {
    let Some(read) = value.strip_prefix("<path>") else {
        return true;
    };
    let Some((path, rest)) = read.split_once("</path>\n<type>file</type>\n<content>\n") else {
        return false;
    };
    if line == 0 || directory(&json!(path)).as_deref() != Some(filename) {
        return false;
    }
    let prefix = format!("{line}: ");
    rest.strip_suffix("\n</content>").is_some_and(|s| {
        s.lines().any(|l| {
            l.strip_prefix(&prefix)
                .is_some_and(|content| !content.trim().is_empty())
        })
    })
}

fn timestamp(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}
fn execution(a: &Value) -> Option<Value> {
    static EMPTY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)^(?:no (?:such|matching|content|results)|(?:the )?file (?:is empty|not found)|not found)").unwrap()
    });
    let ticket = &a["ticket"];
    let scope = normalize(&ticket["investigation"])?;
    if scope["phase"] == "coordinate" {
        return None;
    }
    let since = timestamp(&ticket["startedAt"]).max(timestamp(&ticket["investigationAttemptAt"]));
    let mut calls = HashMap::new();
    let mut last = None;
    for event in list(&a["events"]) {
        if !event["time"].as_f64().is_some_and(|t| t >= since) {
            continue;
        }
        let data = &event["data"];
        match text(&event["type"]) {
            "tool/call" => {
                let id = text(&data["callId"]);
                if id.is_empty() {
                    continue;
                }
                let raw = &data["arguments"];
                let parsed;
                let args = if let Some(s) = raw.as_str() {
                    if units(s) > 65536 {
                        continue;
                    }
                    parsed = if s.is_empty() {
                        json!({})
                    } else {
                        serde_json::from_str(s).unwrap_or_default()
                    };
                    &parsed
                } else {
                    raw
                };
                if !args.is_object() {
                    continue;
                }
                let name = text(&data["name"]);
                if scope["phase"] == "reproduce" {
                    let Some(entry) = scope["entrypoint"].as_str() else {
                        continue;
                    };
                    if name == entry
                        || (matches!(name, "bash" | "pwsh")
                            && text(&args["command"]).trim() == entry)
                        || (args["url"] == entry
                            && ["read", "fetch", "get", "snapshot"]
                                .iter()
                                .any(|word| name.to_lowercase().contains(word)))
                    {
                        calls.insert(id, (String::new(), 0));
                    }
                } else if name == "read" {
                    let path = if args["path"].is_null() {
                        &args["file_path"]
                    } else {
                        &args["path"]
                    };
                    let Some(filename) = directory(path) else {
                        continue;
                    };
                    if !contains(text(&scope["sourceDir"]), &filename) {
                        continue;
                    }
                    if let Some(line) = citation(text(&a["reference"]), &filename) {
                        calls.insert(id, (filename, line));
                    }
                }
            }
            "tool/result" => {
                let result = &data["message"];
                if result["isError"] != false {
                    continue;
                }
                let id = text(&result["toolCallId"]);
                let Some((filename, line)) = calls.get(id) else {
                    continue;
                };
                let body = list(&result["content"])
                    .iter()
                    .filter(|b| b["type"] == "text")
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let body = body.trim();
                if body.is_empty()
                    || EMPTY.is_match(body)
                    || (scope["phase"] == "diagnose" && !shows_citation(body, filename, *line))
                {
                    continue;
                }
                last = Some(json!(id));
            }
            _ => {}
        }
    }
    last
}

fn conflict(a: &Value, b: &Value) -> bool {
    ["sourceDir", "entrypoint"]
        .iter()
        .any(|k| on(&a[k]) && on(&b[k]) && a[k] != b[k])
}

fn completed(child: &Value, parent: &Value, assignment: &Value, phase: &str) -> Option<Value> {
    let requester = &child["requester"];
    let ended = &child["ended"];
    if !ticket_id(&child["id"])
        || child["id"] == parent["id"]
        || !on(&child["botId"])
        || child["parentId"] != parent["id"]
        || requester["kind"] != "session"
        || requester["ticketId"] != parent["id"]
        || requester["botId"] != parent["botId"]
        || ended["by"] != "worker"
        || ended["outcome"] != "done"
    {
        return None;
    }
    let task = normalize(&child["investigation"])?;
    let last = list(&child["reports"]).last()?;
    let since = timestamp(&parent["lastHumanAt"]).max(timestamp(&parent["lastRequesterAt"]));
    (task["phase"] == phase
        && on(&task["sourceDir"])
        && on(&task["entrypoint"])
        && !conflict(&task, assignment)
        && last["status"] == "done"
        && timestamp(&last["at"]) >= since
        && on(&evidence(&last["evidence"])?["execution"]))
    .then_some(task)
}
fn assignment(a: &Value) -> Result<Value, String> {
    let parent = &a["parent"];
    let input = &a["input"];
    let target = &a["target"];
    let dev = target["team"] == "dev" && target["role"] != "primary";
    let current = normalize(&parent["investigation"]);
    if parent["investigation"].is_null() && input.is_null() {
        return Ok(Value::Null);
    }
    if !parent["investigation"].is_null() && current.is_none() {
        return Err("父任务的研发调查信息无效。".into());
    }
    let ended = on(&parent["ended"]) || on(&parent["archivedAt"]);
    if current.is_some() && input.is_null() && !dev && !ended {
        return Ok(Value::Null);
    }
    if current
        .as_ref()
        .is_some_and(|c| c["phase"] != "coordinate" || ended)
    {
        return Err("只有进行中的协调任务可以派发研发调查子任务。".into());
    }
    let mut requested = normalize(input).ok_or("研发调查需要明确、有效的任务阶段。")?;
    let project = directory(&a["projectDir"]);
    if on(&a["projectDir"]) && project.is_none() {
        return Err("请核对工单绑定项目的绝对路径。".into());
    }
    if let (Some(dir), Some(path)) = (project.as_deref(), requested["sourceDir"].as_str()) {
        if !contains(dir, path) {
            return Err("源码目录须位于工单绑定的项目内。".into());
        }
    }
    let Some(current) = current else {
        if on(parent) || requested["phase"] != "coordinate" || !dev || target["lead"] != true {
            return Err("研发调查须作为独立任务交给研发负责人协调。".into());
        }
        if let Some(obj) = requested.as_object_mut() {
            obj.remove("evidenceTicket");
            if let Some(dir) = project {
                obj.entry("sourceDir").or_insert(json!(dir));
            }
        }
        return Ok(requested);
    };
    if requested["phase"] == "coordinate" || !dev {
        return Err("协调任务只能把复现或诊断派给研发部门成员。".into());
    }
    if conflict(&current, &requested) {
        return Err("子任务必须沿用协调任务的源码目录和复现入口。".into());
    }
    if requested["phase"] == "reproduce" {
        if architect(target) {
            return Err("请交由测试或开发人员复现，架构师负责后续诊断。".into());
        }
        let source = current["sourceDir"]
            .as_str()
            .or(requested["sourceDir"].as_str())
            .or(project.as_deref());
        let entry = current["entrypoint"]
            .as_str()
            .or(requested["entrypoint"].as_str());
        if source.is_none() || entry.is_none() {
            return Ok(json!({"missingScope":"请补充实际源码目录和明确的只读复现入口。"}));
        }
        return Ok(json!({"phase":"reproduce","sourceDir":source,"entrypoint":entry}));
    }
    if !architect(target) {
        return Err("诊断任务需要交给研发架构师。".into());
    }
    for child in list(&a["children"]).iter().rev() {
        if let Some(proof) =
            completed(child, parent, &current, "reproduce").filter(|p| !conflict(p, &requested))
        {
            return Ok(
                json!({"phase":"diagnose","sourceDir":proof["sourceDir"],"entrypoint":proof["entrypoint"],"evidenceTicket":child["id"]}),
            );
        }
    }
    Err("请先完成同一协调任务下的复现，并提交对应证据再派发诊断。".into())
}
fn report(a: &Value) -> Value {
    let ticket = &a["ticket"];
    let status = &a["status"];
    let mut result = json!({"status":status});
    let Some(scope) = normalize(&ticket["investigation"]) else {
        return result;
    };
    if status == "progress" {
        return result;
    }
    let waiting = |msg: &str| json!({"status":"question","awaitingEvidence":true,"reason":msg});
    if status != "done" {
        return waiting("调查仍需补齐证据或确认缺失信息。");
    }
    let proof = evidence(&a["evidence"]);
    if scope["phase"] == "coordinate" {
        let children = list(&a["children"]);
        let reproductions: HashMap<_, _> = children
            .iter()
            .filter_map(|c| {
                completed(c, ticket, &scope, "reproduce").map(|task| (text(&c["id"]), task))
            })
            .collect();
        if !children
            .iter()
            .filter_map(|c| completed(c, ticket, &scope, "diagnose"))
            .any(|diag| {
                reproductions
                    .get(text(&diag["evidenceTicket"]))
                    .is_some_and(|rep| !conflict(&diag, rep))
            })
        {
            return waiting("仍需要同一任务下有证据的复现，以及引用该复现证据的诊断。");
        }
    } else if !proof.as_ref().is_some_and(|p| on(&p["execution"]))
        || !on(&scope["sourceDir"])
        || !on(&scope["entrypoint"])
        || (scope["phase"] == "diagnose"
            && (!on(&scope["evidenceTicket"]) || scope["evidenceTicket"] == ticket["id"]))
    {
        return waiting("完成调查需要实际工具结果、可核查的证据位置、实际结果和预期结果。诊断还需关联已完成的复现。");
    }
    if let Some(proof) = proof {
        result["evidence"] = proof
    }
    result
}
pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "normalize" => normalize(a).unwrap_or_default(),
        "evidence" => evidence(a).unwrap_or_default(),
        "execution" => execution(a).unwrap_or_default(),
        "assign" => return assignment(a),
        "report" => report(a),
        _ => return Err("Unknown investigation operation".into()),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_source_paths_keep_drive_and_share_scope() {
        assert_eq!(
            directory(&json!(r"c:\src\.\foo\..\app")).unwrap(),
            "C:/src/app"
        );
        assert_eq!(
            directory(&json!(r"\\server\project\repo\..\..\a")).unwrap(),
            "//server/project/a"
        );
        assert!(directory(&json!(r"C:relative")).is_none());
        assert!(directory(&json!(r"\\?\C:\source")).is_none());
        assert!(!contains("/", "//server/project/file"));
        assert!(!contains("C:/repo", "C:/repo-copy/f"));
        assert!(!contains("C:/repo", "D:/repo/f"));
        assert!(contains("C:/", "C:/repo/f"));
        assert_eq!(
            citation(r"see c:\repo\file.rs:42", "C:/repo/file.rs"),
            Some(42)
        );
    }
    #[test]
    fn path_components_and_proof() {
        assert!(!contains("/src", "/src-other/app"));
        assert_eq!(directory(&json!("/src/./a/../../tmp/")).unwrap(), "/tmp");
        assert_eq!(citation("see /src/mod.rs#L123", "/src/mod.rs"), Some(123));
        assert_eq!(citation("/tmp/src/mod.rs:1", "/src/mod.rs"), None);
        assert!(!shows_citation(
            "<path>/src/mod.rs</path>\n<type>file</type>\n<content>\n2: hi\n</content>",
            "/src/mod.rs",
            1
        ));
    }
}
