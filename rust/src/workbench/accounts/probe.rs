use super::*;
fn connected(email: &V, plan: &V) -> V {
    let mut result = json!({"state":"connected"});
    let email = strval(email);
    if len(email) <= 254 {
        if let Some(caps) =
            re!(r"(?i-u)^([a-z0-9])[a-z0-9._%+-]{0,63}@((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})$")
                .captures(email)
        {
            result["identity"] = json!(format!("{}***@{}", &caps[1], &caps[2]))
        }
    }
    let plan = strval(plan).to_ascii_lowercase();
    if matches!(
        plan.as_str(),
        "free"
            | "go"
            | "plus"
            | "pro"
            | "prolite"
            | "team"
            | "enterprise"
            | "business"
            | "edu"
            | "max"
            | "ultra"
    ) {
        result["plan"] = json!(plan)
    }
    result
}
fn probe_error() -> V {
    json!({"state":"error","detail":"未能读取本机登录状态，请检查 CLI 版本或稍后刷新"})
}

// Match just the pending request. Do not accept a response from a different
// protocol, unsolicited notification or stale request.
fn route_reply(a: &V) -> V {
    if a["agent"] == "claude" {
        let expected = a["seq"].to_string();
        if a["kind"] != "control_response"
            || !a["requestId"].is_string()
            || strval(&a["requestId"]) != expected
        {
            return V::Null;
        }
        return json!(if a["subtype"] == "success" && a["controlResult"] == true {
            "control"
        } else {
            "fail"
        });
    }
    if truth(&a["method"]) || a["id"] != a["seq"] {
        return V::Null;
    }
    json!(if a["error"] != true && a["result"] == true {
        "result"
    } else {
        "fail"
    })
}

fn auth_plan(a: &V) -> V {
    let result = auth(a);
    let mut plan = json!({"result":result});
    if !truth(&a["usage"]) || result["state"] != "connected" {
        return plan;
    }
    if a["agent"] == "codex" {
        // The probe deadline starts before entering the queue. Leave room for
        // pipe drain and process group/job cleanup even when quota times out.
        let remaining = a["remaining"].as_f64().unwrap_or(0.0) - 1700.0;
        if remaining >= 250.0 {
            plan["quota"] =
                json!({"method":"account/rateLimits/read","timeout":remaining.min(4300.0)});
        }
    } else if a["agent"] == "claude" {
        plan["quota"] = json!({"method":"get_usage","params":{},"timeout":3400});
    }
    plan
}

fn auth(a: &V) -> V {
    let data = &a["auth"];
    if a["agent"] == "codex" {
        let account = &data["account"];
        if data.get("account") == Some(&V::Null) {
            if data["requiresOpenaiAuth"] == false {
                return json!({"state":"configured","detail":"当前提供商无需 OpenAI 登录"});
            }
            if data["requiresOpenaiAuth"] == true {
                return json!({"state":"signedOut"});
            }
        }
        match strval(&account["type"]) {
            "apiKey" => json!({"state":"configured","detail":"已配置 API 密钥，未验证用量"}),
            "amazonBedrock" => json!({"state":"configured","detail":"已配置 Amazon Bedrock"}),
            "chatgpt" => connected(&account["email"], &account["planType"]),
            _ => json!({"state":"unknown"}),
        }
    } else if data["loggedIn"] == false && (a["code"] == 0 || a["code"] == 1) {
        json!({"state":"signedOut"})
    } else if a["code"] != 0 || data["loggedIn"] != true {
        probe_error()
    } else {
        match strval(&data["authMethod"]) {
            "api_key" | "api_key_helper" | "third_party" | "oauth_token" => {
                json!({"state":"configured","detail":"已配置 CLI 认证，未验证订阅用量"})
            }
            "claude.ai" => connected(&data["email"], &data["subscriptionType"]),
            _ => json!({"state":"unknown"}),
        }
    }
}
fn usage(a: &V) -> V {
    let mut rows = vec![];
    let mut window = |minutes: Option<u64>, percent: &V, resets: Option<u64>| {
        if let Some(n) = minutes.filter(|m| (1..=9007199254740991).contains(m)) {
            if percent.as_f64().is_some_and(|p| (0.0..=100.0).contains(&p)) {
                let mut row = json!({"minutes":n,"percent":percent});
                if let Some(time) = resets.filter(|n| (1..=8640000000000000).contains(n)) {
                    row["resetsAt"] = json!(time)
                }
                rows.push(row)
            }
        }
    };
    let data = &a["usage"];
    if a["agent"] == "codex" {
        let limits = if data["rateLimitsByLimitId"]["codex"].is_null() {
            &data["rateLimits"]
        } else {
            &data["rateLimitsByLimitId"]["codex"]
        };
        for key in ["primary", "secondary"] {
            let r = &limits[key];
            window(
                r["windowDurationMins"].as_u64(),
                &r["usedPercent"],
                r["resetsAt"].as_u64().and_then(|n| n.checked_mul(1000)),
            )
        }
    } else {
        for (key, minutes) in [("five_hour", 300), ("seven_day", 10080)] {
            window(
                Some(minutes),
                &data[key]["utilization"],
                data[key]["resetsAt"].as_u64(),
            )
        }
    }
    if rows.is_empty() {
        json!({"detail":"暂时无法获取该账号的额度"})
    } else {
        json!({"usage":rows})
    }
}
const VERSION_ENV: &[&str] = &[
    "PATH",
    "LANG",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "ProgramFiles",
    "PROGRAMFILES(X86)",
    "NoDefaultCurrentDirectoryInExePath",
    "ELECTRON_RUN_AS_NODE",
];
fn version_env(a: &V) -> V {
    let mut env = select(&a["env"], VERSION_ENV);
    let dir = &a["dir"];
    for k in [
        "HOME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "GEMINI_CLI_HOME",
        "CODEBUDDY_CONFIG_DIR",
        "WORKBUDDY_CONFIG_DIR",
    ] {
        env[k] = dir.clone()
    }
    for k in [
        "GEMINI_CLI_NO_RELAUNCH",
        "CODEBUDDY_DISABLE_COMPILE_CACHE",
        "OPENCODE_DISABLE_AUTOUPDATE",
        "OPENCODE_DISABLE_MODELS_FETCH",
        "OPENCODE_DISABLE_PROJECT_CONFIG",
        "OPENCODE_DISABLE_DEFAULT_PLUGINS",
    ] {
        env[k] = json!("1")
    }
    env["GEMINI_FORCE_FILE_STORAGE"] = json!("true");
    if a["windows"] == true {
        for k in ["USERPROFILE", "APPDATA", "LOCALAPPDATA"] {
            env[k] = dir.clone()
        }
        env["HOMEDRIVE"] = json!(strval(dir).get(..2));
        env["HOMEPATH"] = json!(strval(dir).get(2..));
    }
    env
}
pub(super) fn dispatch(op: &str, a: &V) -> Answer {
    Ok(match op {
        "auth" => auth_plan(a),
        "probeReply" => route_reply(a),
        "probeError" => probe_error(),
        "usage" => usage(a),
        "same" => json!(!truth(&a["email"]) || a["email"] == a["observed"]),
        "probe" => json!({
            "claude":{"env":{"CLAUDE_CODE_SAFE_MODE":"1","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1","DISABLE_AUTOUPDATER":"1"},
                "auth":["auth","status","--json"],"authMs":3400,
                "init":{"method":"initialize","params":{"hooks":null},"timeout":3500},
                "settings":{"method":"get_settings","params":{},"timeout":1800},
                "flags":["--safe-mode","--print","--input-format","stream-json","--output-format","stream-json","--verbose","--no-session-persistence","--strict-mcp-config","--tools",""]},
            "codex":{"flags":["--no-daemon","app-server","--stdio"],
                "init":{"method":"initialize","params":{"clientInfo":{"name":"dsh_agent_workbench","version":"1.0.0"}},"timeout":5500},
                "ready":{"method":"initialized","params":{}},
                "auth":{"method":"account/read","params":{"refreshToken":false},"timeout":5000},
                "config":{"method":"config/read","params":{"includeLayers":false},"timeout":2400},
                "models":{"method":"model/list","timeout":3000}}
        }),
        "versionPlan" => json!({"keys":VERSION_ENV,"flags":["--version"],
            "failure":{"state":"error","detail":"无法确认 CLI 版本，请检查安装或稍后重试"}}),
        "versionEnv" => version_env(a),
        "version" => {
            let hint = match strval(&a["agent"]) {
                "gemini" => "在 Gemini CLI 终端输入 /auth 管理登录",
                "opencode" => "在 OpenCode 终端输入 /connect 连接服务商",
                "codebuddy" => "在 CodeBuddy 终端输入 /login 登录",
                "workbuddy" => "请在 WorkBuddy 桌面版中登录",
                _ => return Err(INVALID.into()),
            };
            if a["code"] != 0
                || !re!(r"(?-u)^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$")
                    .is_match(strval(&a["stdout"]).trim())
            {
                return Err("无法确认 CLI 版本，请检查安装或稍后重试".into());
            }
            json!({"state":"unknown","detail":format!("CLI 可启动，登录状态待确认。{hint}")})
        }
        "isAcp" => json!(provider(a) && !primary(a)),
        "unavailable" => {
            if truth(&a["installed"]) && truth(&a["chat"]) {
                V::Null
            } else {
                json!({"state":if a["agent"]=="workbuddy"||truth(&a["installed"]){"unsupported"}else{"missing"},
                "detail":a["reason"].as_str().filter(|s|!s.is_empty()).unwrap_or("未发现可用的 CLI。")})
            }
        }
        _ => return Err("Unknown account operation".into()),
    })
}
