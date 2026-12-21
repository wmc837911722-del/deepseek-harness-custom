//! Codex adapter. Calls are pure, scoped to one caller, and never use the
//! filesystem, environment, timers, network or a global session registry.
use serde_json::{json, Value};
mod conversation;
mod diagnostics;
mod models;
mod reply;
mod rpc;
mod scheduler;
mod session;
mod timing;
#[cfg(feature = "workbench")]
use crate::workbench::windows;
#[cfg(not(feature = "workbench"))]
#[path = "../workbench/windows.rs"]
mod windows;

type Output = Result<Value, Value>;
const MAX_SAFE: u64 = (1 << 53) - 1;
fn fault(code: &str, message: impl AsRef<str>) -> Value {
    json!({"code": code, "message": message.as_ref()})
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn count(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n <= MAX_SAFE as f64)
        .map(|n| n as u64)
}
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(_) => v.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn pick(v: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|k| v.get(*k).map(|x| ((*k).into(), x.clone())))
            .collect(),
    )
}
// Match ECMAScript WhiteSpace + LineTerminator for IDs and slash gestures.
fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}
fn valid_id(v: &Value) -> bool {
    let id = text(v);
    !id.is_empty() && id.trim_matches(js_space) == id && id.encode_utf16().count() <= 128
}

pub fn dispatch(op: &str, args: Value) -> Result<Value, String> {
    let result = match op {
        "policy" => Ok(json!({
            "fastServiceTier":models::FAST_TIER, "providers":["codex-cli","codex-cli-fast"],
            "nativeGoalInstructions":include_str!("goal.txt").trim_end(),
            "replySchema":reply::schema(), "maxTurnBackoffMs":diagnostics::MAX_WAIT,
            "environment":models::ENVIRONMENT, "timingHistoryLimit":64,
            "idleMs":180000, "exitGraceMs":300, "frameBytes":scheduler::FRAME_BYTES,
            "catalogMs":30000, "requestMs":15000, "drainMs":250, "legacyFileGraceMs":1000,
            "imageBatch":2, "maxBackoffLine":4096,
            "macApps":["ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex","Codex.app/Contents/Resources/codex"],
        })),
        "windows" => windows::dispatch(text(&args["op"]), &args["data"])
            .map_err(|message| fault("INVALID_CONFIG", message)),
        "model" => models::dispatch(&args),
        "project" => conversation::project(&args),
        "directory" => Ok(conversation::directory(
            &args["descriptors"],
            &args["messages"],
            truthy(&args["bot"]),
        )),
        "skillEvidence" => Ok(conversation::evidence(&args)),
        "reply" => reply::dispatch(&args),
        "timer" => Ok(timing::advance(&args)),
        "diagnostic" => Ok(diagnostics::dispatch(&args)),
        "schedule" => scheduler::dispatch(&args),
        "session" => session::dispatch(&args),
        "rpc" => rpc::dispatch(&args),
        _ => return Err("Unknown Codex operation".into()),
    };
    Ok(match result {
        Ok(value) => json!({"value":value}),
        Err(failure) => json!({"fault":failure}),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forbid_hidden_tools_before_discovery_or_argument_repair() {
        let result = reply::dispatch(&json!({
            "op":"inspect", "names":["read","extra"], "deferred":["extra"],
            "reply":{"text":"private-draft","toolCalls":[
                {"name":"read","arguments":"private-invalid"},
                {"name":"extra","arguments":"{}"},
                {"name":"unknown","arguments":"{}"}
            ]}
        }))
        .unwrap();
        assert_eq!(result["error"]["code"], "INVALID_RESPONSE");
        assert!(!result.to_string().contains("private"));
        assert!(result.get("lookups").is_none());
    }

    #[test]
    fn preserve_text_arguments_and_reject_lossy_native_numbers() {
        let check = |arg: Value| {
            reply::dispatch(&json!({"op":"inspect","names":["read"],
            "reply":{"text":"","toolCalls":[{"name":"read","arguments":arg}]}}))
            .unwrap()
        };
        let source = r#"{ "large": 9007199254740993, "path": "c:\\work" }"#;
        assert_eq!(check(json!(source))["blocks"][0]["arguments"], source);
        assert_eq!(
            check(json!(json!(source).to_string()))["blocks"][0]["arguments"],
            source
        );
        assert_eq!(
            check(json!({"nested":[MAX_SAFE+1]}))["issue"]["callIndex"],
            0
        );
    }

    #[test]
    fn diagnostic_only_wrapper_status_cannot_trigger_a_turn_replay() {
        for msg in [
            json!({"status":429}),
            json!({"message":"unexpected status 429: BILLING locked"}),
        ] {
            let line = json!({"type":"turn.failed","error":msg}).to_string();
            let data = diagnostics::dispatch(&json!({"op":"line","line":line,"state":{}}));
            assert_eq!(data["failure"]["status"], 429);
            assert!(data["failure"]["wireStatus"].is_null());
        }
    }

    #[test]
    fn same_thread_pending_input_requires_a_later_user_task() {
        let mut a = json!({"op":"inputs","pending":"one","messages":[
            {"role":"user","fingerprint":"one"},{"role":"user","id":"bots:receipt:r","source":{"kind":"agent-message"}}
        ]});
        assert_eq!(
            session::dispatch(&a).unwrap_err()["code"],
            "INVALID_RESPONSE"
        );
        a["messages"]
            .as_array_mut()
            .unwrap()
            .push(json!({"role":"user","fingerprint":"two"}));
        assert_eq!(
            session::dispatch(&a).unwrap(),
            json!({"cursor":"two","indices":[2]})
        );
    }

    #[test]
    fn native_protocol_does_not_forward_untrusted_rpc_details() {
        let decode = |frame: Value| {
            rpc::dispatch(&json!({"op":"decode","frame":frame.to_string()})).unwrap()
        };
        let denial = decode(json!({"id":2,"method":"untrusted","params":{"token":"private"}}));
        assert_eq!(denial["deny"]["error"]["code"], -32601);
        assert!(!denial.to_string().contains("private"));
        assert!(decode(json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":"u","status":"inProgress"}}})).is_null());
    }

    #[test]
    fn model_modalities_require_consensus_and_stable_priority_order() {
        let row = json!({"model":"a","inputModalities":["text","image"]});
        let list=models::dispatch(&json!({"op":"list","rows":[row],"entries":[{
            "slug":"a","input_modalities":["text"],"tool_mode":null,"shell_type":null,"experimental_supported_tools":[]
        }]})).unwrap();
        assert_eq!(list[0]["inputModalities"], json!(["text"]));
        let selected=models::dispatch(&json!({"op":"choose","id":"default","rows":[
            {"slug":"a","visibility":"list","priority":1},{"slug":"b","visibility":"list","priority":1}
        ]})).unwrap();
        assert_eq!(selected["slug"], "a");
    }

    #[test]
    fn skill_gesture_uses_host_token_boundaries() {
        let project = |input: &str| {
            conversation::project(&json!({"skills":[],"messages":[
            {"role":"user","source":{"kind":"user"},"content":[{"type":"text","text":input}]},
            {"role":"user","source":{"kind":"skill-invocation","name":"review","form":"instructions"},
            "content":[{"type":"text","text":"activated-review-skill"}]}
        ]})).unwrap()
        };
        assert!(
            !text(&project("x\u{85}/review")["instructions"]).contains("activated-review-skill")
        );
        assert!(
            text(&project("x\u{feff}/review")["instructions"]).contains("activated-review-skill")
        );
    }

    #[test]
    fn explicit_switch_limits_eligible_messages_but_existing_codex_chat_stays_legacy() {
        let header = json!({"type":"request/header","data":{"provider":"codex-cli"}});
        let legacy = session::dispatch(&json!({"op":"origin","events":[header,header]})).unwrap();
        assert_eq!(legacy, json!({"legacy":true}));
        let origin = session::dispatch(&json!({"op":"origin","events":[
            header,{"type":"model/selection","data":{"provider":"other"}},
            {"type":"user/message","data":{"id":"older"}},
            {"type":"model/selection","data":{"provider":"codex-cli-fast"}},
            {"type":"agent/inbox/spliced","data":{"inserted":[{"id":"first"},{"id":"second"}]}},
            header
        ]}))
        .unwrap();
        assert_eq!(
            origin,
            json!({"legacy":false,"eligible":["first","second"]})
        );
    }
}
