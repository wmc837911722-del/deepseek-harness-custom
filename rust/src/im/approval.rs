use super::*;

fn valid_scope(v: &V) -> bool {
    re!(r"^weixin:[0-9a-f]{64}$").is_match(s(v))
}

pub(super) fn command(text: &str) -> Option<V> {
    let m = re!(r"^(批准|拒绝)[ \t]+(#A[0-9a-f]{16})$").captures(trim(text))?;
    Some(json!({"code":m[2], "outcome":if &m[1] == "批准" { "allowed-once" } else { "rejected" }}))
}

fn coordinate(v: &V) -> Option<i64> {
    int(v).filter(|n| (0..=20_000).contains(n))
}

fn target(args: &V) -> Option<String> {
    if args.get("x").is_none() && args.get("y").is_none() {
        Some(format!("界面元素 {}", coordinate(&args["index"])?))
    } else if args.get("index").is_none() {
        Some(format!(
            "坐标 ({}, {})",
            coordinate(&args["x"])?,
            coordinate(&args["y"])?
        ))
    } else {
        None
    }
}

fn operation(args: &V) -> Option<String> {
    Some(match s(&args["action"]) {
        "observe" => "查看当前窗口及截图".to_owned(),
        "click" => format!("点按{}", target(args)?),
        "scroll" => {
            let direction = match s(&args["direction"]) {
                "up" => "上",
                "down" => "下",
                "left" => "左",
                "right" => "右",
                _ => return None,
            };
            format!("在{}向{direction}滚动", target(args)?)
        }
        "drag" => format!(
            "从 ({}, {}) 拖到 ({}, {})",
            coordinate(&args["x"])?,
            coordinate(&args["y"])?,
            coordinate(&args["toX"])?,
            coordinate(&args["toY"])?
        ),
        "key" => {
            let key = args["key"].as_str()?;
            if key.len() > 48 || !re!(r"^[a-zA-Z0-9_]+(?:\+[a-zA-Z0-9_]+){0,4}$").is_match(key) {
                return None;
            }
            format!("按键 {key}")
        }
        _ => return None,
    })
}

// Never serialize an arbitrary tool argument into an approval prompt.
pub(super) fn text(payload: &V, call: &V) -> Option<String> {
    if !present(&payload["callId"])
        || call["callId"] != payload["callId"]
        || call["name"] != payload["toolName"]
    {
        return None;
    }
    let args = arguments(&call["arguments"])?;
    let heading = "这项微信任务需要你确认。";
    let tool = payload["toolName"].as_str()?;
    match tool {
        "write" | "edit" => {
            let path = args["file_path"].as_str()?;
            if trim(path).is_empty()
                || path.encode_utf16().count() > 500
                || re!(r"[\p{Cc}\p{Cf}]|#A[0-9a-f]{16}").is_match(path)
            {
                return None;
            }
            let verb = if tool == "write" {
                "写入文件"
            } else {
                "编辑文件"
            };
            Some(format!("{heading}\n操作：{verb}\n路径：{path}"))
        }
        "codex_desktop_screenshot" | "codex_desktop_use" => {
            let app = args["app"].as_str()?;
            if app.len() > 180
                || !re!(r"^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+$").is_match(app)
                || re!(r"(?i)wechat|weixin|com\.tencent\.mm").is_match(app)
            {
                return None;
            }
            let action = if tool == "codex_desktop_screenshot" {
                "截取当前窗口，并把画面交给本任务的模型".to_owned()
            } else {
                operation(&args)?
            };
            Some(format!("{heading}\n应用：{app}\n操作：{action}"))
        }
        _ => None,
    }
}

// Follow every committed parent edge, including identity and media scope.
pub(super) fn source(a: &V) -> Option<V> {
    let tasks = by(&a["tickets"], "id");
    let id = s(&a["sessionId"]).strip_prefix("ticket-")?;
    let mut t = *tasks.get(id)?;
    let owner = &t["mediaScope"];
    if t["sessionId"] != a["sessionId"] || !valid_scope(owner) {
        return None;
    }
    let mut seen = HashSet::new();
    loop {
        let r = &t["requester"];
        if !clear(t, &["ended", "archivedAt"])
            || &t["mediaScope"] != owner
            || !seen.insert(t["id"].as_str()?)
            || r["kind"] != "session"
        {
            return None;
        }
        if !truth(&r["ticketId"]) {
            let prefix = panel(&r["sessionId"]);
            let thread = t["origin"]["threadKey"].as_str()?;
            if !present(&r["sessionId"])
                || int(&t["createdAt"]).is_none()
                || truth(&t["parentId"])
                || truth(&t["origin"]["via"])
                || (truth(&t["showIn"]) && t["showIn"] != thread)
                || (thread != prefix && !thread.starts_with(&format!("{prefix}:")))
            {
                return None;
            }
            return Some(
                json!({"ticketId": t["id"], "sessionId":r["sessionId"], "boundAt": t["createdAt"], "scope": owner}),
            );
        }
        let parent = *tasks.get(r["ticketId"].as_str()?)?;
        if t["parentId"] != r["ticketId"]
            || !present(&parent["sessionId"])
            || !present(&parent["botId"])
            || parent["sessionId"] != r["sessionId"]
            || parent["botId"] != r["botId"]
        {
            return None;
        }
        t = parent;
    }
}

pub(super) fn offer(a: &V) -> bool {
    valid_scope(&a["scope"]) && present(&a["text"]) && s(&a["text"]).encode_utf16().count() <= 1800
}
pub(super) fn bound(a: &V) -> bool {
    let (b, r) = (&a["binding"], &a["request"]);
    present(&b["ticketId"])
        && present(&b["sessionId"])
        && int(&b["boundAt"]).is_some()
        && ["ticketId", "sessionId", "boundAt"]
            .iter()
            .all(|k| b[k] == r[k])
        && valid_scope(&r["scope"])
        && scope(&b["botId"], &b["toUserId"]).as_deref() == r["scope"].as_str()
}
pub(super) fn live(a: &V) -> bool {
    a["presented"] == true
        && a["aborted"] == false
        && present(&a["sender"])
        && present(&a["botId"])
        && a["binding"]["botId"] == a["botId"]
        && a["binding"]["toUserId"] == a["sender"]
        && matches!((int(&a["now"]), int(&a["expiresAt"])), (Some(n),Some(e)) if n < e)
}

#[test]
fn deny_forged_codes_and_coordinates() {
    assert!(command("批准 #A0123456789abcdef 附言").is_none());
    assert!(target(&json!({"index":1, "x":null})).is_none());
    assert!(target(&json!({"x":-1, "y":5})).is_none());
    assert_eq!(
        operation(&json!({"action":"scroll","direction":"up","index":4})).as_deref(),
        Some("在界面元素 4向上滚动")
    );
    assert!(text(
        &json!({"toolName":"write","callId":"c"}),
        &json!({"name":"write","callId":"c","arguments":{"file_path":"a\nb"}})
    )
    .is_none());
}
