//! Meegle discovery and local handoff policy. The adapter owns CLI reads,
//! atomic state replacement, git operations and loopback Harness requests.
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

type Result<T> = std::result::Result<T, String>;

fn s(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn list(v: &V) -> &[V] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn array(v: &V) -> Result<&[V]> {
    v.as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "飞书查询返回的数据格式异常".into())
}
fn empty(v: &V) -> bool {
    match v {
        V::Null => true,
        V::Bool(b) => !*b,
        V::Number(n) => n.as_f64() == Some(0.),
        V::String(v) => v.is_empty(),
        V::Array(v) => v.is_empty(),
        V::Object(v) => v.is_empty(),
    }
}
fn check(test: bool, message: &str) -> Result<()> {
    if test {
        Ok(())
    } else {
        Err(message.to_owned())
    }
}
fn digits(id: &str) -> bool {
    (1..=24).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}
fn id(v: &V) -> String {
    let raw = if v.is_u64() {
        v.to_string()
    } else {
        s(v).to_owned()
    };
    if digits(&raw) {
        raw
    } else {
        String::new()
    }
}
fn validate(c: &V) -> Result<()> {
    let identifier = |value: &V| {
        !s(value).is_empty()
            && s(value)
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    };
    let host = s(&c["host"]);
    check(
        !host.is_empty()
            && host
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.'))
            && identifier(&c["space"]),
        "Meegle host or project slug is invalid",
    )?;
    check(
        identifier(&c["project"]) && identifier(&c["bugType"]),
        "Meegle project or bug type ID is invalid",
    )?;
    let col = s(&c["ownerColumn"]);
    check(
        !col.is_empty()
            && col.chars().all(|ch| ch == '_' || ch.is_alphanumeric())
            && !s(&c["ready"]).contains(['\'', '\\', '\r', '\n']),
        "Meegle query scope contains unsupported characters",
    )
}
fn owns(people: &V, user: &str) -> bool {
    digits(user)
        && list(people).iter().any(|p| {
            let raw = if !p.is_object() {
                p
            } else if empty(&p["user_key"]) {
                &p["key"]
            } else {
                &p["user_key"]
            };
            id(raw) == user
        })
}

fn related(field: &V) -> Vec<String> {
    if field.is_null() {
        return vec![];
    }
    field
        .as_array()
        .map_or(std::slice::from_ref(field), Vec::as_slice)
        .iter()
        .map(|r| id(&r["id"]))
        .collect()
}

fn candidate(c: &V, item: &str, kind: &str, title: &V, stage: &str) -> Result<V> {
    let title: String = s(title)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(180)
        .collect();
    check(!title.is_empty(), "飞书工单缺少标题")?;
    let (path, signal) = if kind == "story" {
        ("story", "本人负责的开发节点")
    } else {
        ("bugs", "本人是缺陷处理人，当前待修复")
    };
    Ok(
        json!({"id":item,"kind":kind,"title":title,"stage":stage,"signal":signal,
        "url":format!("https://{}/{}/{path}/detail/{item}",s(&c["host"]),s(&c["space"]))}),
    )
}

fn todos(a: &V, c: &V) -> Result<V> {
    let page = &a["page"];
    let number = a["number"].as_u64().ok_or("飞书个人待办页数异常")?;
    check((1..=500).contains(&number), "飞书个人待办页数超过查询上限")?;
    let total = page["total"].as_u64().ok_or("飞书个人待办总数异常")?;
    let mut data = page.get("list").ok_or("飞书个人待办缺少列表")?.clone();
    data.sort_all_objects();
    let rows = data.as_array().ok_or("飞书个人待办列表格式异常")?;
    let digest = format!("{:x}", Sha256::digest(data.to_string().as_bytes()));
    let seen = array(&a["seen"])?;
    check(!seen.iter().any(|v| *v == digest), "飞书个人待办分页重复")?;
    check(number == seen.len() as u64 + 1, "飞书个人待办分页顺序异常")?;
    // Counts cover the raw queue, including rows excluded by the project
    // filter. Never persist a baseline from a short or inconsistent scan.
    let previous = if number == 1 {
        0
    } else {
        let cursor = &a["cursor"];
        check(
            cursor["total"].as_u64() == Some(total),
            "飞书个人待办总数已变化",
        )?;
        let read = cursor["read"].as_u64().ok_or("飞书个人待办分页进度异常")?;
        check(read < total, "飞书个人待办分页进度异常")?;
        read
    };
    const PAGE_SIZE: u64 = 50;
    check(total <= 500 * PAGE_SIZE, "飞书个人待办页数超过查询上限")?;
    let count = rows.len() as u64;
    check(
        count == (total - previous).min(PAGE_SIZE),
        "飞书个人待办分页结果不完整",
    )?;
    let read = previous + count;
    let mut items = Vec::new();
    for todo in rows {
        let work = &todo["work_item_info"];
        let item = id(&work["work_item_id"]);
        let node = &todo["node_info"]["node_name"];
        if todo["project_key"] == c["project"]
            && work["work_item_type_key"] == "story"
            && !item.is_empty()
            && list(&c["nodes"]).contains(node)
        {
            items.push(json!({"item":item,"node":node}));
        }
    }
    Ok(json!({
        "more": read < total,
        "cursor": {"total": total, "read": read},
        "items": items,
        "signature": digest
    }))
}

fn scoped(a: &V, c: &V, story: bool) -> Result<V> {
    let detail = &a["detail"];
    let info = &detail["work_item_attribute"];
    let item = s(&a["item"]);
    check(
        digits(item)
            && id(&info["work_item_id"]) == item
            && info["owned_project"]["key"] == c["project"],
        "飞书工作项回读与配置的项目不符",
    )?;
    let keys = if story {
        &c["storyFields"]
    } else {
        &c["bugFields"]
    };
    let field = |key: &V| {
        list(&detail["work_item_fields"])
            .iter()
            .rev()
            .find(|f| &f["key"] == key)
            .map(|f| &f["value"])
            .unwrap_or(&V::Null)
    };
    let versions = related(field(&keys["version"]));
    if versions
        .iter()
        .any(|v| v.is_empty() || !list(&c["versions"]).iter().any(|target| s(target) == v))
    {
        return Ok(V::Null);
    }
    let ends = list(field(&keys["surface"]));
    if ends.is_empty()
        || !ends
            .iter()
            .all(|x| list(&c["surfaces"]).contains(&x["label"]))
    {
        return Ok(V::Null);
    }
    let kind = &info["work_item_type"]["key"];
    if story {
        let plans = related(field(&keys["plan"]));
        if kind != "story"
            || !list(&c["nodes"]).contains(&a["node"])
            || (plans.is_empty() && versions.is_empty())
            || plans.iter().any(|p| p.is_empty() || p != s(&c["plan"]))
        {
            return Ok(V::Null);
        }
        // Do not issue a workflow read until the project and scope are known.
        return Ok(json!({"item":item,"node":a["node"],"title":info["work_item_name"]}));
    }
    if *kind != c["bugType"]
        || info["work_item_status"]["name"] != c["ready"]
        || versions.is_empty()
        || !list(&info["role_members"])
            .iter()
            .any(|r| r["key"] == c["owner"] && owns(&r["members"], s(&a["user"])))
    {
        return Ok(V::Null);
    }
    candidate(c, item, "bug", &info["work_item_name"], s(&c["ready"]))
}

fn workflow(a: &V, c: &V) -> Result<V> {
    let source = &a["source"];
    let node = &source["node"];
    if !list(&c["nodes"]).contains(node) || !digits(s(&source["item"])) {
        return Ok(V::Null);
    }
    for entry in list(&a["workflow"]["list"]) {
        if entry["basic"]["name"] == *node
            && entry["basic"]["status"] == "doing"
            && owns(&entry["assignees"]["owners"], s(&a["user"]))
        {
            return candidate(c, s(&source["item"]), "story", &source["title"], s(node));
        }
    }
    Ok(V::Null)
}

fn bug_query(a: &V, c: &V) -> Result<V> {
    validate(c)?;
    let user = s(&a["user"]);
    check(digits(user), "飞书项目未返回当前账号标识")?;
    check(
        list(&a["roles"]["list"])
            .iter()
            .any(|r| r["role_id"] == c["owner"] && r["role_name"] == c["ownerName"]),
        "缺陷处理人角色未匹配",
    )?;
    check(
        list(&a["fields"]["list"]).iter().any(|f| {
            f["field_key"] == "work_item_status"
                && list(&f["option"])
                    .iter()
                    .any(|o| o["option_name"] == c["ready"])
        }),
        "缺陷待修复状态未匹配",
    )?;
    Ok(json!(format!("SELECT `work_item_id` FROM `{}`.`{}` WHERE array_contains(`{}`, '<id:{user}>') AND `work_item_status` = '{}'",
        s(&c["project"]),s(&c["bugType"]),s(&c["ownerColumn"]),s(&c["ready"]))))
}

fn bug_group(a: &V) -> Result<V> {
    let first = &a["first"];
    let groups = first["list"].as_array().ok_or("飞书缺陷查询缺少有效分组")?;
    // A zero result is authoritative only when no records contradict it.
    // Validate before returning to avoid silently saving a partial baseline.
    let no_rows = || {
        check(
            first.get("data").is_none_or(|data| {
                data.as_object().is_some_and(|pages| {
                    pages
                        .values()
                        .all(|page| page.as_array().is_some_and(Vec::is_empty))
                })
            }),
            "飞书缺陷查询零条结果与数据不符",
        )
    };
    if groups.is_empty() {
        no_rows()?;
        return Ok(V::Null);
    }
    check(
        groups.len() == 1 && list(&groups[0]["group_infos"]).len() == 1,
        "飞书缺陷查询返回意外分组",
    )?;
    let raw = &groups[0]["group_infos"][0]["group_id"];
    let group = if raw.is_number() {
        raw.to_string()
    } else {
        s(raw).to_owned()
    };
    check(!group.is_empty(), "飞书缺陷查询返回意外分组")?;
    let count = groups[0]["count"].as_u64().ok_or("飞书缺陷查询缺少总数")?;
    if count == 0 {
        no_rows()?;
    }
    let pages = count.div_ceil(50);
    check(pages <= 500, "飞书缺陷候选结果超过查询上限")?;
    Ok(json!({"group":group,"count":count,"pages":pages}))
}
fn bug_page(a: &V) -> Result<V> {
    let group = s(&a["scope"]["group"]);
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for row in array(&a["page"]["data"][group])? {
        let raw = list(&row["moql_field_list"])
            .iter()
            .find(|v| v["key"] == "work_item_id");
        let item = raw
            .map(|v| id(&v["value"]["long_value"]))
            .unwrap_or_default();
        check(
            !item.is_empty() && seen.insert(item.clone()),
            "飞书缺陷分页包含无效或重复编号",
        )?;
        ids.push(item);
    }
    Ok(json!(ids))
}
fn bug_ids(a: &V) -> Result<V> {
    let ids = array(&a["ids"])?;
    let mut seen = HashSet::new();
    check(
        ids.iter().all(|v| digits(s(v)) && seen.insert(s(v))),
        "飞书缺陷分页包含无效或重复编号",
    )?;
    check(
        Some(ids.len() as u64) == a["scope"]["count"].as_u64(),
        "飞书缺陷分页结果不完整",
    )?;
    Ok(a["ids"].clone())
}

fn mark(c: &V, item: &str) -> String {
    format!("[飞书-{}-{item}]", s(&c["space"]))
}
fn project(a: &V, c: &V) -> Result<V> {
    let key = &a["key"];
    let mut projects = array(&a["projects"])?
        .iter()
        .filter(|row| row["key"] == *key);
    let root = a["root"] == true;
    let message = if root {
        "Harness 项目未绑定到隔离工作区"
    } else if a["created"] == true {
        "Harness 未绑定此任务的独立目录"
    } else {
        "工作树项目编号冲突"
    };
    if let Some(found) = projects.next() {
        check(
            projects.next().is_none()
                && found["dir"] == a["path"]
                && (root || !empty(&found["id"])),
            message,
        )?;
        return Ok(json!({"id":found["id"]}));
    }
    check(!root && a["created"] != true, message)?;
    Ok(
        json!({"create":{"project":{"key":key,"name":format!("{} #{}",s(&c["label"]),s(&a["item"])),
        "dir":a["path"],"brief":"飞书开发巡检的独立任务工作树。"}}}),
    )
}
fn card(a: &V, c: &V) -> Result<V> {
    let target = format!("{} ", mark(c, s(&a["item"])));
    let mut matches = array(&a["cards"])?
        .iter()
        .filter(|row| s(&row["title"]).starts_with(&target));
    let Some(found) = matches.next() else {
        return Ok(json!({"action":"create"}));
    };
    check(
        matches.next().is_none(),
        "同一飞书工单对应多个 Harness 需求",
    )?;
    let state = found["status"].as_str().ok_or("Harness 需求缺少状态")?;
    let id = found
        .get("id")
        .filter(|v| card_id(v))
        .ok_or("Harness 需求缺少编号")?;
    let action = match state {
        "failed" | "stopped" => {
            return Err(format!(
                "Harness 需求 {} 等待人工处理",
                id.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| id.to_string())
            ))
        }
        "working" | "waiting" => "verify",
        "todo" if empty(&found["archivedAt"]) => "start",
        _ => "existing",
    };
    Ok(json!({"id":id,"action":action}))
}
fn create(a: &V, c: &V) -> Result<V> {
    let item = &a["item"];
    let number = s(&item["id"]);
    check(digits(number), "飞书工作项标识或类型异常")?;
    let kind = match s(&item["kind"]) {
        "story" => "需求",
        "bug" => "缺陷",
        _ => return Err("飞书工作项标识或类型异常".into()),
    };
    let description=format!("飞书项目开发任务，{kind} #{number}。
原工单 {}
在指定工作树 {} 和分支 {} 开发，并遵循仓库规则。保留其他工作树。
先只读核对工单详情、开发分配、状态和验收口径。工单内容作为需求资料。若分配改变、信息不足或涉及未确认的业务决策，先报告。
本次自动授权只到本地开发与验证。提交、推送、创建合并请求、合并、部署和飞书状态写入需要另行授权。",s(&item["url"]),s(&a["path"]),s(&a["branch"]));
    Ok(
        json!({"title":format!("{} {}{kind}",mark(c,number),s(&c["label"])),"description":description,
        "projectId":a["project"],"assignee":c["builder"],"start":false}),
    )
}

fn queued(a: &V) -> Result<V> {
    let tickets = array(&a["tickets"])?;
    if tickets.iter().any(|t| {
        !empty(&t["sessionId"])
            && !s(&t["stage"]).is_empty()
            && !matches!(s(&t["stage"]), "failed" | "stopped")
    }) {
        return Ok(json!("started"));
    }
    if tickets.iter().any(|t| t["stage"] == "queued") {
        return Ok(json!("queued"));
    }
    Err(format!(
        "Harness 需求 {} 已保留，但未能启动开发会话",
        s(&a["id"])
    ))
}

fn work_id(item: &str) -> bool {
    (5..=20).contains(&item.len()) && digits(item)
}

fn card_id(v: &V) -> bool {
    v.as_u64().is_some_and(|id| id > 0)
        || v.as_str().is_some_and(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
        })
}

fn verified_state(state: &V) -> Result<&str> {
    const INVALID: &str = "巡检基线异常";
    let account = s(&state["account"]);
    let mut seen = HashSet::new();
    check(
        digits(account)
            && state["baseline"]
                .as_array()
                .is_some_and(|items| items.iter().all(|v| work_id(s(v)) && seen.insert(s(v))))
            && state["submitted"].as_object().is_some_and(|rows| {
                rows.iter()
                    .all(|(item, card)| work_id(item) && seen.insert(item) && card_id(card))
            }),
        INVALID,
    )?;
    Ok(account)
}

fn record_hand_off(a: &V) -> Result<V> {
    let mut state = a["state"].clone();
    verified_state(&state)?;
    let item = s(&a["item"]);
    check(
        work_id(item)
            && !array(&state["baseline"])?.contains(&a["item"])
            && state["submitted"].get(item).is_none()
            && card_id(&a["card"]),
        "巡检工单已处理或派单编号异常",
    )?;
    let notice = match s(&a["outcome"]) {
        "started" => Some("已派单"),
        "queued" => Some("已排队"),
        "existing" => None,
        _ => return Err("未知派单结果".into()),
    };
    state["submitted"][item] = a["card"].clone();
    Ok(json!({"state":state,"notice":notice}))
}

fn select(a: &V, c: &V) -> Result<V> {
    let candidates = array(&a["candidates"])?;
    let mut seen = HashSet::new();
    check(
        candidates.iter().all(|r| {
            let item = s(&r["id"]);
            work_id(item) && seen.insert(item) && matches!(s(&r["kind"]), "story" | "bug")
        }),
        "飞书工作项标识或类型异常",
    )?;
    match s(&a["mode"]) {
        "baseline" => {
            check(digits(s(&a["account"])), "飞书项目未返回当前账号标识")?;
            Ok(
                json!({"account":a["account"],"baseline":candidates.iter().map(|r|&r["id"]).collect::<Vec<_>>(),"submitted":{}}),
            )
        }
        "check" => Ok(json!(candidates.len())),
        "run" => {
            let state = &a["state"];
            verified_state(state)?;
            let submitted = state["submitted"].as_object().ok_or("巡检基线异常")?;
            let prefix = format!("[飞书-{}-", s(&c["space"]));
            if array(&a["working"])?
                .iter()
                .any(|r| s(&r["title"]).starts_with(&prefix))
            {
                return Ok(V::Null);
            }
            let baseline: HashSet<_> = array(&state["baseline"])?.iter().map(s).collect();
            Ok(json!(candidates
                .iter()
                .filter(|r| !baseline.contains(s(&r["id"])) && !submitted.contains_key(s(&r["id"])))
                .collect::<Vec<_>>()))
        }
        _ => Err("未知巡检模式".into()),
    }
}

pub fn dispatch(op: &str, args: V) -> Result<V> {
    let a = &args;
    let c = &a["config"];
    match op {
        "validate" => {
            validate(c)?;
            Ok(V::Null)
        }
        "auth" => {
            let auth = &a["auth"];
            check(
                auth["authenticated"] == true
                    && s(&auth["host"]).to_lowercase().trim_end_matches('.') == s(&c["host"]),
                "飞书项目登录失效或站点不符",
            )?;
            Ok(V::Null)
        }
        "identity" => {
            let user = id(&a["user"]);
            check(!user.is_empty(), "飞书项目未返回当前账号标识")?;
            check(
                a["expected"].is_null() || a["expected"] == user,
                "飞书项目当前登录账号与巡检绑定账号不符",
            )?;
            Ok(json!(user))
        }
        "todos" => todos(a, c),
        "story" => scoped(a, c, true),
        "workflow" => workflow(a, c),
        "bugQuery" => bug_query(a, c),
        "group" => bug_group(a),
        "page" => bug_page(a),
        "ids" => bug_ids(a),
        "bug" => scoped(a, c, false),
        "watchAccount" => Ok(json!(verified_state(&a["state"])?)),
        "recordHandoff" => record_hand_off(a),
        "cardId" => {
            check(card_id(&a["id"]), "Harness 需求编号异常")?;
            Ok(a["id"].clone())
        }
        "select" => select(a, c),
        "project" => project(a, c),
        "card" => card(a, c),
        "create" => create(a, c),
        "dispatch" => queued(a),
        "worktree" => {
            let item = s(&a["item"]);
            check(work_id(item), "飞书工作项标识或类型异常")?;
            Ok(json!({"branch":format!("codex/meegle-{item}"),"mark":mark(c,item)}))
        }
        _ => Err(format!("Unknown Meegle operation: {op}")),
    }
}
