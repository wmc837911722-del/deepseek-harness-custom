use super::*;
mod models;
mod probe;

const INVALID: &str = "账户配置无效，请检查本机账户目录。";
fn valid_name(v: &V) -> bool {
    let s = strval(v);
    s != "系统默认" && s.trim() == s && len(s) <= 28 && re!(r"^[\p{L}\p{N} _().-]+$").is_match(s)
}
fn profiles(data: &V, agent: &V) -> Vec<V> {
    let mut out = vec![json!({"id":"system","name":"系统默认"})];
    out.extend(
        list(&data["profiles"])
            .iter()
            .filter(|p| p["agent"] == *agent)
            .map(|p| select(p, &["id", "name"])),
    );
    out
}
fn active(data: &V, agent: &V) -> V {
    data["active"]
        .get(strval(agent))
        .filter(|_| primary(agent))
        .cloned()
        .unwrap_or(json!("system"))
}
fn validate(data: &V) -> Answer {
    let rows = data["profiles"].as_array().ok_or(INVALID)?;
    let entries = data["active"].as_object().ok_or(INVALID)?;
    require(data["version"] == 1 && rows.len() <= 16, INVALID)?;
    let mut seen = HashSet::new();
    for p in rows {
        let id = strval(&p["id"]);
        require(
            primary(&p["agent"])
                && valid_name(&p["name"])
                && uuid(&p["id"])
                && id == id.to_ascii_lowercase()
                && seen.insert(id),
            INVALID,
        )?;
    }
    for (agent, id) in entries {
        require(
            primary(&json!(agent))
                && (*id == "system"
                    || rows
                        .iter()
                        .any(|p| p["agent"] == agent.as_str() && p["id"] == *id)),
            INVALID,
        )?
    }
    Ok(data.clone())
}
fn login(a: &V) -> Answer {
    let id = strval(&a["id"]);
    let windows = a["windows"] == true;
    let variable = home(&a["id"]);
    let hint = match id {
        "codex" => "在终端运行命令，按 Codex 指引完成登录，再刷新此页。",
        "claude" => "在终端运行命令，按 Claude Code 指引登录，再刷新此页。",
        "gemini" => "在终端启动 Gemini CLI，输入 /auth 完成登录。",
        "opencode" => "按 OpenCode 提示选择服务商并授权。",
        "codebuddy" => "在终端启动 CodeBuddy，输入 /login 完成登录。",
        "workbuddy" => {
            return Ok(json!({"hint":"请在 WorkBuddy 桌面端完成登录。","command":"","shell":""}))
        }
        _ => return Err(INVALID.into()),
    };
    let quote = |v: &V| -> Result<String, String> {
        let s = v.as_str().ok_or(INVALID)?;
        require(
            !re!(r"[\x00-\x1f\x7f\u{2018}\u{2019}\u{2028}\u{2029}]").is_match(s),
            INVALID,
        )?;
        Ok(format!(
            "'{}'",
            s.replace('\'', if windows { "''" } else { "'\\''" })
        ))
    };
    let mut args = vec![quote(&a["command"])?];
    for arg in list(&a["args"]) {
        args.push(quote(arg)?)
    }
    match id {
        "codex" => args.push("'login'".into()),
        "claude" | "opencode" => args.push("'auth' 'login'".into()),
        _ => {}
    }
    let cmd = args.join(" ");
    let dir = if truth(&a["home"]) {
        Some(quote(&a["home"])?)
    } else {
        None
    };
    let line=match (windows,variable.is_empty()){
        (true,false)=>format!("& {{ $saved = $env:{variable}; try {{ $env:{variable} = {}; & {cmd} }} finally {{ $env:{variable} = $saved }} }}",dir.as_deref().unwrap_or("$null")),
        (true,true)=>format!("& {cmd}"),
        (false,false)=>format!("env {} {cmd}",dir.map_or_else(||format!("-u {variable}"),|s|format!("{variable}={s}"))),
        (false,true)=>cmd
    };
    Ok(json!({"command":line,"hint":hint,"shell":if windows{"PowerShell"}else{"终端"}}))
}
pub(super) fn dispatch(op: &str, a: &V) -> Answer {
    let data = &a["data"];
    let agent = &a["agent"];
    match op {
        "validate" => validate(a),
        "root" => Ok(json!(if primary(a) { home(a) } else { "" })),
        "active" => Ok(active(data, agent)),
        "profiles" => Ok(json!(profiles(data, agent))),
        "list" => Ok(
            json!({"providers":list(&a["entries"]).iter().filter(|e|provider(&e["id"])).map(|e|{
            let id=&e["id"];
            json!({"id":id,"name":e["name"],"installed":truth(&e["installed"]),"available":truth(&e["installed"])&&truth(&e["chat"]),
                "multiple":primary(id),"active":active(data,id),"profiles":profiles(data,id)})
        }).collect::<Vec<_>>()}),
        ),
        "profile" => {
            require(provider(agent), INVALID)?;
            profiles(data, agent)
                .into_iter()
                .find(|p| p["id"] == a["id"])
                .ok_or(INVALID.into())
        }
        "add" => {
            require(primary(agent) && uuid(&a["id"]), INVALID)?;
            require(
                valid_name(&a["name"]),
                "名称限 1 至 28 个字，请使用文字、数字、空格或常用连接符。",
            )?;
            let rows = profiles(data, agent);
            require(rows.len() < 9, "每个助手最多添加 8 个独立账户。")?;
            require(
                !rows.iter().any(|p| p["name"] == a["name"]),
                "这个名称已存在。",
            )?;
            let mut next = data.clone();
            next["profiles"]
                .as_array_mut()
                .ok_or(INVALID)?
                .push(select(a, &["id", "agent", "name"]));
            validate(&next)
        }
        "select" => {
            require(primary(agent), INVALID)?;
            require(
                a["profile"] == "system"
                    || (!truth(&a["pending"])
                        && a["checked"]["result"]["state"] == "connected"
                        && truth(&a["available"])
                        && a["checked"]["signature"] == a["signature"]
                        && a["now"]
                            .as_i64()
                            .zip(a["checked"]["result"]["checkedAt"].as_i64())
                            .is_some_and(|(now, then)| {
                                (0..=120000).contains(&now.saturating_sub(then))
                            })),
                "请先登录并刷新，确认账户已连接。",
            )?;
            let mut next = data.clone();
            next["active"][strval(agent)] = a["profile"].clone();
            validate(&next)
        }
        "probeFailed" => Ok(json!({"state":"error","detail":"未能核实登录状态，请稍后重新检测。"})),
        "cacheProbe" => Ok(json!(
            a["current"] == true && a["cancelled"] != true && a["closed"] != true
        )),
        "loginReady" => {
            require(
                truth(&a["installed"]) && truth(&a["chat"]),
                "请先安装可用的 CLI。",
            )?;
            Ok(V::Null)
        }
        "reuse" => {
            let matches = |v: &V| {
                !truth(&a["force"])
                    && v["signature"] == a["signature"]
                    && (!truth(&a["usage"]) || truth(&v["usage"]))
            };
            Ok(json!(if matches(&a["cached"])
                && a["now"]
                    .as_i64()
                    .zip(a["cached"]["result"]["checkedAt"].as_i64())
                    .is_some_and(|(now, then)| (0..60000).contains(&now.saturating_sub(then)))
            {
                "cached"
            } else if matches(&a["previous"]) {
                "previous"
            } else {
                "new"
            }))
        }
        "login" => login(a),
        "models" | "page" => models::dispatch(op, a),
        _ => probe::dispatch(op, a),
    }
}
