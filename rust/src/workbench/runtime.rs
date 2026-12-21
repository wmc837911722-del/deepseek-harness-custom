//! Live process lifecycle policy. Callers retain only IO handles, promises,
//! timers and opaque host references. Reply bodies never enter this router.
use super::*;

fn reply(a: &V) -> Answer {
    if a["active"] != true {
        // An established ACP session may announce a changed model between turns.
        return Ok(json!(if a["models"] == true
            && a.get("id").is_none()
            && a["method"] == "session/update"
            && a["update"] == "config_option_update"
        {
            "event"
        } else {
            "ignore"
        }));
    }
    let claude = a["agent"] == "claude" && a["kind"] == "control_response";
    let pending = &a["pending"];
    if claude {
        let expected = pending.to_string();
        if pending.is_null() || strval(&a["requestId"]) != expected {
            return Ok(json!("ignore"));
        }
    } else if pending.is_null() || a["id"] != *pending || truth(&a["method"]) {
        return Ok(json!("event"));
    }
    Ok(json!(if a["cancelled"] == true {
        "close"
    } else if claude {
        "control"
    } else {
        "response"
    }))
}

fn restored(a: &V) -> Answer {
    let row = &a["row"];
    if row["id"] != a["id"] || !list(&a["projects"]).contains(&row["projectId"]) {
        return Ok(V::Null);
    }
    // A stale launcher or malformed transcript must not prevent other tabs
    // opening or supply a different agent, executable, or account on resume.
    let mode = strval(&row["mode"]);
    let agent = &row["agent"];
    let profile = &row["profile"];
    if !matches!(mode, "chat" | "terminal")
        || !(provider(agent) || agent == "dsh" || agent == "shell" && mode == "terminal")
        || !(profile.is_null() || profile == "system" || primary(agent) && uuid(profile))
        || row.get("itemSizes").is_some_and(|sizes| {
            !sizes.is_array() || list(sizes).iter().any(|item| item.as_u64().is_none())
        })
    {
        return Ok(V::Null);
    }
    Ok(
        json!({"interrupted":if row["interrupted"]==true{json!("上次运行已中断，未自动重试。")}else{V::Null}}),
    )
}

// Synchronous menu snapshots must remain available while the host is asleep.
// Compile the finite policy once at bundle time. The renderer holds a tiny
// lookup table, without loading a second Wasm module, process or HTTP client.
fn renderer_policy() -> V {
    let detection = ["error", "pending", "running"];
    let runtime = ["missing", "installed"];
    let mut states = serde_json::Map::new();
    for enabled in [false, true] {
        for installed in [false, true] {
            for detected in detection.into_iter().chain([""]) {
                for stage in runtime.into_iter().chain([""]) {
                    let state = match (enabled, detected, installed, stage) {
                        (false, _, _, _) => "disabled",
                        (_, "error", _, _) => "error",
                        (_, "pending" | "running", _, _) => "pending",
                        (_, _, false, _) | (_, _, _, "missing") => "missing",
                        (_, _, _, "installed") => "offline",
                        _ => "",
                    };
                    let key = format!(
                        "{}{}:{detected}:{stage}",
                        u8::from(enabled),
                        u8::from(installed)
                    );
                    states.insert(key, json!(state));
                }
            }
        }
    }
    json!({
        "catalog":{"detection":detection,"runtime":runtime,"states":states,
            "aliases":{"claude-code":"claude"},"exclude":["dsh"],
            "proofFields":["id","version","command","checkedAt"],"expiryMs":300000,
            "auth":{"true":"connected","false":"signedOut"},"unverified":"unknown",
            "details":{"disabled":"请先在 Codingns4DSH 中启用此助手。","error":"检测失败，请刷新重试。",
                "missing":"本机未检测到此助手。安装后请刷新列表。","offline":"已安装，尚未连接到本机运行时。"}},
        "accounts":{"concurrency":4,"refreshMs":60000,"focusMs":120000,"ready":"connected"},
        "input":{"busy":["sending","submitting","adjudicating"],"allowed":"plain","commandPrefix":"/","maxAttachments":0,
            "access":["workspace-write","danger-full-access","auto","read-only"],"readOnly":"read-only","readOnlyAgents":["codex"]},
        "models":{"refreshMs":60000,"native":["deepseek-account","deepseek-official"],"automatic":"@cli-default"}
    })
}

pub(super) fn dispatch(op: &str, a: &V) -> Answer {
    match op {
        "renderer" => Ok(renderer_policy()),
        "limits" => Ok(
            json!({"requestMs":60000,"approvalMs":600000,"cancelMs":1800,"preparedMs":30000,
            "maxViews":4,"httpBytes":524288,"pipeBytes":16*1024*1024,"terminalBytes":1024*1024,
            "probeMs":12000,"modelsMs":10000,"accountDrainMs":3500,"accountMs":5000,"accountBytes":512*1024,"killGraceMs":1000}),
        ),
        "restore" => restored(a),
        "idle" => Ok(json!(if a == "terminal" { "stopped" } else { "idle" })),
        "reply" => reply(a),
        "finish" => {
            let mut events = Vec::new();
            if a["cancelled"] == true {
                events.push(json!({"type":"status","text":"已停止"}));
            } else if let Some(message) = a["error"].as_str() {
                events.push(json!({"type":"error","text":head(message,3000)}));
            }
            events.push(json!({"type":"done"}));
            Ok(json!(events))
        }
        "disconnected" => Ok(
            json!({"type":"status","text":"助手进程已断开。已完成的消息不会重发，下一次发送时尝试重新连接。"}),
        ),
        "expired" => {
            Ok(json!({"type":"status","text":"审批等待超过 10 分钟，已拒绝本次操作","allow":false}))
        }
        "launch" => Ok(json!(if a["cancelled"] == true || a["disposed"] == true {
            "finish"
        } else if a["connected"] == true {
            "prompt"
        } else {
            "init"
        })),
        "cancel" => Ok(json!({
            "cancel":a["active"] == true && a["cancelled"]!=true,
            "connected":a["connected"]==true,"allow":false,
        })),
        "send" => {
            require(a["disposed"] != true, "会话已关闭")?;
            require(a["active"] != true, "请等待当前回复完成")?;
            require(!strval(&a["text"]).trim().is_empty(), "请输入消息")?;
            Ok(json!(a["connected"] != true && truth(&a["draining"])))
        }
        "respond" => {
            require(
                a["known"] == true && a["active"] == true && a["cancelled"] != true,
                "审批已失效",
            )?;
            Ok(json!(a["allow"] == true))
        }
        "done" => Ok(json!(
            truth(&a["cancelled"])
                || truth(&a["failed"])
                || truth(&a["pending"])
                || truth(&a["approvals"])
        )),
        "models" => {
            let current =
                a["active"] == a["profile"] && primary(&a["agent"]) && a["closed"] != true;
            match strval(&a["phase"]) {
                "admit" => require(current, "账户配置无效，请检查本机账户目录。")?,
                "probe" => require(
                    current && a["state"] == "connected",
                    "账户配置无效，请检查本机账户目录。",
                )?,
                "run" => return Ok(json!(current && a["aborted"] != true)),
                "accept" => require(
                    current && a["aborted"] != true && a["result"] == true,
                    "暂时无法读取 CLI 模型",
                )?,
                _ => return Err("未知目录阶段".into()),
            }
            Ok(json!(
                a["previous"].is_string() && a["previous"] == a["signature"]
            ))
        }
        "confirmModels" => {
            require(
                a["closed"] != true && a["root"] == a["current"] && a["active"] == a["profile"],
                "工作区或账户已更改",
            )?;
            Ok(V::Null)
        }
        _ => Err("Unknown runtime operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interleaved_notifications_do_not_end_a_different_request() {
        assert_eq!(reply(&json!({"agent":"claude","kind":"control_response","active":true,"requestId":"2","pending":1})).unwrap(),"ignore");
        assert_eq!(
            reply(&json!({"method":"session/update","id":10,"active":true,"pending":10})).unwrap(),
            "event"
        );
        assert_eq!(
            reply(&json!({"id":10,"active":true,"cancelled":true,"pending":10})).unwrap(),
            "close"
        );
        assert_eq!(
            reply(
                &json!({"models":true,"update":"config_option_update","method":"session/update"})
            )
            .unwrap(),
            "event"
        );
    }
}
