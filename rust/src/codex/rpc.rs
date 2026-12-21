use super::*;

fn inject(items: &Value) -> Output {
    if !(1..=32).contains(&array(items).len()) {
        return Err(fault(
            "INVALID_REQUEST",
            "Codex injection requires a bounded set of trusted developer messages.",
        ));
    }
    let mut bytes = 0;
    let mut messages = Vec::new();
    for item in array(items) {
        if item["type"] != "message"
            || item["role"] != "developer"
            || !(1..=32).contains(&array(&item["content"]).len())
        {
            return Err(fault(
                "INVALID_REQUEST",
                "Only trusted Harness developer messages may be injected into Codex.",
            ));
        }
        let mut content = Vec::new();
        for block in array(&item["content"]) {
            if block["type"] != "input_text" || !block["text"].is_string() {
                return Err(fault(
                    "INVALID_REQUEST",
                    "Injected Codex developer messages may contain text only.",
                ));
            }
            bytes += text(&block["text"]).len();
            if bytes > 512 * 1024 {
                return Err(fault(
                    "INVALID_REQUEST",
                    "Injected Codex developer text exceeds the message limit.",
                ));
            }
            content.push(pick(block, &["type", "text"]));
        }
        messages.push(json!({"type":"message","role":"developer","content":content}));
    }
    Ok(Value::Array(messages))
}
fn validate_config(a: &Value) -> Output {
    let config = &a["config"];
    if !config["mcp_servers"]
        .as_object()
        .is_some_and(|servers| servers.values().all(|s| s["enabled"] == false))
        || config["model_catalog_json"] != a["catalog"]
        || config["model_provider"] != "openai"
    {
        return Err(fault(
            "INVALID_CONFIG",
            "The Codex app-server did not apply the isolated model and tool configuration.",
        ));
    }
    Ok(Value::Null)
}

fn thread_params(a: &Value) -> Value {
    let mut params = pick(
        a,
        &[
            "cwd",
            "model",
            "serviceTier",
            "baseInstructions",
            "developerInstructions",
        ],
    );
    params["modelProvider"] = json!("openai");
    params["approvalPolicy"] = json!("never");
    params["sandbox"] = json!("read-only");
    if a["method"] == "thread/start" {
        params["ephemeral"] = json!(false);
    } else {
        params["threadId"] = a["threadId"].clone();
        params["excludeTurns"] = json!(true);
    }
    params
}

fn validate_thread(a: &Value) -> Output {
    let result = &a["result"];
    let thread = &result["thread"];
    if !valid_id(&thread["id"]) || (a.get("threadId").is_some() && thread["id"] != a["threadId"]) {
        return Err(fault(
            "INVALID_RESPONSE",
            "Codex did not return the requested thread identity.",
        ));
    }
    if thread["ephemeral"] != false
        || result["approvalPolicy"] != "never"
        || result["sandbox"]["type"] != "readOnly"
        || result["sandbox"]["networkAccess"] == true
        || result["modelProvider"] != "openai"
        || result["cwd"] != a["workspace"]
    {
        return Err(fault(
            "INVALID_CONFIG",
            "Codex did not honor the persistent thread policy.",
        ));
    }
    Ok(thread["id"].clone())
}

fn turn_params(a: &Value) -> Output {
    let mut params = pick(a, &["threadId", "input", "model", "effort", "outputSchema"]);
    params["serviceTierForTurn"] = if a["serviceTier"].is_null() {
        json!("default")
    } else {
        a["serviceTier"].clone()
    };
    params["approvalPolicy"] = json!("never");
    params["sandboxPolicy"] = json!({"type":"readOnly","networkAccess":false});
    if params.to_string().len() > scheduler::FRAME_BYTES as usize - 256 {
        return Err(fault(
            "INVALID_REQUEST",
            "Codex app-server turn input exceeds the message limit.",
        ));
    }
    Ok(params)
}

fn normalize(input: &Value, windows: bool) -> Output {
    if array(input).is_empty() {
        return Err(fault("INVALID_REQUEST", "Codex turn input is required."));
    }
    let mut entries = Vec::new();
    for item in array(input) {
        let path = text(&item["path"]);
        let ext = path
            .rsplit(['/', '\\'])
            .next()
            .and_then(|s| s.rsplit_once('.'))
            .filter(|(stem, _)| !stem.is_empty())
            .map(|(_, s)| s.to_ascii_lowercase());
        if item["type"] == "text" && item["text"].is_string() {
            entries.push(pick(item, &["type", "text"]));
        } else if item["type"] == "localImage"
            && (if windows {
                windows::local(path)
            } else {
                path.starts_with('/')
            })
            && matches!(
                ext.as_deref(),
                Some("png" | "jpg" | "jpeg" | "webp" | "gif")
            )
        {
            entries.push(pick(item, &["type", "path"]));
        } else {
            return Err(fault(
                "INVALID_REQUEST",
                "Codex accepts text and local images staged in the trusted image directory.",
            ));
        }
    }
    Ok(Value::Array(entries))
}

fn thread_event(method: &str) -> bool {
    matches!(
        method,
        "thread/goal/updated" | "thread/goal/cleared" | "thread/status/changed"
    )
}
fn turn_id(event: &Value) -> &Value {
    let params = &event["params"];
    if text(&event["method"]).starts_with("turn/") {
        &params["turn"]["id"]
    } else {
        &params["turnId"]
    }
}
fn decode(frame: &str) -> Output {
    let message: Value = serde_json::from_str(frame)
        .map_err(|_| fault("INVALID_RESPONSE", "Codex app-server sent invalid JSON."))?;
    if !message.is_object() {
        return Err(fault(
            "INVALID_RESPONSE",
            "Codex app-server sent an invalid message.",
        ));
    }
    if let Some(id) = message.get("id") {
        if message["method"].is_string() {
            // Native requests must never delegate tools or credentials to Harness.
            return Ok(
                json!({"deny":{"id":id,"error":{"code":-32601,"message":"Harness does not support this server request."}}}),
            );
        }
        let mut reply = pick(&message, &["id", "result"]);
        if truthy(&message["error"]) {
            let status = message["error"]["code"]
                .as_i64()
                .filter(|n| n.unsigned_abs() <= MAX_SAFE)
                .map(|n| format!(" ({n})"))
                .unwrap_or_default();
            reply["rejection"] = json!(status);
        } else if message.get("result").is_none() {
            reply["error"] = fault(
                "INVALID_RESPONSE",
                "Codex app-server sent an incomplete response.",
            );
        }
        return Ok(reply);
    }
    let method = text(&message["method"]);
    let params = &message["params"];
    if !valid_id(&params["threadId"]) {
        return Ok(Value::Null);
    }
    let thread = thread_event(method);
    if !thread {
        if !matches!(
            method,
            "turn/started"
                | "turn/completed"
                | "item/started"
                | "item/completed"
                | "item/agentMessage/delta"
                | "item/reasoning/summaryTextDelta"
                | "item/reasoning/textDelta"
                | "thread/tokenUsage/updated"
                | "thread/compacted"
                | "error"
        ) || !valid_id(turn_id(&message))
        {
            return Ok(Value::Null);
        }
        if method == "turn/completed"
            && !matches!(
                text(&params["turn"]["status"]),
                "completed" | "failed" | "interrupted"
            )
        {
            return Ok(Value::Null);
        }
    }
    Ok(json!({"threadEvent":thread,"event":pick(&message,&["method","params"])}))
}

pub(super) fn background(a: &Value) -> Value {
    let method = text(&a["method"]);
    let allowed = a["allowed"] == true;
    if thread_event(method) {
        return json!({"thread":allowed});
    }
    let mut action = json!({});
    if method == "turn/started" {
        if a["previous"] == a["turnId"] {
            return action;
        }
        if !allowed || truthy(&a["previous"]) || a["unsettled"] == true {
            return json!({"interrupt":true});
        }
        action["start"] = json!(true);
    } else if a["previous"] != a["turnId"] {
        return action;
    }
    action["publish"] = json!(allowed || method == "turn/completed");
    action["complete"] = json!(method == "turn/completed");
    action
}

fn compact(a: &Value) -> Output {
    let event = &a["event"];
    let id = turn_id(event);
    let method = text(&event["method"]);
    let marker = method == "thread/compacted"
        || (method == "item/completed" && event["params"]["item"]["type"] == "contextCompaction");
    let turn = if !truthy(&a["turnId"]) && (method == "turn/started" || marker) {
        id
    } else {
        &a["turnId"]
    };
    if turn != id {
        return Ok(json!({"background":true}));
    }
    let compacted = marker || truthy(&a["compacted"]);
    let completed = method == "turn/completed";
    let success = compacted && event["params"]["turn"]["status"] == "completed";
    Ok(json!({"turnId":turn,"compacted":compacted,"completed":completed,"success":success}))
}

pub(super) fn dispatch(a: &Value) -> Output {
    match text(&a["op"]) {
        "inject" => inject(&a["items"]),
        "validId" => Ok(json!(valid_id(&a["id"]))),
        "config" => validate_config(a),
        "threadParams" => Ok(thread_params(a)),
        "threadResult" => validate_thread(a),
        "turnParams" => turn_params(a),
        "normalize" => normalize(&a["input"], a["windows"] == true),
        "decode" => decode(text(&a["frame"])),
        "background" => Ok(background(a)),
        "compact" => compact(a),
        "goal" => {
            let active = a["status"] == "active";
            let unsettled = truthy(&a["status"]) && !active;
            let wants = truthy(&a["allowContinuation"]) && (active || a.get("status").is_none());
            Ok(json!({"stop":unsettled,"watch":wants}))
        }
        _ => Err(fault("INVALID_REQUEST", "Unknown Codex RPC operation.")),
    }
}
