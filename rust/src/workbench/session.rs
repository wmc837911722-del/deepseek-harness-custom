use super::*;

const MESSAGE: &str = "请检查消息，最多十万字符";
const CHANGED: &str = "助手账户已更改，请重新选择。";
const FAST: &str = "该模型的快速模式已不可用，请重新选择。";

fn live(status: &V) -> bool {
    matches!(strval(status), "running" | "approval" | "cancelling")
}
fn resume(s: &V) -> bool {
    primary(&s["agent"]) && uuid(&s["native"])
}
fn valid(v: &V, max: usize) -> bool {
    let s = strval(v);
    !s.trim().is_empty() && len(s) <= max && !s.contains('\0')
}
fn available(entry: &V, mode: &V) -> bool {
    truth(&entry["installed"])
        && matches!(strval(mode), "chat" | "terminal")
        && entry[strval(mode)] == true
}
fn authorize(a: &V) -> V {
    let port = a["port"]
        .as_str()
        .map(String::from)
        .unwrap_or_else(|| a["port"].to_string());
    let host = strval(&a["host"]);
    if a["method"] != "POST"
        || a["header"] != "1"
        || strval(&a["type"]).split(';').next() != Some("application/json")
        || !matches!(
            strval(&a["remote"]),
            "127.0.0.1" | "::1" | "::ffff:127.0.0.1"
        )
        || !["127.0.0.1", "localhost", "[::1]"]
            .iter()
            .any(|h| host == format!("{h}:{port}"))
    {
        return json!(false);
    }
    let same = a["origin"] == format!("{}//{host}", strval(&a["protocol"]));
    if a["admitted"] == true {
        let desktop = a.get("origin").is_none() && a["privateCookie"] == true;
        json!((desktop || same) && a["peer"] == "owner" && !truth(&a["aborted"]))
    } else if same {
        json!("admit")
    } else {
        json!(false)
    }
}
fn open(a: &V) -> Answer {
    let p = &a["params"];
    let chat = p["mode"] == "chat";
    let has_model = truth(&p["model"]);
    let live = truth(&p["viaSession"]);
    require(available(&a["entry"], &p["mode"]), "该助手尚未就绪")?;
    require(!has_model || (chat && model(&p["model"])), "模型名称无效")?;
    require(
        p.get("profile").is_none() || p["profile"] == a["profile"],
        CHANGED,
    )?;
    require(
        p.get("readOnly").is_none()
            || p["readOnly"] == false
            || (p["readOnly"] == true && chat && p["agent"] == "codex"),
        "无法确认该助手的只读权限。",
    )?;
    require(
        p.get("effort").is_none() || (has_model && effort(&p["effort"])),
        "推理等级无效",
    )?;
    require(
        p.get("fast").is_none()
            || (p["fast"].is_boolean()
                && has_model
                && (p["viaSession"] == true || (primary(&p["agent"]) && !live))),
        "该助手无法使用快速模式。",
    )?;
    if live {
        return Ok(json!("session"));
    }
    if p.get("fast").is_some()
        || p.get("effort").is_some()
        || (truth(&p["fromPicker"]) && has_model)
    {
        require(primary(&p["agent"]), "请先连接助手")?;
        return Ok(json!("primary"));
    }
    Ok(V::Null)
}

fn draft(a: &V) -> Answer {
    let p = &a["params"];
    let mut s = select(
        p,
        &["projectId", "agent", "mode", "effort", "fast", "readOnly"],
    );
    s["profile"] = a["profile"].clone();
    s["model"] = if truth(&p["model"]) {
        p["model"].clone()
    } else {
        json!("")
    };
    s["title"] = a["name"].clone();
    if truth(&a["catalog"]) && truth(&p["model"]) {
        let row = list(&a["catalog"]["models"])
            .iter()
            .find(|row| row["id"] == p["model"])
            .ok_or("助手模型已变更，请刷新模型后重新选择。")?;
        require(
            p.get("fast").is_none()
                || row["fast"].is_boolean()
                || (p["agent"] == "codex" && row.get("fast") == Some(&V::Null)),
            FAST,
        )?;
        if truth(&p["viaSession"]) {
            s["acpLabel"] = row["label"].clone()
        }
        require(
            p.get("effort").is_none()
                || list(&row["reasoning"]["efforts"])
                    .iter()
                    .any(|v| v["id"] == p["effort"]),
            "该模型不支持所选推理等级。",
        )?
    }
    require(
        p["prepare"] != true
            || (p["mode"] == "chat" && a["prepared"].as_u64().is_some_and(|n| n < 24)),
        "请稍后重试。",
    )?;
    Ok(s)
}

fn command(a: &V) -> Answer {
    let s = &a["session"];
    let p = &a["params"];
    let method = strval(&a["method"]);
    let chat = s["mode"] == "chat";
    let running = live(&s["status"]);
    require(s.is_object(), "会话不存在")?;
    require(!truth(&s["releasing"]), "正在回收上个进程，请稍后重试")?;
    require(method == "restore" || s["open"] == true, "会话已经关闭")?;
    let mut result = json!({"patch":{}});
    match method {
        "restore" => {
            result["project"] = json!(true);
            result["patch"]["open"] = json!(true)
        }
        "close" => {
            require(!running || p["confirm"] == true, "请确认停止此会话")?;
            if running && chat {
                result["note"] = json!(["status", "已停止并关闭会话"])
            }
            result["release"] = json!(true);
            result["patch"] = json!({"open":false,"tail":""})
        }
        "rename" => {
            require(valid(&p["title"], 100), "请输入会话名称")?;
            result["patch"]["title"] = json!(strval(&p["title"]).trim())
        }
        "start" => {
            require(s["mode"] == "terminal", "仅支持启动终端")?;
            result["start"] = json!(true)
        }
        "send" => {
            require(chat && valid(&p["text"], 100000), MESSAGE)?;
            require(!running, "当前会话正在运行")?;
            result["project"] = json!(true);
            result["start"] = json!(s["active"] != true);
            result["patch"] = json!({"status":"running","failed":false,"sawReply":false});
            if s["hasHistory"] != true && s["title"] == a["entry"]["name"] {
                result["patch"]["title"] = json!(head(
                    strval(&p["text"]).trim().split('\n').next().unwrap_or(""),
                    42
                ))
            }
            result["note"] = json!(["user", p["text"]]);
            result["invoke"] = json!("send")
        }
        "cancel" => {
            if s["mode"] == "terminal" {
                result["release"] = json!(true);
                result["patch"] = json!({"tail":"","end":0})
            } else if running {
                result["clear"] = json!(true);
                result["patch"]["status"] = json!("cancelling");
                result["invoke"] = json!("cancel")
            }
        }
        "respond" => {
            let keys = list(&s["approvals"]);
            require(
                s["status"] == "approval"
                    && keys.contains(&p["requestId"])
                    && p["allow"].is_boolean(),
                "审批请求已失效",
            )?;
            result["remove"] = p["requestId"].clone();
            if keys.len() == 1 {
                result["patch"]["status"] = json!("running")
            }
            result["invoke"] = json!("respond")
        }
        "write" | "resize" => {
            require(
                s["mode"] == "terminal"
                    && s["active"] == true
                    && p["generation"] == s["generation"],
                "终端已断开",
            )?;
            require(
                method != "write" || (p["data"].is_string() && len(strval(&p["data"])) <= 65536),
                "输入过长",
            )?;
            result["invoke"] = json!(method)
        }
        "switch" => {
            require(
                p["mode"] != s["mode"] && available(&a["entry"], &p["mode"]),
                "助手不支持此模式",
            )?;
            require(
                !running || (s["mode"] == "terminal" && p["confirm"] == true),
                "请先停止运行中的任务",
            )?;
            require(
                !truth(&s["readOnly"]) || p["mode"] == "chat",
                "只读会话不能切换到终端。",
            )?;
            require(
                resume(s)
                    || (!truth(&s["hasHistory"])
                        && !truth(&s["end"])
                        && !truth(&s["native"])
                        && chat),
                "无法自动接续，请新开一个标签",
            )?;
            result["release"] = json!(true);
            result["patch"] =
                json!({"mode":p["mode"],"status":if p["mode"]=="chat"{"idle"}else{"stopped"}});
            if p["mode"] == "chat" {
                result["note"] = json!(["status", "已回到聊天。终端输出不会复制到这里。"])
            }
        }
        _ => return Err("未知的工作台操作".into()),
    }
    Ok(result)
}

fn receive(a: &V) -> V {
    let s = &a["session"];
    let e = &a["event"];
    let kind = strval(&e["type"]);
    if s["mode"] == "terminal" {
        let exit = kind == "exit";
        let data = if exit {
            format!("\r\n[进程已退出 {}]\r\n", e["code"])
        } else {
            strval(&e["text"]).to_owned()
        };
        let mut patch = json!({"end":s["end"].as_u64().unwrap_or(0)+len(&data) as u64});
        if exit {
            patch["status"] = json!(if e["code"] == 0 { "stopped" } else { "error" })
        }
        return json!({"patch":patch,"append":data,"limit":256000,"disconnect":exit,"persist":exit});
    }
    let mut out = json!({"patch":{},"persist":matches!(kind,"session"|"done")});
    match kind {
        "session" => out["patch"]["native"] = e["id"].clone(),
        "approval" => {
            if s["status"] == "cancelling" {
                return V::Null;
            }
            out["approval"] = json!({"id":e["id"],"text":head(strval(&e["text"]),10000)});
            out["patch"]["status"] = json!("approval")
        }
        "revoked" => {
            out["remove"] = e["id"].clone();
            if s["status"] == "approval" && list(&s["approvals"]).iter().all(|id| *id == e["id"]) {
                out["patch"]["status"] = json!("running")
            }
        }
        "done" => {
            out["clear"] = json!(true);
            out["patch"] = json!({"verified":s["failed"]!=true&&s["status"]!="cancelling"&&s["sawReply"]==true,
                "status":if s["failed"]==true{"error"}else{"idle"}})
        }
        "text" | "tool" | "status" | "error" => {
            if kind == "error" {
                out["patch"] = json!({"verified":false,"failed":true})
            }
            if kind == "text" && !strval(&e["text"]).trim().is_empty() {
                out["patch"]["sawReply"] = json!(true)
            }
            out["note"] = json!([kind, e["text"]])
        }
        _ => return V::Null,
    }
    let status = out["patch"].get("status").unwrap_or(&s["status"]);
    out["disconnect"] = json!(!live(status) && s["connected"] == false);
    out
}

// Compute transcript deltas from lengths. Never copy a long conversation
// through the ABI just to append a streaming text fragment.
fn note(a: &V) -> V {
    let body = strval(&a["text"]);
    let mut n = 0;
    let start = body
        .char_indices()
        .rev()
        .take_while(|(_, c)| {
            n += c.len_utf16();
            n <= 128000
        })
        .map(|(i, _)| i)
        .last()
        .unwrap_or(body.len());
    let body = &body[start..];
    let lengths = list(&a["lengths"]);
    let merge = a["last"] == "text"
        && a["type"] == "text"
        && lengths
            .last()
            .and_then(V::as_u64)
            .is_some_and(|n| n + len(body) as u64 <= 128000);
    let mut size = a["size"].as_u64().unwrap_or_default() + len(body) as u64;
    let mut count = lengths.len() + usize::from(!merge);
    let mut remove = 0;
    for v in lengths {
        if count <= 300 && size <= 256000 {
            break;
        }
        count -= 1;
        remove += 1;
        size = size.saturating_sub(v.as_u64().unwrap_or_default())
    }
    json!({"merge":merge,"size":size,"remove":remove,"body":body})
}
pub(super) fn dispatch(op: &str, mut a: V) -> Answer {
    let s = &a["session"];
    let p = &a["params"];
    Ok(match op {
        "authorize" => authorize(&a),
        "root" => json!(valid(&a, 4096)),
        "note" => note(&a),
        "receive" => receive(&a),
        "release" => json!({"disconnect":true,"clear":true,"patch":{
            "status":if a=="terminal"{"stopped"}else{"idle"}, "verified":false,"releasing":true
        }}),
        "failed" => {
            let mut result = json!({"patch":{"status":"error"}});
            if a["mode"] == "chat" {
                result["note"] = json!(["error", a["message"]]);
            }
            result
        }
        "command" => return command(&a),
        "open" => return open(&a),
        "draft" => return draft(&a),
        "prepared" => {
            require(valid(&a["text"], 100000), MESSAGE)?;
            require(s["profile"] == a["active"], CHANGED)?;
            if truth(&a["live"]) && truth(&s["model"]) {
                let row = list(&a["catalog"]["models"])
                    .iter()
                    .find(|m| m["id"] == s["model"])
                    .ok_or("助手模型已变更。")?;
                require(s.get("fast").is_none() || row["fast"].is_boolean(), FAST)?
            }
            V::Null
        }
        "start" => {
            require(
                available(&a["entry"], &s["mode"]),
                "当前助手不支持该模式或尚未安装，请重新检测。",
            )?;
            require(!truth(&s["active"]), "此会话已经启动")?;
            require(
                a["occupied"].as_u64().is_some_and(|n| n < 24),
                "请先关闭一部分运行中的会话",
            )?;
            require(
                !truth(&s["readOnly"]) || (s["mode"] == "chat" && s["agent"] == "codex"),
                "只读会话不能在终端中打开。",
            )?;
            let mut opts = select(s, &["agent", "model", "effort", "fast", "readOnly"]);
            if let Some(id) = s.get("native") {
                opts["resumeId"] = id.clone()
            }
            opts["fromCatalog"] = json!(truth(&s["acpLabel"]));
            if s["mode"] == "terminal" {
                opts["cols"] = if truth(&p["cols"]) {
                    p["cols"].clone()
                } else {
                    json!(96)
                };
                opts["rows"] = if truth(&p["rows"]) {
                    p["rows"].clone()
                } else {
                    json!(28)
                };
            }
            let mut patch = json!({"verified":false});
            if s["mode"] == "terminal" {
                extend(&mut patch, &json!({"tail":"","end":0,"status":"running"}));
            }
            json!({"patch":patch,"options":opts,"mode":s["mode"]})
        }
        "interrupted" => json!(live(&a)),
        "modelList" => {
            require(
                available(&a["entry"], &json!("chat")) && a["profile"] == a["active"],
                "助手或账户已更改",
            )?;
            json!(primary(&a["agent"]))
        }
        "live" => {
            let agent = &a["agent"];
            let rows = list(&a["tabs"]).iter().filter(|s| {
                provider(agent)
                    && !primary(agent)
                    && s["agent"] == *agent
                    && s["profile"] == a["profile"]
                    && s["mode"] == "chat"
                    && s["open"] == true
                    && s["verified"] == true
                    && s["connected"] == true
            });
            let mut ids = rows.collect::<Vec<_>>();
            ids.sort_by_key(|s| std::cmp::Reverse(s["updated"].as_u64()));
            json!(ids.iter().map(|s| &s["id"]).collect::<Vec<_>>())
        }
        "catalog" => {
            if let Some(rows) = a["models"].as_array_mut() {
                for row in rows {
                    if row["fast"] == true {
                        row["fast"] = json!(false)
                    }
                }
                a
            } else {
                json!({"current":"","models":[]})
            }
        }
        _ => return Err("Unknown session operation".into()),
    })
}
