use super::*;

pub(super) const FAST_TIER: &str = "priority";
pub(super) const ENVIRONMENT: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "USERPROFILE",
    "SystemRoot",
    "LOCALAPPDATA",
    "APPDATA",
    "PATHEXT",
    "CODEX_HOME",
    "CODEX_API_KEY",
    "OPENAI_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];
const DISABLED: &[&str] = &[
    "hooks",
    "plugins",
    "apps",
    "shell_tool",
    "unified_exec",
    "view_image",
    "memories",
    "image_generation",
    "multi_agent",
    "multi_agent_v2",
    "in_app_browser",
    "sleep_tool",
    "code_mode",
    "workspace_dependencies",
];
const CONFIG: &[&str] = &[
    "model_provider=\"openai\"",
    "web_search=\"disabled\"",
    "project_doc_max_bytes=0",
    "skills.include_instructions=false",
    "tools.update_plan.enabled=false",
    "tools.experimental_request_user_input.enabled=false",
    "check_for_update_on_startup=false",
    "include_environment_context=false",
    "include_permissions_instructions=false",
    "include_collaboration_mode_instructions=false",
];

fn cli_args(a: &Value) -> Value {
    let mut args: Vec<String> = vec!["--no-daemon".into()];
    let native = a["native"] == true;
    let mut config = CONFIG.to_vec();
    if native {
        args.extend(["app-server", "--stdio", "--enable", "goals"].map(String::from));
        config.extend([
            "approval_policy=\"never\"",
            "sandbox_mode=\"read-only\"",
            "sandbox_workspace_write.network_access=false",
            "mcp_servers={}",
            "history.persistence=\"save-all\"",
            "allow_login_shell=false",
            "shell_environment_policy.inherit=\"none\"",
        ]);
    } else {
        args.extend(
            [
                "-a",
                "never",
                "exec",
                "--ignore-user-config",
                "--ignore-rules",
                "--skip-git-repo-check",
                "--ephemeral",
                "-C",
                text(&a["cwd"]),
                "-s",
                "read-only",
                "--model",
                text(&a["slug"]),
            ]
            .map(String::from),
        );
    }
    for feature in DISABLED.iter().copied().chain((!native).then_some("goals")) {
        args.extend(["--disable".into(), feature.into()]);
    }
    for option in config {
        args.extend(["-c".into(), option.into()]);
    }
    args.extend(["-c".into(), format!("model_catalog_json={}", a["catalog"])]);
    if !native {
        args.extend([
            "-c".into(),
            format!("model_instructions_file={}", a["instructions"]),
        ]);
        if a["effort"].is_string() {
            args.extend([
                "-c".into(),
                format!("model_reasoning_effort={}", a["effort"]),
            ]);
        }
        if truthy(&a["fast"]) {
            args.extend(["-c".into(), format!("service_tier=\"{FAST_TIER}\"")]);
        }
        for path in array(&a["images"]) {
            args.extend(["--image".into(), text(path).into()]);
        }
    }
    json!(args)
}

fn can_isolate(row: &Value) -> bool {
    ["shell_type", "tool_mode", "experimental_supported_tools"]
        .iter()
        .all(|k| row.get(k).is_some())
}
fn require_isolated(row: &Value) -> Result<(), Value> {
    if can_isolate(row) {
        Ok(())
    } else {
        Err(fault(
            "INVALID_CONFIG",
            "此型号缺少 Codex CLI 工具配置，无法隔离原生工具。请更新 CLI 或选择其他型号。",
        ))
    }
}
fn isolated(row: &Value) -> Output {
    require_isolated(row)?;
    let mut model = row.clone();
    // CLI metadata may force built-in tools even when the feature is disabled.
    for (key, value) in json!({
        "tool_mode":"direct","shell_type":"disabled","apply_patch_tool_type":null,
        "multi_agent_version":null,"experimental_supported_tools":[],"node_repl_disabled":true,
        "supports_search_tool":false,"supports_experimental_context":false,
        "include_skills_usage_instructions":false,"include_plugin_usage_instructions":false,
        "include_apps_usage_instructions":false
    })
    .as_object()
    .unwrap()
    {
        model[key] = value.clone();
    }
    Ok(model)
}
fn catalog_error(message: impl AsRef<str>) -> Value {
    fault("INVALID_CATALOG", message)
}
fn valid_model(row: &Value) -> bool {
    !text(&row["model"]).is_empty()
        && row["displayName"].is_string()
        && (row["defaultReasoningEffort"].is_null() || row["defaultReasoningEffort"].is_string())
        && row["supportedReasoningEfforts"]
            .as_array()
            .is_some_and(|items| {
                items
                    .iter()
                    .all(|e| !text(&e["reasoningEffort"]).is_empty())
            })
        && (row["serviceTiers"].is_null()
            || row["serviceTiers"]
                .as_array()
                .is_some_and(|tiers| tiers.iter().all(|t| t["id"].is_string())))
}
pub(super) fn catalog() -> Value {
    json!({
        "raw":["debug","models","-c",CONFIG[0]],"picker":["app-server","--stdio"],
        "initialize":{"id":1,"method":"initialize","params":{"clientInfo":{"name":"dsh_codex_cli","version":"0.3.0"}}}
    })
}

fn catalog_exit(a: &Value) -> Output {
    let picker = a["picker"] == true;
    if a["timedOut"] == true {
        return Err(fault(
            "TIMEOUT",
            if picker {
                "Timed out reading the Codex model picker."
            } else {
                "Timed out reading the Codex CLI model catalog."
            },
        ));
    }
    if a["oversized"] == true {
        return Err(catalog_error(if picker {
            "Codex model picker response exceeds 16 MiB."
        } else {
            "Codex CLI model catalog exceeds 16 MiB."
        }));
    }
    if !picker && a["code"] == 0 {
        return Ok(Value::Null);
    }
    let status = a["code"]
        .as_i64()
        .filter(|n| n.unsigned_abs() <= MAX_SAFE)
        .map(|n| format!(" (exit {n})"))
        .unwrap_or_default();
    let reason = if picker {
        "Codex closed its model picker before returning a model list"
    } else {
        "Could not read the Codex CLI model catalog"
    };
    Err(catalog_error(format!("{reason}{status}.")))
}

fn request_page(a: &Value, cursor: &Value) -> Output {
    let id = count(&a["id"])
        .filter(|n| *n < MAX_SAFE)
        .ok_or_else(|| catalog_error("Codex model picker request limit exceeded."))?
        + 1;
    let mut params = json!({"modelProvider":"openai","includeHidden":false,"limit":100});
    if !cursor.is_null() {
        params["cursor"] = cursor.clone();
    }
    Ok(json!({"id":id,"method":"model/list","params":params}))
}
fn page(a: &Value) -> Output {
    let msg: Value = serde_json::from_str(text(&a["line"]))
        .map_err(|_| catalog_error("Codex model picker returned an invalid JSON frame."))?;
    if !msg.is_object() {
        return Err(catalog_error(
            "Codex model picker returned an invalid message.",
        ));
    }
    if msg["id"] != a["id"] || truthy(&msg["method"]) {
        return Ok(Value::Null);
    }
    if truthy(&msg["error"]) {
        let code = msg["error"]["code"]
            .as_i64()
            .filter(|n| n.unsigned_abs() <= MAX_SAFE)
            .map(|n| format!(" (code {n})"))
            .unwrap_or_default();
        return Err(catalog_error(format!(
            "Codex model picker reported a JSON-RPC error{code}."
        )));
    }
    if a["id"] == 1 {
        return Ok(
            json!({"initialized":{"method":"initialized"},"request": request_page(a,&Value::Null)?,"models":[]}),
        );
    }
    let page = &msg["result"];
    let rows = page["data"]
        .as_array()
        .ok_or_else(|| catalog_error("Codex returned an invalid model list."))?;
    let visible: Vec<_> = rows.iter().filter(|r| !truthy(&r["hidden"])).collect();
    if !visible.iter().all(|r| valid_model(r)) {
        return Err(catalog_error(
            "Codex returned invalid metadata for a visible model.",
        ));
    }
    let cursor = &page["nextCursor"];
    if !cursor.is_null() && (text(cursor).is_empty() || array(&a["cursors"]).contains(cursor)) {
        return Err(catalog_error(
            "Codex returned an invalid pagination cursor.",
        ));
    }
    let mut result = json!({"models":visible});
    if !cursor.is_null() {
        result["request"] = request_page(a, cursor)?;
    }
    Ok(result)
}
fn has_fast(tiers: &Value) -> bool {
    array(tiers).iter().any(|tier| tier["id"] == FAST_TIER)
}
fn choose(a: &Value) -> Output {
    let id = &a["id"];
    if let Some(entry) = a.get("prepared") {
        if text(&entry["slug"]).is_empty() || (id != "default" && id != &entry["slug"]) {
            return Err(catalog_error(
                "Prepared model entry does not match the requested Codex CLI model.",
            ));
        }
        return Ok(entry.clone());
    }
    let rows = array(&a["rows"]);
    let found = if id == "default" {
        rows.iter()
            .filter(|r| r["visibility"] == "list")
            .min_by(|x, y| {
                let priority = |row: &Value| {
                    row["priority"]
                        .as_f64()
                        .or_else(|| text(&row["priority"]).parse::<f64>().ok())
                        .unwrap_or(f64::NAN)
                };
                priority(x)
                    .partial_cmp(&priority(y))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    } else {
        rows.iter().find(|r| &r["slug"] == id)
    };
    found.cloned().ok_or_else(|| unknown(id))
}
fn unknown(id: &Value) -> Value {
    fault(
        "UNKNOWN_MODEL",
        format!(
            "The current Codex CLI catalog does not list model {}.",
            text(id)
        ),
    )
}
fn effort(a: &Value) -> Output {
    let row = &a["row"];
    let slug = text(&row["slug"]);
    let requested = a.get("requested").or_else(|| a.get("pickerDefault"));
    let level = requested.unwrap_or(&row["default_reasoning_level"]);
    let presets = array(&row["supported_reasoning_levels"]);
    let offered = if presets.is_empty() {
        level == &row["default_reasoning_level"]
    } else {
        presets.iter().any(|item| &item["effort"] == level)
    };
    if (requested.is_some() || !level.is_null()) && (!level.is_string() || !offered) {
        let name = level
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| level.to_string());
        return Err(fault(
            "UNSUPPORTED_REASONING_EFFORT",
            format!("Codex CLI model \"{slug}\" does not offer reasoning effort \"{name}\"."),
        ));
    }
    if truthy(&a["fast"]) && !has_fast(&row["service_tiers"]) {
        return Err(fault(
            "INVALID_REQUEST",
            format!("Codex CLI model \"{slug}\" does not support the Fast service tier."),
        ));
    }
    Ok(level.clone())
}

fn label(id: &str) -> String {
    match id {
        "xhigh" => "Extra high".into(),
        "none" | "minimal" | "low" | "medium" | "high" | "max" | "ultra" | "persistent" => {
            format!("{}{}", id[..1].to_ascii_uppercase(), &id[1..])
        }
        _ => id.to_owned(),
    }
}
fn info(route: &Value, row: &Value, entry: &Value, id: &Value, resolve: bool) -> Value {
    let default = &row["defaultReasoningEffort"];
    let mut efforts: Vec<_> = array(&row["supportedReasoningEfforts"])
        .iter()
        .map(|item| {
            let level = &item["reasoningEffort"];
            let mut effort = json!({"id":level,"name":label(text(level))});
            if let Some(desc) = item.get("description") {
                effort["description"] = desc.clone();
            }
            effort
        })
        .collect();
    if efforts.is_empty() && truthy(default) {
        efforts.push(json!({"id":default,"name":label(text(default))}));
    }
    // If the picker and debug catalog disagree, an explicit text-only model wins.
    let declared: Vec<_> = [&row["inputModalities"], &entry["input_modalities"]]
        .into_iter()
        .filter_map(Value::as_array)
        .collect();
    let vision = !declared.is_empty()
        && declared
            .iter()
            .all(|items| items.iter().any(|i| i == "image"));
    let modes = if vision {
        json!(["text", "image"])
    } else {
        json!(["text"])
    };
    let mut info =
        json!({"provider":route,"id":id,"name":row["displayName"],"inputModalities":modes});
    if let Some(desc) = row.get("description") {
        info["description"] = desc.clone();
    }
    if !efforts.is_empty() {
        info["reasoning"] = json!({"efforts":efforts});
        if efforts.iter().any(|e| &e["id"] == default) {
            info["reasoning"]["defaultEffort"] = default.clone();
        }
    }
    if resolve {
        let window = if entry["context_window"].is_null() {
            &entry["max_context_window"]
        } else {
            &entry["context_window"]
        };
        if count(window).is_some_and(|n| n > 0) {
            info["context"] = json!({"contextWindow":window});
        }
    }
    info
}
pub(super) fn dispatch(a: &Value) -> Output {
    let rows = array(&a["rows"]);
    let route = &a["route"];
    let offered = || {
        rows.iter()
            .filter(|r| route != "codex-cli-fast" || has_fast(&r["serviceTiers"]))
    };
    let entry = |row: &Value| {
        array(&a["entries"])
            .iter()
            .find(|e| e["slug"] == row["model"])
            .unwrap_or(&Value::Null)
    };
    match text(&a["op"]) {
        "page" => page(a),
        "catalogExit" => catalog_exit(a),
        "raw" => {
            let mut raw: Value = serde_json::from_str(text(&a["raw"]))
                .map_err(|_| catalog_error("Codex CLI did not return a JSON model catalog."))?;
            if !raw["models"]
                .as_array()
                .is_some_and(|models| models.iter().all(|m| !text(&m["slug"]).is_empty()))
            {
                return Err(catalog_error(
                    "Codex CLI returned an invalid model catalog.",
                ));
            }
            Ok(raw["models"].take())
        }
        "choose" => choose(a),
        "canIsolate" => Ok(json!(can_isolate(&a["row"]))),
        "isolate" => isolated(&a["row"]),
        "serverCatalog" => {
            if !a["rows"].is_array() || rows.iter().any(|r| !valid_id(&r["slug"])) {
                return Err(catalog_error("Invalid Codex model catalog."));
            }
            let entries = rows
                .iter()
                .filter(|r| can_isolate(r))
                .map(isolated)
                .collect::<Result<Vec<_>, _>>()?;
            if entries.is_empty() {
                return Err(fault(
                    "INVALID_CONFIG",
                    "The Codex model catalog cannot enforce the Harness tool boundary.",
                ));
            }
            Ok(Value::Array(entries))
        }
        "args" => Ok(cli_args(a)),
        "invocation" => {
            let mut plan =
                json!({"serviceTier": if truthy(&a["fast"]) { FAST_TIER } else { "default" }});
            let level = effort(a)?;
            if !level.is_null() {
                plan["effort"] = level;
            }
            Ok(plan)
        }
        "lookup" => {
            let id = &a["id"];
            let row = if id == "default" {
                offered()
                    .find(|r| truthy(&r["isDefault"]))
                    .or_else(|| offered().next())
            } else {
                offered().find(|r| &r["model"] == id)
            };
            row.cloned().ok_or_else(|| {
                fault(
                    "UNKNOWN_MODEL",
                    format!("{} does not offer model {}.", text(route), text(id)),
                )
            })
        }
        "resolve" => {
            let row = &a["row"];
            let raw = entry(row);
            if a["prepare"] == true {
                if raw.is_null() {
                    return Err(unknown(&row["model"]));
                }
                require_isolated(raw)?;
            }
            let mut plan = json!({"info":info(route,row,raw,&a["id"],true)});
            if a["prepare"] == true {
                plan["model"] = row["model"].clone();
                plan["modelEntry"] = raw.clone();
            }
            Ok(plan)
        }
        "list"
            if a.get("entries").is_none()
                && offered().any(|r| {
                    !r["inputModalities"].is_array()
                        || array(&r["inputModalities"]).iter().any(|i| i == "image")
                }) =>
        {
            Ok(Value::Null)
        }
        "list" => Ok(Value::Array(
            offered()
                .filter_map(|row| {
                    let raw = entry(row);
                    (raw.is_null() || can_isolate(raw))
                        .then(|| info(route, row, raw, &row["model"], false))
                })
                .collect(),
        )),
        "config" => {
            if a.get("executable").is_some()
                && text(&a["executable"]).trim_matches(js_space).is_empty()
            {
                return Err(fault(
                    "INVALID_CONFIG",
                    "codex-cli: executable must name a local Codex CLI executable",
                ));
            }
            if a.get("turnIdleMs").is_some()
                && !matches!(count(&a["turnIdleMs"]), Some(1..=2147483647))
            {
                return Err(fault(
                    "INVALID_CONFIG",
                    "codex-cli: turnIdleMs must be a positive integer within the Node timer range",
                ));
            }
            Ok(Value::Null)
        }
        "request" => {
            for key in ["temperature", "maxTokens"] {
                if a.get(key).is_some() {
                    return Err(fault("INVALID_REQUEST",format!("Codex CLI cannot honor the Harness {key} option. Omit it for this route.")));
                }
            }
            Ok(Value::Null)
        }
        "imageExt" => match text(&a["mime"]) {
            "image/jpeg" => Ok(json!("jpg")),
            "image/png" => Ok(json!("png")),
            "image/webp" => Ok(json!("webp")),
            "image/gif" => Ok(json!("gif")),
            _ => Err(fault(
                "INVALID_REQUEST",
                "Harness did not provide a supported raster image for this attachment.",
            )),
        },
        _ => Err(fault("INVALID_REQUEST", "Unknown Codex model operation.")),
    }
}
