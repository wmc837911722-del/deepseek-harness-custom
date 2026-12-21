use super::*;
fn selected(selection: &Value) -> bool {
    matches!(text(&selection["provider"]), "codex-cli" | "codex-cli-fast")
}
fn origin(events: &[Value]) -> Value {
    let previous = events
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, event)| event["type"] == "request/header")
        .nth(1);
    let initial = previous.map(|(_, e)| &e["data"]);
    let mut boundary = previous.map(|(i, _)| i);
    let mut current = initial;
    let mut switched = false;
    for (i, event) in events
        .iter()
        .enumerate()
        .skip(boundary.map_or(0, |n| n + 1))
    {
        let choice = match text(&event["type"]) {
            "model/selection" | "request/header" => &event["data"],
            _ => continue,
        };
        if !truthy(choice) {
            continue;
        }
        if current.is_some_and(|prior| truthy(prior) && !selected(prior)) && selected(choice) {
            switched = true;
            if event["type"] == "model/selection" {
                boundary = Some(i);
            }
        }
        current = Some(choice);
    }
    if initial.is_some_and(selected) && !switched {
        return json!({"legacy":true});
    }
    let Some(boundary) = boundary else {
        return json!({"legacy":false});
    };
    let mut eligible = Vec::new();
    for event in &events[boundary + 1..] {
        let items = match text(&event["type"]) {
            "user/message" => std::slice::from_ref(&event["data"]),
            "agent/inbox/spliced" => array(&event["data"]["inserted"]),
            _ => continue,
        };
        eligible.extend(
            items
                .iter()
                .filter_map(|item| item.get("id"))
                .filter(|id| truthy(id)),
        );
    }
    json!({"legacy":false,"eligible":eligible})
}
// Null means the host must skip the write. Delayed telemetry can arrive after
// the owning lane was archived, detached or replaced by another native thread.
fn transition(event: &str, a: &Value) -> Output {
    let mut row = a["row"].clone();
    match event {
        "started" => {
            if !valid_id(&a["id"]) {
                return Err(fault("INVALID_RESPONSE", "Codex 未返回会话 ID。"));
            }
            let mut binding = json!({"threadId":a["id"]});
            if let Some(identity) = a.get("identity") {
                binding["identity"] = identity.clone();
            }
            return Ok(
                json!({"row":binding,"items":[{"type":"message","role":"developer",
                "content":[{"type":"input_text","text":"This persistent Codex thread belongs to a DeepSeek Harness conversation."}]}]}),
            );
        }
        "usage"
            if row["threadId"] != a["threadId"] || truthy(&row["archived"]) || row.is_null() =>
        {
            return Ok(Value::Null)
        }
        "deselected" if !truthy(&row["cursor"]) => return Ok(Value::Null),
        "archive" if row.is_null() || truthy(&row["archived"]) => return Ok(Value::Null),
        _ => {}
    }
    let Some(binding) = row.as_object_mut() else {
        return Err(fault("INVALID_CONFIG", "Missing Codex session binding."));
    };
    match event {
        "sent" => {
            binding.insert("pending".into(), a["cursor"].clone());
        }
        "accepted" | "usage" => {
            if event == "accepted" {
                binding.remove("pending");
                binding.insert("cursor".into(), a["cursor"].clone());
            }
            binding.insert("hasContext".into(), json!(true));
            if !a["usage"].is_null() {
                binding.insert("contextUsage".into(), a["usage"].clone());
            }
        }
        "compacted" => {
            binding.remove("contextUsage");
            binding.insert("hasContext".into(), json!(true));
        }
        "deselected" => {
            binding.remove("cursor");
        }
        "archive" | "unarchive" => {
            binding.insert("archived".into(), json!(event == "archive"));
        }
        _ => {
            return Err(fault(
                "INVALID_REQUEST",
                "Unknown Codex session transition.",
            ))
        }
    }
    Ok(row)
}

pub(super) fn dispatch(a: &Value) -> Output {
    let flag = |v: &Value, key: &str| v[key] == true;
    match text(&a["op"]) {
        "attach" => {
            let row = &a["row"];
            let start = !truthy(row) && flag(a, "create");
            let resume = truthy(row) && row["threadId"] != a["attached"];
            Ok(json!({"start":start, "resume":resume, "unarchive":truthy(&row["archived"])}))
        }
        "continuation" => Ok(json!(
            a["status"] == "active" && !flag(a, "disabled") && flag(a, "selected")
        )),
        "transition" => transition(text(&a["event"]), a),
        "accepted" => transition("accepted", a),
        "pauseOnArchive" => Ok(if a["status"] == "active" {
            json!("paused")
        } else {
            Value::Null
        }),
        "emptyContext" => Ok(note("当前会话还没有可压缩的 Codex 上下文。")),
        "compacted" => Ok(note("已压缩当前 Codex 会话的上下文。")),
        "selectionError" => Ok(invalid("当前会话已切换模型，请重新执行命令。")),
        "thread" => {
            if !valid_id(&a["id"]) {
                return Err(fault("INVALID_RESPONSE", "Codex 未返回会话 ID。"));
            }
            if a.get("expected").is_some() && a["id"] != a["expected"] {
                return Err(fault("INVALID_RESPONSE", "Codex 返回了不同的会话。"));
            }
            Ok(Value::Null)
        }
        "default" => {
            if text(&a["model"]).trim().is_empty() || a["model"] == "default" {
                return Err(fault("UNKNOWN_MODEL", "Codex 推荐型号暂不可用。"));
            }
            if !flag(a, "selected") {
                return Err(fault(
                    "INVALID_REQUEST",
                    "当前会话已切换模型，请重新执行命令。",
                ));
            }
            Ok(Value::Null)
        }
        "origin" => Ok(origin(array(&a["events"]))),
        "selected" => Ok(json!(selected(&a["selection"]))),
        "inputs" => inputs(a),
        "ticket" => Ok(json!(text(&a["sessionId"]).starts_with("ticket-"))),
        "stillSelected" => {
            let expected = &a["expected"];
            let actual = &a["actual"];
            Ok(json!(
                selected(expected)
                    && selected(actual)
                    && actual["provider"] == expected["provider"]
                    && actual["model"] == expected["model"]
            ))
        }
        "goal" => Ok(goal(a)),
        "slash" => Ok(slash(a)),
        "visibleGoal" => Ok(visible_goal(&a["goal"], text(&a["latest"]))),
        "status" => Ok(status(a)),
        "activity" => Ok(activity(a)),
        "modelParams" => Ok(json!({"model":a["selection"]["model"],"serviceTier":"default"})),
        "compact" => Ok(json!(
            truthy(&a["row"]["hasContext"])
                || truthy(&a["row"]["cursor"])
                || a["inputTokens"].as_f64().is_some_and(|n| n > 0.0)
                || a["tokensUsed"].as_f64().is_some_and(|n| n > 0.0)
        )),
        "binding" => {
            let row = &a["row"];
            if !row.is_null()
                && (!valid_id(&row["threadId"])
                    || text(&row["identity"]).is_empty()
                    || ["cursor", "pending"]
                        .iter()
                        .any(|k| row.get(*k).is_some_and(|id| text(id).is_empty()))
                    || ["archived", "hasContext"]
                        .iter()
                        .any(|k| row.get(*k).is_some_and(|v| !v.is_boolean())))
            {
                return Err(fault(
                    "INVALID_CONFIG",
                    "The saved Codex session binding is invalid.",
                ));
            }
            Ok(Value::Null)
        }
        "ownership" => {
            if a["claimed"] == true && a["owner"] != a["sessionId"] {
                return Err(fault(
                    "INVALID_CONFIG",
                    "同一个 Codex 线程不能绑定到多个 Harness 会话。",
                ));
            }
            Ok(Value::Null)
        }
        "identitySource" => {
            // Input contains presence flags only. The host hashes the selected
            // value locally, preserving existing thread identity digests.
            let order: [&str; 2] = match text(&a["kind"]) {
                "chatgpt" => ["userId", "email"],
                "apiKey" => ["codexKey", "openaiKey"],
                _ => {
                    return Err(fault(
                        "INVALID_CONFIG",
                        "Codex is not signed in through a supported local account.",
                    ))
                }
            };
            let key = order
                .into_iter()
                .find(|key| a["fields"].get(*key).is_some());
            match key {
                Some(key) if a["fields"][key] == true => Ok(json!(key)),
                _ => Err(fault(
                    "INVALID_CONFIG",
                    "Codex is not signed in through a supported local account.",
                )),
            }
        }
        "identity" => {
            if a["bound"] == true && a.get("saved") != a.get("current") {
                return Err(fault(
                    "INVALID_CONFIG",
                    "当前 Codex 登录与该会话绑定的账号不同。",
                ));
            }
            Ok(Value::Null)
        }
        _ => Err(fault("INVALID_REQUEST", "Unknown Codex session operation.")),
    }
}

// Return indices so the host keeps the original message objects and attachment
// handles. Fingerprints come from the host's existing JS serialization format.
fn inputs(a: &Value) -> Output {
    let rows = array(&a["messages"]);
    let pending = &a["pending"];
    let cursor = &a["cursor"];
    let task = |m: &Value| super::conversation::task_input(m, true);
    let last = rows.iter().rposition(task);
    let mut floor = 0;
    let mut seen = None;
    if truthy(pending) {
        let prior = rows.iter().rposition(|m| &m["fingerprint"] == pending);
        if prior >= last {
            return Err(fault(
                "INVALID_RESPONSE",
                "上一次 Codex 请求的提交状态无法确认。请发送一条新消息再继续。",
            ));
        }
        floor = prior.map_or(0, |i| i + 1);
    } else if !cursor.is_null() {
        seen = rows.iter().rposition(|m| &m["fingerprint"] == cursor);
    }
    let start = if let Some(n) = seen {
        n + 1
    } else if let Some(mut start) = last {
        for i in (floor..start).rev() {
            let prior = &rows[i];
            if matches!(text(&prior["role"]), "assistant" | "tool") {
                break;
            }
            if task(prior) {
                if a["eligible"].is_array() && !array(&a["eligible"]).contains(&prior["id"]) {
                    break;
                }
                start = i;
            }
        }
        start
    } else {
        rows.len()
    };
    let visible: Vec<_> = (start..rows.len())
        .filter(|&i| {
            rows[i]["role"] != "assistant"
                || array(&rows[i]["content"])
                    .iter()
                    .any(|b| b["type"] == "tool-call")
        })
        .collect();
    let next = visible
        .last()
        .ok_or_else(|| fault("INVALID_REQUEST", "没有可发送给 Codex 的新消息。"))?;
    let system = (0..rows.len()).filter(|&i| rows[i]["role"] == "system");
    let tail = visible
        .iter()
        .copied()
        .filter(|&i| rows[i]["role"] != "system");
    Ok(
        json!({"cursor":rows[*next]["fingerprint"],"indices":system.chain(tail).collect::<Vec<_>>()}),
    )
}

fn note(message: impl AsRef<str>) -> Value {
    json!({"kind":"success","text":message.as_ref()})
}
fn invalid(message: impl AsRef<str>) -> Value {
    json!({"kind":"error","text":message.as_ref()})
}
fn visible_goal(goal: &Value, latest: &str) -> Value {
    let mut result = if !truthy(goal) {
        "当前 Codex 会话还没有目标。输入 /goal 加目标内容即可设置。".to_owned()
    } else {
        let state = match text(&goal["status"]) {
            "active" => "进行中",
            "paused" => "已暂停",
            "complete" => "已完成",
            "blocked" => "受阻",
            "usageLimited" => "达到用量限制",
            "budgetLimited" => "达到目标预算",
            other => other,
        };
        let mut fields = Vec::new();
        if !state.is_empty() {
            fields.push(state.to_owned());
        }
        if count(&goal["tokensUsed"]).is_some() && truthy(&goal["tokenBudget"]) {
            fields.push(format!(
                "{} / {} tokens",
                goal["tokensUsed"], goal["tokenBudget"]
            ));
        }
        format!(
            "Codex 目标 {}\n{}",
            fields.join(" · "),
            text(&goal["objective"])
        )
    };
    if !latest.is_empty() {
        result.push_str(&format!("\n\n最近一次目标进展\n{latest}"));
    }
    note(result)
}

fn goal(a: &Value) -> Value {
    if truthy(&a["attachments"]) {
        return json!({"message":invalid("Codex 目标支持纯文本。请先移除目标命令中的附件。")});
    }
    let input = text(&a["input"]).trim_matches(js_space);
    let verb = input.split(js_space).next().unwrap_or_default();
    let tail = input[verb.len()..].trim_matches(js_space);
    let creates = !input.is_empty()
        && !matches!(
            verb,
            "pause" | "resume" | "clear" | "edit" | "budget" | "status"
        );
    let mut plan = json!({"creates":creates,"bind":creates || verb=="resume"});
    let action = match input {
        "clear" => "clear",
        "" | "status" => "show",
        _ => "set",
    };
    plan["action"] = json!(action);
    if action == "clear" {
        plan["result"] = note("已清除当前 Codex 会话的目标。");
    }
    if action != "set" || a.get("hasPrior").is_none() {
        return plan;
    }
    let problem = if verb == "edit" && tail.is_empty() {
        Some(invalid("请在 /goal edit 后填写目标内容。"))
    } else if matches!(verb, "pause" | "resume") && input != verb {
        Some(invalid(format!("请单独使用 /goal {verb}。")))
    } else if a["hasPrior"] != true && matches!(verb, "pause" | "resume" | "edit" | "budget") {
        Some(visible_goal(&Value::Null, ""))
    } else {
        None
    };
    if let Some(message) = problem {
        return json!({"message":message});
    }
    if verb == "budget" {
        let Some(n) = tail
            .parse::<f64>()
            .ok()
            .filter(|n| *n >= 1.0 && *n <= MAX_SAFE as f64 && n.fract() == 0.0)
        else {
            return json!({"message":invalid("请输入大于零的目标 token 预算。")});
        };
        plan["tokenBudget"] = json!(n as u64);
    }
    if creates || verb == "edit" {
        let objective = if creates { input } else { tail };
        if objective.chars().count() > 4000 {
            return json!({"message":invalid("Codex 目标最多可输入 4000 个字符。")});
        }
        plan["objective"] = json!(objective);
        plan["resetProgress"] = json!(true);
    }
    if verb == "pause" {
        plan["status"] = json!("paused");
        plan["stopContinuation"] = json!(true);
    }
    if creates || verb == "resume" {
        plan["status"] = json!("active");
    }
    plan
}

fn status(a: &Value) -> Value {
    let selection = &a["selection"];
    let mut model = format!("模型 {}", text(&selection["model"]));
    if truthy(&selection["reasoningEffort"]) {
        model.push_str(&format!(" · {}", text(&selection["reasoningEffort"])));
    }
    if selection["provider"] == "codex-cli-fast" {
        model.push_str(" · 快速");
    }
    let row = &a["row"];
    let mut fields = vec![
        model,
        format!("Harness 会话 {}", text(&a["sessionId"])),
        if truthy(row) {
            format!("Codex 会话 {}", text(&row["threadId"]))
        } else {
            "此会话将在首个 Codex 请求时绑定。".into()
        },
    ];
    let usage = &a["usage"];
    let tokens = if usage["last"]["inputTokens"].is_null() {
        &row["contextUsage"]["inputTokens"]
    } else {
        &usage["last"]["inputTokens"]
    };
    let size = if usage["modelContextWindow"].is_null() {
        &row["contextUsage"]["size"]
    } else {
        &usage["modelContextWindow"]
    };
    fields.push(if let Some(input) = count(tokens) {
        if truthy(size) {
            format!("最近上下文 {input} / {size} tokens")
        } else {
            format!("最近上下文 {input} tokens")
        }
    } else {
        "当前还没有可显示的 Codex 上下文用量。".into()
    });
    let limits = &a["limits"];
    for (key, name) in [("primary", "主用量窗口"), ("secondary", "次用量窗口")] {
        if let Some(percent) = limits[key]["usedPercent"].as_f64() {
            fields.push(format!("{name}已使用 {percent}%"));
        }
    }
    if !truthy(limits) {
        fields.push("当前登录方式的 Codex 限额暂不可用。".into());
    }
    note(fields.join("\n"))
}

fn activity(a: &Value) -> Value {
    let params = &a["params"];
    if !truthy(&params["threadId"]) {
        return Value::Null;
    }
    let mut row = a["row"].clone();
    let mut result = json!({});
    let background = a["background"] == true;
    match text(&a["method"]) {
        "thread/tokenUsage/updated" => {
            let usage = &params["tokenUsage"];
            row["usage"] = usage.clone();
            if background && count(&usage["last"]["inputTokens"]).is_some_and(|n| n > 0) {
                result["contextUsage"] = json!({"inputTokens":usage["last"]["inputTokens"],"size":usage["modelContextWindow"]});
            }
        }
        "turn/started" => row["activeTurn"] = params["turn"]["id"].clone(),
        "turn/completed" => {
            if row["activeTurn"] == params["turn"]["id"] {
                row.as_object_mut().map(|r| r.remove("activeTurn"));
            }
        }
        "item/completed" => {
            let item = &params["item"];
            if background && item["type"] == "agentMessage" && item["text"].is_string() {
                let body = text(&item["text"]);
                let mut units = 0;
                let mut pos = body.len();
                for (i, c) in body.char_indices().rev() {
                    units += c.len_utf16();
                    if units > 3000 {
                        break;
                    }
                    pos = i;
                }
                row["latest"] = json!(&body[pos..]);
            }
        }
        _ => return Value::Null,
    }
    result["row"] = row;
    result
}

fn slash(a: &Value) -> Value {
    let name = text(&a["name"]);
    let title = match name {
        "compact" => "压缩",
        "goal" => "目标",
        "status" => "状态",
        "archive" => "归档",
        _ => return Value::Null,
    };
    match (name, text(&a["stage"])) {
        ("status", "validate") if !selected(a) => invalid("当前会话已切换到非 Codex 模型。"),
        ("archive" | "compact" | "status", "validate")
            if !text(&a["input"]).trim_matches(js_space).is_empty() =>
        {
            invalid(format!("「/{title}」无需参数。"))
        }
        ("archive", "failed") if a["error"] == "WorkspaceActiveSessionError" => {
            invalid("当前会话仍在执行任务。请等任务结束后再归档。")
        }
        ("archive", "failed") => invalid("无法归档当前 Harness 会话。"),
        ("archive", "complete") => note("当前 Harness 会话已归档。"),
        ("archive", "partial") => invalid("Harness 会话已归档。关联的 Codex 会话归档失败。"),
        (_, "failed") => invalid(format!("Codex「/{title}」命令未能完成。")),
        ("goal", "unavailable") => invalid("当前会话暂时无法使用 Codex 目标。"),
        ("compact", "unavailable") => note("当前没有可压缩的 Codex 对话记录。"),
        ("status", "unavailable") => invalid("当前会话暂时无法读取 Codex 状态。"),
        _ => Value::Null,
    }
}
