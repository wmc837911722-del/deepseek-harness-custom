//! Decisions about native desktop tools. The host keeps native permissions,
//! setup, window data and rendering of literal calls to the UI adapter.
use super::{list, teams::head, text, units};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

fn app_allowed(app: &Value, capture: bool) -> Result<(), String> {
    let id = text(app);
    let normalized = id.to_ascii_lowercase();
    if id.len() > 180
        || !id.contains('.')
        || !id
            .split('.')
            .all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    {
        return Err(if capture {
            "截图只接收 app 参数，请提供准确的 macOS bundle ID。"
        } else {
            "需要准确的 macOS bundle ID。"
        }
        .into());
    }
    if normalized.contains("wechat")
        || normalized.contains("weixin")
        || normalized == "com.tencent.mm"
    {
        return Err("个人微信不支持桌面操作或截图。".into());
    }
    Ok(())
}

fn coordinate(n: &Value) -> bool {
    matches!(n.as_u64(), Some(0..=20000))
}
fn position(a: &Value) -> Result<Value, String> {
    if coordinate(&a["index"]) && a.get("x").is_none() && a.get("y").is_none() {
        return Ok(a["index"].clone());
    }
    if a.get("index").is_none() && coordinate(&a["x"]) && coordinate(&a["y"]) {
        return Ok(json!([a["x"], a["y"]]));
    }
    Err("请提供界面元素编号，或同时提供 x 和 y。".into())
}

fn single_line(v: &Value, limit: usize) -> bool {
    let s = text(v);
    !s.trim().is_empty() && units(s) <= limit && !s.bytes().any(|b| b.is_ascii_control())
}

fn step(a: &Value) -> Result<Value, String> {
    static KEY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_]+(?:\+[a-zA-Z0-9_]+){0,4}$").unwrap());
    app_allowed(&a["app"], false)?;
    match text(&a["action"]) {
        "observe" => Ok(Value::Null),
        "click" => position(a),
        "type" if single_line(&a["text"], 4000) => Ok(Value::Null),
        "type" => Err("请输入一段非空的单行文本，提交请另行操作。".into()),
        "key" if text(&a["key"]).len() <= 48 && KEY.is_match(text(&a["key"])) => Ok(Value::Null),
        "key" => Err("请提供一个有效的快捷键。".into()),
        "scroll" if matches!(text(&a["direction"]), "up" | "down" | "left" | "right") => {
            position(a)
        }
        "scroll" => Err("请提供有效的滚动方向。".into()),
        "drag" if ["x", "y", "toX", "toY"].iter().all(|k| coordinate(&a[*k])) => Ok(Value::Null),
        "drag" => Err("请提供拖动的起点和终点坐标。".into()),
        _ => Err("不支持的 Codex 桌面操作。".into()),
    }
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    match op {
        "operator" => {
            static BOT: LazyLock<Regex> =
                LazyLock::new(|| Regex::new("^bot-[a-z0-9-]{1,36}$").unwrap());
            let id = &a["binding"]["botId"];
            if a["binding"]["version"] != 1 || !BOT.is_match(text(id)) {
                return Ok(Value::Null);
            }
            let roster = list(&a["roster"]);
            Ok(json!(roster
                .iter()
                .position(|b| b["id"] == *id)
                .filter(|&i| head(roster, &roster[i]) == Some(i))))
        }
        "capture" => {
            if a["singleApp"] != true {
                return Err("截图只接收 app 参数，请提供准确的 macOS bundle ID。".into());
            }
            app_allowed(&a["app"], true)?;
            Ok(Value::Null)
        }
        "step" => step(a),
        "check" => {
            if a["action"] != "observe" {
                let previous = &a["previous"];
                if !previous.is_object()
                    || previous["id"] != a["observation"]
                    || previous["app"] != a["app"]
                    || !matches!((previous["expires"].as_u64(),a["now"].as_u64()),(Some(expires),Some(now)) if expires>=now)
                {
                    return Err("请先在当前任务中观察这个应用，获得最新的界面观察标识。".into());
                }
                if !single_line(&a["purpose"], 160) {
                    return Err("请说明要操作的界面控件和这一步的预期效果。".into());
                }
            }
            Ok(Value::Null)
        }
        "approval" => Ok(json!(
            a["mode"] == "form"
                && a["schema"] == "object"
                && a["fieldCount"] == 0
                && a["kind"] == "mcp_tool_call"
                && a["connector"] == "computer-use"
                && a["tool"] == a["expected"]
                && !text(&a["app"]).is_empty()
                && text(&a["app"]).eq_ignore_ascii_case(text(&a["requested"]))
        )),
        _ => Err("Unknown desktop operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unrelated_or_private_apps_do_not_receive_capabilities() {
        assert!(step(&json!({"app":"com.tencent.WeChat","action":"observe"})).is_err());
        assert!(step(&json!({"app":"com.tencent.mm","action":"click","x":1,"y":2})).is_err());
        assert!(
            step(&json!({"app":"com.example.fixture","action":"click","x":1,"y":2,"index":1}))
                .is_err()
        );
        assert_eq!(
            step(&json!({"app":"com.example.fixture","action":"click","index":7})).unwrap(),
            7
        );
    }
}
