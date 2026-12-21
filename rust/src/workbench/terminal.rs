use super::*;

fn args(a: &V) -> Answer {
    let (id, m, r) = (&a["id"], &a["model"], &a["resumeId"]);
    require(!truth(r) || uuid(r), "原生会话 ID 无效")?;
    require(!truth(m) || truth(r) || model(m), "模型名称无效")?;
    let mut flags = match strval(id) {
        "codex" => vec!["-a", "on-request", "-s", "workspace-write"],
        "claude" => vec!["--permission-mode", "default"],
        _ => {
            require(!truth(r), "该助手不支持从聊天恢复终端")?;
            return Ok(json!([]));
        }
    };
    if truth(r) {
        flags.extend([if id == "codex" { "resume" } else { "--resume" }, strval(r)])
    } else if truth(m) {
        flags.extend(["--model", strval(m)])
    }
    Ok(json!(flags))
}

fn available(entry: &V, windows: bool, ready: bool) -> V {
    let id = strval(&entry["id"]);
    let name = strval(&entry["name"]);
    let command = truth(&entry["command"]);
    let (chat, terminal, reason) = if windows {
        let reason = match id {
            _ if !ready => "缺少本机 Windows 工作台组件，需要 x64 或 ARM64 安装包".to_owned(),
            "workbuddy" => "办公版暂无已验证的独立会话入口。可另选腾讯 CodeBuddy CLI".into(),
            "shell" if !command => "未检测到 PowerShell".into(),
            _ if !command => format!("未检测到 {name} 可执行文件或受支持的 npm 安装"),
            "dsh" => "Windows 版支持 ACP 聊天，终端可另开 PowerShell".into(),
            _ => String::new(),
        };
        (
            ready && command && id != "shell",
            ready && command && id != "dsh",
            reason,
        )
    } else {
        let terminal = entry["terminal"] != false;
        let reason = if id == "dsh" && !command {
            "未安装 dsh".to_owned()
        } else if id == "dsh" && !terminal {
            "支持 ACP 聊天。终端模式需要已初始化的 dsh-tui".to_owned()
        } else if command && terminal && !ready {
            "本机终端需要 Python 3".to_owned()
        } else if truth(&entry["reason"]) {
            strval(&entry["reason"]).into()
        } else if command {
            String::new()
        } else {
            format!("未检测到 {name}")
        };
        (
            command && id != "shell",
            command && terminal && ready,
            reason,
        )
    };
    json!({"chat":chat,"terminal":terminal,"reason":reason})
}

fn mac_policy() -> V {
    let env = [
        "USER",
        "LOGNAME",
        "TMPDIR",
        "TZ",
        "LC_ALL",
        "LC_CTYPE",
        "SHELL",
        "SSH_AUTH_SOCK",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "all_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
    ];

    json!({
        "envKeys":env,"metadataBytes":1024*1024,
        "relativeBins":[".local/bin",".opencode/bin",".bun/bin",".volta/bin",".npm-global/bin"],
        "systemBins":["/opt/homebrew/bin","/usr/local/bin","/opt/local/bin","/usr/bin","/bin","/usr/sbin","/sbin"],
        "nodeRoots":[".local/share/mise/installs/node",".nvm/versions/node"],
        "shells":["/bin/zsh","/bin/bash","/bin/sh"],
        "tuiPackage":"@deepseek-harness-tui/dsh-tui",
        "workBuddy":["WorkBuddy","WorkBuddy AI"],
        "missing":"未找到 WorkBuddy 桌面版内置 CLI",
        "unknown":"无法识别 WorkBuddy 内置 CLI 的版本",
        "tools":[
            {"id":"codex","name":"Codex","profile":home(&json!("codex")),
             "apps":["ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex","Codex.app/Contents/Resources/codex"]},
            {"id":"claude","name":"Claude Code","profile":home(&json!("claude"))},
            {"id":"dsh","name":"DeepSeek Harness","profile":home(&json!("dsh")),"apps":["DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"]},
            {"id":"gemini","name":"Gemini CLI","managed":true},
            {"id":"opencode","name":"OpenCode","managed":true},
            {"id":"codebuddy","name":"腾讯 CodeBuddy CLI","managed":true},
            {"id":"workbuddy","name":"WorkBuddy"},
            {"id":"shell","name":"本机终端"}
        ]
    })
}

fn work_buddy(a: &V) -> V {
    let expected = match strval(&a["product"]) {
        "WorkBuddy" => ".workbuddy",
        "WorkBuddy AI" => ".workbuddy-ai",
        _ => return V::Null,
    };
    if a["folder"] != expected {
        return V::Null;
    }
    let tui = a["tui"] == true;
    if !tui && a["headless"] != true {
        return json!({"reason":"内置 CLI 为精简版，暂不支持独立会话。可另选腾讯 CodeBuddy CLI"});
    }
    json!({"folder":expected,"terminal":tui,"reason":if tui {""} else {"仅支持 ACP 聊天，需要在 WorkBuddy 中登录"}})
}

pub(super) fn dispatch(op: &str, a: &V) -> Answer {
    match op {
        "args" => args(a),
        "size" => {
            require(
                ["cols", "rows"]
                    .iter()
                    .all(|k| a[*k].as_u64().is_some_and(|n| (1..=1000).contains(&n))),
                "终端尺寸无效",
            )?;
            Ok(json!([a["cols"], a["rows"]]))
        }
        "launch" => {
            let t = &a["target"];
            require(
                t["terminal"] == true,
                t["reason"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("终端不可用"),
            )?;
            require(
                t["command"] == a["command"] && a["args"].is_array() && t["args"] == a["args"],
                "助手安装路径已变化，请刷新后再试",
            )?;
            let program = if a["id"] == "dsh" {
                &a["tui"]
            } else {
                &t["command"]
            };
            let mut argv = list(&t["args"]).to_owned();
            argv.extend(list(&args(a)?).iter().cloned());
            Ok(
                json!({"program":program,"argv":argv,"root":home(&a["id"]),"extra":{"TERM":"xterm-256color","COLORTERM":"truecolor","PWD":a["cwd"]}}),
            )
        }
        "availability" => Ok(json!(list(&a["entries"])
            .iter()
            .map(|entry| available(entry, a["windows"] == true, a["ready"] == true))
            .collect::<Vec<_>>())),
        "mac" => Ok(mac_policy()),
        "versions" => Ok(json!(list(a)
            .iter()
            .filter(|v| re!(r"^v?[0-9]+\.[0-9]+\.[0-9]+$").is_match(strval(v)))
            .collect::<Vec<_>>())),
        "workBuddy" => Ok(work_buddy(a)),
        "local" => windows::dispatch("local", a),
        "windows" => Ok(json!({
        "metadataBytes":1024*1024,
        "hostFolders":["DeepSeek Harness","deepseek-harness"],
        "hostEntries":["@deepseek-ai/dsh-desktop-host/lib/cli.js","@deepseek-ai/dsh/lib/bin.js"],
        "shellArgs":["-NoLogo","-NoProfile"],
        "pathKeys":["TEMP","TMP","PROGRAMDATA","PROGRAMFILES(X86)","SSL_CERT_FILE","NODE_EXTRA_CA_CERTS"],
        "envKeys":["USERNAME","USERDOMAIN","COMPUTERNAME","TZ","HTTP_PROXY","HTTPS_PROXY","NO_PROXY","ALL_PROXY"],
        "profiles":{"codex":"CODEX_HOME","claude":"CLAUDE_CONFIG_DIR","dsh":"DSH_HOME"},
        "tools":[
            ["codex","Codex","@openai/codex",["bin/codex.js"]],
            ["claude","Claude Code","@anthropic-ai/claude-code",["bin/claude.exe","cli.js"]],
            ["dsh","DeepSeek Harness","@deepseek-ai/dsh",["lib/bin.js"]],
            ["gemini","Gemini CLI","@google/gemini-cli",["bundle/gemini.js","dist/index.js"]],
            ["opencode","OpenCode","opencode-ai",["bin/opencode.exe","bin/opencode"]],
            ["codebuddy","腾讯 CodeBuddy CLI","@tencent-ai/codebuddy-code",["bin/codebuddy"]]
        ]})),
        _ => Err("Unknown terminal operation".into()),
    }
}
