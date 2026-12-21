use crate::contact_handle as handle;
use serde_json::{json, Value};
use std::collections::HashSet;

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn args<'a>(bot: &'a Value, ctx: &Value) -> Option<&'a [Value]> {
    list(&bot["apps"]).iter().find_map(|app| {
        let config = &app["config"];
        let (script, rest) = config["args"].as_array()?.split_first()?;
        (app["enabled"] == true
            && app["serverName"] == "secretary"
            && app["template"] == "mcp-stdio"
            && config["command"] == ctx["python"]
            && script == &ctx["server"])
            .then_some(rest)
    })
}
fn contact<'a>(bot: &'a Value, ctx: &Value) -> Option<&'a str> {
    let [mode, id] = args(bot, ctx)? else {
        return None;
    };
    let id = id.as_str()?;
    (mode == "context" && !id.is_empty() && bot["handle"] == handle(id)).then_some(id)
}
fn provision(bot: &Value, ctx: &Value) -> bool {
    matches!(args(bot,ctx), Some([mode]) if mode=="provision")
}
fn coordinator(ctx: &Value) -> Result<usize, String> {
    let teams = list(&ctx["teams"]);
    let known: HashSet<_> = teams.iter().filter_map(|t| t["id"].as_str()).collect();
    let staff = list(&ctx["bots"])
        .iter()
        .enumerate()
        .filter(|(_, b)| known.contains(text(&b["team"])));
    let mut depts: HashSet<_> = staff
        .clone()
        .filter(|(_, b)| {
            contact(b, ctx).is_some() || (b["handle"] == ctx["coordinator"] && provision(b, ctx))
        })
        .map(|(_, b)| text(&b["team"]))
        .collect();
    if depts.is_empty() {
        depts.extend(
            teams
                .iter()
                .filter(|t| {
                    t["name"].as_object().is_some_and(|names| {
                        names
                            .values()
                            .any(|n| n == "联系人助理" || n == "Contact Assistants")
                    })
                })
                .filter_map(|t| t["id"].as_str()),
        );
    }
    let leads: Vec<_> = staff
        .filter(|(_, b)| {
            depts.contains(text(&b["team"])) && b["lead"] == true && b["role"] != "primary"
        })
        .collect();
    if let [(index, lead)] = leads.as_slice() {
        if depts.len() == 1 && provision(lead, ctx) {
            return Ok(*index);
        }
    }
    Err("协调员的联系人绑定工具未就绪。".into())
}
fn model(ctx: &Value) -> Result<Value, String> {
    let provider = text(&ctx["provider"]).trim();
    let model = text(&ctx["model"]).trim();
    let effort = text(&ctx["effort"]).trim();
    if provider.is_empty() && model.is_empty() && effort.is_empty() {
        return Ok(Value::Null);
    }
    if provider.is_empty() || model.is_empty() {
        return Err(
            "指定新 Bot 模型时须同时设置 HARNESS_SECRETARY_PROVIDER 和 HARNESS_SECRETARY_MODEL。"
                .into(),
        );
    }
    if provider.encode_utf16().count() > 200 || model.encode_utf16().count() > 200 {
        return Err("供应商和型号各自不能超过 200 个 UTF-16 代码单元。".into());
    }
    let mut result = json!({"provider":provider,"model":model});
    if !effort.is_empty() {
        if effort.len() > 32
            || !effort
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
        {
            return Err(
                "HARNESS_SECRETARY_REASONING 仅允许 1 到 32 位小写英文字母、数字、下划线或连字符。"
                    .into(),
            );
        }
        result["reasoningEffort"] = json!(effort);
    }
    Ok(result)
}
fn verify(ctx: &Value) -> Result<Value, String> {
    let bot = &ctx["bot"];
    if !ctx["requested"].is_null() && ctx["actual"] != ctx["requested"] {
        return Err(
            "Harness 返回的模型配置与新建时指定的配置不一致，请在 Bots 中核对该联系人 Bot。".into(),
        );
    }
    if bot["team"] != ctx["team"]
        || bot["role"] != "bot"
        || (!bot["lead"].is_null() && bot["lead"] != false)
        || contact(bot, ctx).is_none_or(|id| id != ctx["id"])
    {
        return Err("标识已被其他 Bot 使用，未更新现有 Bot。".into());
    }
    for required in list(&ctx["required"]) {
        let name = text(&required["name"]);
        let enabled: Vec<_> = list(&ctx["skills"])
            .iter()
            .filter(|s| s["name"] == name && s["enabled"] == true)
            .collect();
        if !matches!(enabled.as_slice(), [s] if s["source"]=="import" && s["linked"]==true && s["dir"]==required["dir"] && required["present"]==true)
        {
            return Err(format!(
                "该联系人 Bot 缺少可用的 {name} 技能，请在 Bots 中核对。"
            ));
        }
    }
    Ok(Value::Null)
}
fn updates(ctx: &Value) -> Result<Value, String> {
    let bots = list(&ctx["bots"]);
    let lead = &bots[coordinator(ctx)?];
    let mut changes = json!({});
    for bot in bots {
        if bot["team"] != lead["team"] {
            continue;
        }
        let policy = if bot["id"] == lead["id"] {
            text(&ctx["leadPolicy"])
        } else if bot["role"] == "bot" && bot["lead"] != true && contact(bot, ctx).is_some() {
            text(&ctx["contactPolicy"])
        } else {
            continue;
        };
        let previous = text(&bot["persona"]);
        if !previous.contains(policy) {
            let sep = if previous.is_empty() { "" } else { "\n\n" };
            changes[text(&bot["id"])] = json!(format!("{previous}{sep}{policy}"));
        }
    }
    Ok(changes)
}
/// Pick an existing contact by its stable handle. A duplicate is not a valid binding.
fn provision_plan(ctx: &Value) -> Result<Value, String> {
    let bots = list(&ctx["bots"]);
    let team = &bots[coordinator(ctx)?]["team"];
    let id = text(&ctx["contact"]["id"]);
    let label = text(&ctx["contact"]["name"]);
    if id.trim().is_empty() || label.trim().is_empty() {
        return Err("未能确认联系人身份。".into());
    }
    let alias = handle(id);
    let mut matches = bots
        .iter()
        .enumerate()
        .filter(|(_, bot)| bot["handle"] == alias);
    let existing = matches.next().map(|(index, _)| index);
    if matches.next().is_some() {
        return Err("存在多个同标识 Bot，未更新现有 Bot。".into());
    }
    if let Some(index) = existing {
        return Ok(json!({"existing":index,"handle":alias,"team":team}));
    }
    let requested = model(ctx)?;
    let mut units = 0;
    let name: String = format!("联系人助理 · {label}")
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 60
        })
        .collect();
    Ok(json!({"handle":alias,"team":team,"create":{
        "team":team,"name":name,"handle":alias,"role":"bot","model":requested,
        "bio":"对应微信联系人的聊天分析与回复建议"
    }}))
}

fn context_request(args: &Value) -> Result<Value, String> {
    let invalid =
        "请指定 1 到 50 条记录。可按 video 或 voice 筛选，或用本会话的 mediaRef 单独取一条媒体。";
    let fields = args.as_object().ok_or(invalid)?;
    let limit = fields
        .get("limit")
        .map_or(Some(30), Value::as_u64)
        .ok_or(invalid)?;
    let images = fields
        .get("include_images")
        .map_or(Some(true), Value::as_bool)
        .ok_or(invalid)?;
    let kind = fields.get("media_kind");
    let reference = fields.get("media_ref").or_else(|| fields.get("photo_ref"));
    if fields.keys().any(|k| {
        !matches!(
            k.as_str(),
            "limit"
                | "include_images"
                | "media_kind"
                | "media_ref"
                | "photo_ref"
                | "transcribe_voice"
        )
    }) || !(1..=50).contains(&limit)
        || fields
            .get("transcribe_voice")
            .is_some_and(|v| !v.is_boolean())
        || kind.is_some_and(|v| !matches!(text(v), "video" | "voice"))
        || (fields.contains_key("photo_ref") && (!images || fields.contains_key("media_ref")))
        || reference
            .is_some_and(|v| kind.is_some() || !(1..=1024).contains(&text(v).chars().count()))
    {
        return Err(invalid.into());
    }
    Ok(
        json!({"limit":limit,"include_images":images,"photo_ref":reference,"media_kind":kind,"transcribe_voice":args["transcribe_voice"]}),
    )
}

fn attachments(ctx: &Value) -> Result<Value, String> {
    let rows = list(&ctx["messages"]);
    let count = ctx["count"].as_u64().unwrap_or_default();
    let mut used = HashSet::new();
    let mut actions = vec![];
    for (i, row) in rows.iter().enumerate() {
        if row["imageIndex"].is_null() {
            continue;
        }
        let index = row["imageIndex"]
            .as_u64()
            .filter(|n| *n > 0 && *n <= count && used.insert(*n))
            .ok_or("消息与媒体编号不一致。")?;
        let normalize = row["messageType"] != "video" && row["videoFile"] != true;
        actions.push(json!([i, index - 1, normalize]));
    }
    Ok(json!(actions))
}

pub(super) fn dispatch(op: &str, ctx: Value) -> Result<Value, String> {
    match op {
        "provisionPlan" => provision_plan(&ctx),
        "context" => context_request(&ctx["args"]),
        "attachments" => attachments(&ctx),
        "provisionName" => {
            let name = text(&ctx["args"]["name"]).trim();
            if ctx["args"].as_object().is_none_or(|m| m.len() != 1)
                || !(1..=100).contains(&name.chars().count())
            {
                return Err("请提供一个微信联系人的姓名、备注或微信号。".into());
            }
            Ok(json!(name))
        }
        "args" => Ok(json!(args(&ctx["bot"], &ctx))),
        "bound" => Ok(json!(contact(&ctx["bot"], &ctx))),
        "coordinator" => Ok(json!(coordinator(&ctx)?)),
        "updates" => updates(&ctx),
        "handle" => Ok(json!(handle(text(&ctx["id"])))),
        "model" => model(&ctx),
        "verify" => verify(&ctx),
        _ => Err("Unknown secretary operation".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inherit_and_require_complete_explicit_model() {
        assert_eq!(model(&json!({})).unwrap(), Value::Null);
        assert!(model(&json!({"model":"custom"})).is_err());
        assert!(model(&json!({"provider":"x","model":"🚀".repeat(101)})).is_err());
        assert_eq!(
            model(&json!({"provider":"x","model":"new"})).unwrap()["model"],
            "new"
        );
    }
}
