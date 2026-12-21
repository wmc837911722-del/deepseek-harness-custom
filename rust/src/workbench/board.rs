//! Project index and projections. Only whitelisted fields may cross the UI
//! boundary. Transcript and PTY payloads stay in the host's bounded buffers.
use super::*;

fn matches_root(p: &V, root: &V) -> bool {
    p["path"] == root["path"] && p["key"] == root["key"]
}

fn add(a: &V) -> Answer {
    let root = &a["root"];
    if let Some(p) = list(&a["projects"])
        .iter()
        .find(|p| p["path"] == root["path"])
    {
        require(matches_root(p, root), "原目录已被替换，请先移除旧项目")?;
        return Ok(json!({"id":p["id"]}));
    }
    let mut project = select(root, &["path", "key"]);
    extend(&mut project, &select(a, &["id", "name"]));
    Ok(json!({"id":a["id"],"project":project}))
}
fn forget(a: &V) -> Answer {
    let id = &a["projectId"];
    let rows = list(&a["projects"]);
    let sessions = list(&a["tabs"])
        .iter()
        .filter(|t| t["projectId"] == *id)
        .collect::<Vec<_>>();
    require(
        rows.iter().any(|p| p["id"] == *id) && !sessions.iter().any(|t| truth(&t["open"])),
        "请先关闭这个项目的所有会话",
    )?;
    Ok(
        json!({"projects":rows.iter().filter(|p|p["id"]!=*id).collect::<Vec<_>>(),
        "remove":sessions.iter().map(|s|&s["id"]).collect::<Vec<_>>() }),
    )
}
fn members(a: &V) -> V {
    let accounts = &a["accounts"];
    let tabs = list(&a["tabs"])
        .iter()
        .map(|s| {
            let mut tab = select(
                s,
                &[
                    "id",
                    "projectId",
                    "agent",
                    "mode",
                    "title",
                    "model",
                    "effort",
                    "fast",
                    "open",
                    "status",
                    "updated",
                    "rev",
                    "saveError",
                    "hasHistory",
                    "active",
                ],
            );
            if truth(&s["acpLabel"]) {
                tab["model"] = s["acpLabel"].clone()
            }
            tab["canResume"] = json!(primary(&s["agent"]) && uuid(&s["native"]));
            if s["profile"] == "system" {
                tab["profileName"] = json!("系统默认")
            } else if let Some(p) = list(&accounts["profiles"])
                .iter()
                .find(|p| p["agent"] == s["agent"] && p["id"] == s["profile"])
            {
                tab["profileName"] = p["name"].clone()
            }
            tab
        })
        .collect::<Vec<_>>();
    let projects = list(&a["projects"])
        .iter()
        .map(|p| select(p, &["id", "name", "path"]))
        .collect::<Vec<_>>();
    let agents = list(&a["agents"])
        .iter()
        .map(|p| select(p, &["id", "name", "terminal", "chat", "reason"]))
        .collect::<Vec<_>>();
    json!({"projects":projects,"agents":agents,"tabs":tabs})
}
fn view(a: &V) -> V {
    let view = &a["view"];
    let s = &a["session"];
    let reset = a["reset"] == true;
    if s["open"] != true || (!reset && view["rev"] == s["rev"]) {
        return V::Null;
    }
    if s["mode"] == "chat" {
        return select(s, &["rev", "truncated"]);
    }
    let offset = if reset || view["generation"] != s["generation"] {
        0
    } else {
        view["end"].as_u64().unwrap_or_default()
    };
    let start = s["end"]
        .as_u64()
        .unwrap_or_default()
        .saturating_sub(a["length"].as_u64().unwrap_or_default());
    json!({"rev":s["rev"],"generation":s["generation"],"end":s["end"],"skip":offset.saturating_sub(start),"lost":offset<start})
}

pub(super) fn dispatch(op: &str, a: &V) -> Answer {
    match op {
        "add" => add(a),
        "forget" => forget(a),
        "members" => Ok(members(a)),
        "view" => Ok(view(a)),
        "index" => {
            require(
                a["version"] == 1 && a["projects"].is_array() && a["sessions"].is_array(),
                "工作台数据版本不匹配",
            )?;
            Ok(
                json!({"projects":a["projects"],"sessions":list(&a["sessions"]).iter().filter(|id|uuid(id)).collect::<Vec<_>>()}),
            )
        }
        "same" => {
            require(
                matches_root(&a["project"], &a["current"]),
                "项目路径已变更，请重新选择目录",
            )?;
            Ok(V::Null)
        }
        "source" => {
            let live = list(&a["live"]);
            require(!live.is_empty(), "助手已断开")?;
            let project = list(&a["projects"])
                .iter()
                .find(|p| matches_root(p, &a["root"]));
            Ok(project
                .and_then(|p| live.iter().find(|s| s["projectId"] == p["id"]))
                .map(|s| s["id"].clone())
                .unwrap_or_default())
        }
        "probe" => {
            if a["result"]["state"] == "unknown" && a["live"] == true {
                Ok(
                    json!({"state":"connected","viaSession":true,"detail":"当前 CLI 会话已成功回复。","checkedAt":a["now"]}),
                )
            } else {
                Ok(a["result"].clone())
            }
        }
        _ => Err("Unknown board operation".into()),
    }
}
