//! Review and repair decisions for the two portable Bash entrypoints.
//! Git, shell commands, model processes and artifact IO stay in the host.
use serde_json::{json, Value};

fn manifest(a: &Value) -> Result<Value, String> {
    let mut checks = a["checks"]
        .as_array()
        .ok_or("missing check evidence")?
        .clone();
    if !checks.iter().any(|c| c["name"] == "test") {
        return Err("missing test evidence".into());
    }
    if a["before"] != a["after"] {
        checks.push(json!({"name":"workspace_stability","command":"compare Git content before and after deterministic checks",
            "log":a["log"],"exit_code":1}));
    }
    Ok(json!({"checks":checks}))
}

// This portable executable embeds the same schemas passed to the CLI. Only
// the vocabulary used by these two schemas is supported. Unknown constraints
// must not silently weaken verification if the schemas are extended.
fn conforms(value: &Value, rule: &Value, root: &Value) -> bool {
    let Some(fields) = rule.as_object() else {
        return false;
    };
    fields.iter().all(|(keyword, arg)| match keyword.as_str() {
        "$schema" | "$defs" => true,
        "$ref" => arg
            .as_str()
            .and_then(|s| s.strip_prefix('#'))
            .and_then(|pointer| root.pointer(pointer))
            .is_some_and(|target| conforms(value, target, root)),
        "type" => match arg.as_str() {
            Some("object") => value.is_object(),
            Some("array") => value.is_array(),
            Some("string") => value.is_string(),
            Some("boolean") => value.is_boolean(),
            Some("integer") => value.as_f64().is_some_and(|n| n.fract() == 0.0),
            _ => false,
        },
        "required" => arg.as_array().is_some_and(|keys| {
            keys.iter()
                .all(|k| k.as_str().is_some_and(|key| value.get(key).is_some()))
        }),
        "properties" => arg.as_object().is_some_and(|properties| {
            properties
                .iter()
                .all(|(field, nested)| value.get(field).is_none_or(|v| conforms(v, nested, root)))
        }),
        "additionalProperties" => {
            arg == false
                && value
                    .as_object()
                    .is_some_and(|obj| obj.keys().all(|key| rule["properties"].get(key).is_some()))
        }
        "enum" => arg
            .as_array()
            .is_some_and(|options| options.contains(value)),
        "minimum" => value
            .as_f64()
            .zip(arg.as_f64())
            .is_some_and(|(n, min)| n >= min),
        "items" => value
            .as_array()
            .is_some_and(|items| items.iter().all(|v| conforms(v, arg, root))),
        _ => false,
    })
}

fn valid_report(kind: &str, report: &Value) -> bool {
    let source = match kind {
        "test" => {
            include_str!("../../../claude-codex-workflow/workflow/schemas/test-audit.schema.json")
        }
        "code" => {
            include_str!("../../../claude-codex-workflow/workflow/schemas/code-audit.schema.json")
        }
        _ => return false,
    };
    let Ok(schema) = serde_json::from_str::<Value>(source) else {
        return false;
    };
    if !conforms(report, &schema, &schema) {
        return false;
    }
    if report["gate"] == "fail" {
        return true;
    }

    if !nonempty(&report["summary"]) {
        return false;
    }
    // A claimed pass must not contradict blocking evidence in the same report.
    let clear = |rows: &Value| {
        rows.as_array()
            .is_some_and(|items| items.iter().all(|item| item["severity"] == "P3"))
    };
    if kind == "code" {
        return clear(&report["findings"]);
    }
    let integrity = &report["data_integrity"];
    clear(&report["coverage_gaps"])
        && clear(&integrity["gaps"])
        && report["commands"].as_array().is_some_and(|commands| {
            !commands.is_empty()
                && commands.iter().all(|c| {
                    c["exit_code"].as_f64() == Some(0.0)
                        && ["name", "command", "evidence"]
                            .iter()
                            .all(|key| nonempty(&c[*key]))
                })
        })
        && if integrity["applicable"] == true {
            integrity["status"] == "pass"
                && integrity["evidence"].as_array().is_some_and(|rows| {
                    ["public:", "database:", "events:"].iter().all(|label| {
                        rows.iter().filter_map(Value::as_str).any(|row| {
                            row.trim()
                                .strip_prefix(label)
                                .is_some_and(|text| !text.trim().is_empty())
                        })
                    })
                })
        } else {
            integrity["status"] == "not_applicable"
        }
}

fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn audit(a: &Value) -> Value {
    let kind = a["kind"].as_str().unwrap_or("unknown");
    if a["status"] == 0 && valid_report(kind, &a["report"]) {
        return a["report"].clone();
    }
    let reason = if a["status"] == 0 {
        "missing, invalid or inconsistent report".to_string()
    } else {
        format!("exit code {}", a["status"])
    };
    let summary = format!("Codex {kind} audit failed operationally: {reason}");
    if kind == "test" {
        json!({"gate":"fail","summary":summary,"commands":[],"coverage_gaps":[],
            "data_integrity":{"applicable":false,"status":"fail","evidence":[],"gaps":[]}})
    } else {
        json!({"gate":"fail","summary":summary,"findings":[]})
    }
}

// None denotes missing or corrupt evidence. A real failed command may still
// be repairable, but missing evidence is an operational failure.
fn command_result(a: &Value) -> Option<bool> {
    let dir = a["gateDir"].as_str()?;
    let checks = a["manifest"]["checks"].as_array()?;
    let logs = a["logs"].as_array()?;
    let mut names = std::collections::HashSet::new();
    let mut success = true;
    for check in checks {
        let name = check["name"].as_str()?;
        let path = match name {
            "test" | "lint" | "build" | "integrity" => format!("{dir}/checks/{name}.log"),
            "workspace_stability" => format!("{dir}/status-after.txt"),
            _ => return None,
        };
        if !names.insert(name)
            || !nonempty(&check["command"])
            || check["log"] != path
            || !logs.iter().any(|log| *log == path)
        {
            return None;
        }
        let exit = check["exit_code"].as_u64()?;
        if exit > 255 {
            return None;
        }
        success &= exit == 0;
    }
    names.contains("test").then_some(success)
}

// Compare a claimed pass with the actual commands run on this attempt.
// Fail reports may legitimately have incomplete evidence.
fn matches_checks(a: &Value) -> bool {
    if a["test"]["gate"] != "pass" {
        return true;
    }
    let (Some(checks), Some(rows)) = (
        a["manifest"]["checks"].as_array(),
        a["test"]["commands"].as_array(),
    ) else {
        return false;
    };
    let checks: Vec<_> = checks
        .iter()
        .filter(|c| c["name"] != "workspace_stability")
        .collect();
    let Some(contract) = a["taskContract"].as_str() else {
        return false;
    };
    // A task may require integrity checks even if the audit mistakenly opts out.
    // Other tasks can still use a shared verification config with an integrity command.
    let data_change = regex::Regex::new(
        r"(?im)^[ \t>*_`+-]*data-changing[ \t]+operation[ \t*_`]*:[ \t*_`]*yes\b",
    )
    .expect("fixed task template pattern");
    let applicable = a["test"]["data_integrity"]["applicable"] == true;
    if (data_change.is_match(contract) && !applicable)
        || (applicable && !checks.iter().any(|c| c["name"] == "integrity"))
    {
        return false;
    }
    rows.len() == checks.len()
        && checks.iter().all(|c| {
            rows.iter()
                .any(|r| r["name"] == c["name"] && r["command"] == c["command"])
        })
}

fn summary(a: &Value) -> Value {
    let dir = a["gateDir"].as_str().unwrap_or_default();
    let commands = command_result(a) == Some(true);
    let pass = |kind: &str| valid_report(kind, &a[kind]) && a[kind]["gate"] == "pass";
    let verdict = |ok: bool| if ok { "pass" } else { "fail" };
    let test = pass("test") && matches_checks(a);
    let code = pass("code");
    json!({"gate":verdict(commands&&test&&code),"repository":a["repository"],"task":a["task"],"scope":a["scope"],
        "gates":{"deterministic_commands":verdict(commands),"test_audit":verdict(test),"code_audit":verdict(code)},
        "artifacts":{"checks":format!("{dir}/checks.json"),"test_audit":format!("{dir}/test-audit.json"),"code_audit":format!("{dir}/code-audit.json")}})
}

fn turn(a: &Value) -> &'static str {
    if a["headBefore"] != a["headAfter"] {
        "repository_history_changed"
    } else if a["protectedBefore"] != a["protectedAfter"] {
        "protected_files_changed"
    } else if a["status"] != 0 {
        "claude_failed"
    } else if a["phase"] == "repair" && a["before"] == a["after"] {
        "no_progress"
    } else {
        "gate"
    }
}

fn next(a: &Value) -> &'static str {
    let declared = &a["summary"];
    let expected = summary(a);
    if a["scope"] != "uncommitted"
        || !nonempty(&a["repository"])
        || !nonempty(&a["task"])
        || !nonempty(&a["gateDir"])
        || command_result(a).is_none()
        || !matches_checks(a)
        || ["test", "code"].iter().any(|kind| {
            !valid_report(kind, &a[*kind])
                || a[*kind]["summary"]
                    .as_str()
                    .is_some_and(|s| s.contains("failed operationally"))
        })
        || ["gate", "gates", "artifacts", "repository", "task", "scope"]
            .iter()
            .any(|k| declared[*k] != expected[*k])
        || !matches!(
            (a["status"].as_i64(), declared["gate"].as_str()),
            (Some(0), Some("pass")) | (Some(1), Some("fail"))
        )
    {
        return "gate_operational_failure";
    }
    if declared["gate"] == "pass" {
        return "gate_passed";
    }
    if a["iteration"]
        .as_u64()
        .zip(a["max"].as_u64())
        .is_some_and(|(n, max)| n < max)
    {
        "repair"
    } else {
        "max_iterations"
    }
}

pub fn dispatch(op: &str, args: Value) -> Result<Value, String> {
    Ok(match op {
        "validate" => {
            let max = args["max"].as_str().unwrap_or_default();
            if max.starts_with('0')
                || !max.bytes().all(|c| c.is_ascii_digit())
                || max.parse::<i64>().is_err()
            {
                return Err("--max-iterations must be a positive integer".into());
            }
            if !matches!(
                args["effort"].as_str(),
                Some("low" | "medium" | "high" | "xhigh" | "max")
            ) {
                return Err("--effort must be low, medium, high, xhigh, or max".into());
            }
            json!("valid")
        }
        "manifest" => return manifest(&args),
        "audit" => audit(&args),
        "summary" => summary(&args),
        "turn" => json!(turn(&args)),
        "next" => json!(next(&args)),
        _ => return Err(format!("Unknown workflow command {op}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        let mut data = json!({"iteration":1,"max":2,"status":0,"repository":"/repo","task":"/repo/TASK.md",
            "taskContract":"- Data-changing operation: no","scope":"uncommitted","gateDir":"/reports","logs":["/reports/checks/test.log"],
            "manifest":{"checks":[{"name":"test","command":"true","exit_code":0,"log":"/reports/checks/test.log"}]},
            "test":{"gate":"pass","summary":"all commands passed","commands":[
                {"name":"test","command":"true","exit_code":0,"evidence":"test.log"}],
                "coverage_gaps":[],"data_integrity":{"applicable":false,"status":"not_applicable","evidence":[],"gaps":[]}},
            "code":{"gate":"pass","summary":"no issues","findings":[]}
        });
        data["summary"] = summary(&data);
        data
    }
    #[test]
    fn all_gates_are_bound_to_the_current_reports() {
        let data = fixture();
        assert_eq!(next(&data), "gate_passed");
        for pointer in [
            "/summary/artifacts/code_audit",
            "/summary/gates/test_audit",
            "/summary/task",
            "/manifest/checks/0/log",
            "/logs",
            "/test/commands/0/evidence",
            "/code/findings",
            "/test/data_integrity/gaps",
        ] {
            let mut invalid = data.clone();
            *invalid.pointer_mut(pointer).unwrap() = Value::Null;
            assert_eq!(next(&invalid), "gate_operational_failure", "{pointer}");
        }
        let mut failed = data;
        failed["manifest"]["checks"][0]["exit_code"] = json!(1);
        assert_eq!(next(&failed), "gate_operational_failure");
        failed["summary"] = summary(&failed);
        failed["status"] = json!(1);
        assert_eq!(next(&failed), "repair");
        failed["iteration"] = json!(2);
        assert_eq!(next(&failed), "max_iterations");
        failed["test"] = audit(&json!({"kind":"test","status":0,"report":{"gate":"pass"}}));
        failed["summary"] = summary(&failed);
        assert_eq!(next(&failed), "gate_operational_failure");
    }
    #[test]
    fn pass_requires_commands_and_evidence_from_this_run() {
        for (pointer, invalid) in [
            ("/test/summary", json!("  ")),
            ("/code/summary", json!("")),
            ("/test/commands", json!([])),
            ("/test/commands/0/name", json!("")),
            ("/test/commands/0/name", json!("build")),
            ("/test/commands/0/command", json!("  ")),
            ("/test/commands/0/command", json!("stale command")),
            ("/test/commands/0/evidence", json!(" ")),
        ] {
            let mut data = fixture();
            *data.pointer_mut(pointer).unwrap() = invalid;
            data["summary"] = summary(&data);
            assert_eq!(data["summary"]["gate"], "fail", "{pointer}");
            data["status"] = json!(1);
            assert_eq!(next(&data), "gate_operational_failure", "{pointer}");
        }
    }

    #[test]
    fn data_changing_pass_needs_integrity_command_log_and_audit() {
        let mut data = fixture();
        data["taskContract"] = json!("# Task\n- Data-changing operation: yes\n");
        assert_eq!(summary(&data)["gate"], "fail");
        assert_eq!(next(&data), "gate_operational_failure");
        data["test"]["data_integrity"] = json!({"applicable":true,"status":"pass",
            "evidence":["public: id=3","database: row id=3","events: created id=3 once"],"gaps":[]});
        assert_eq!(summary(&data)["gate"], "fail");
        assert_eq!(next(&data), "gate_operational_failure");
        data["manifest"]["checks"].as_array_mut().unwrap().push(
            json!({"name":"integrity","command":"verify","exit_code":0,"log":"/reports/checks/integrity.log"}));
        data["test"]["commands"].as_array_mut().unwrap().push(
            json!({"name":"integrity","command":"verify","exit_code":0,"evidence":"integrity.log"}),
        );
        assert_eq!(next(&data), "gate_operational_failure");
        data["logs"]
            .as_array_mut()
            .unwrap()
            .push(json!("/reports/checks/integrity.log"));
        assert_eq!(next(&data), "gate_passed");
        for evidence in [
            json!(["public ok"]),
            json!(["public: id=3", "database: row id=3", "events:  "]),
            json!(["public: id=3", "public: id=3", "events: created id=3"]),
        ] {
            let mut incomplete = data.clone();
            incomplete["test"]["data_integrity"]["evidence"] = evidence;
            assert_eq!(next(&incomplete), "gate_operational_failure");
        }
        let mut opted_out = data.clone();
        opted_out["test"]["data_integrity"] = fixture()["test"]["data_integrity"].clone();
        assert_eq!(next(&opted_out), "gate_operational_failure");
        opted_out["taskContract"] = json!("- Data-changing operation: no");
        assert_eq!(next(&opted_out), "gate_passed");
        data["test"]["commands"].as_array_mut().unwrap().pop();
        assert_eq!(next(&data), "gate_operational_failure");
    }

    #[test]
    fn schema_checks_nested_fields_refs_enums_and_extra_properties() {
        let mut data = fixture();
        let report = &mut data["test"];
        let gap = json!({"severity":"P3","description":"low","file":"app","line":1,"required_test":"optional"});
        report["data_integrity"]["gaps"] = json!([gap]);
        assert!(valid_report("test", report));
        for (key, invalid) in [
            ("line", json!(-1)),
            ("line", json!(0.5)),
            ("severity", json!("P4")),
            ("severity", json!("P1")),
            ("unexpected", json!(true)),
            ("file", json!(42)),
        ] {
            let mut changed = report.clone();
            changed["data_integrity"]["gaps"][0][key] = invalid;
            assert!(!valid_report("test", &changed), "{key}");
        }
        for kind in ["test", "code"] {
            let invalid = audit(&json!({"kind":kind,"status":0,"report":{"gate":"pass"}}));
            assert_eq!(invalid["gate"], "fail");
            assert!(valid_report(kind, &invalid));
        }
    }
}
