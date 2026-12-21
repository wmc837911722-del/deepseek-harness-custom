//! Pure policy for the workbench host. The host supplies IO results, ids and
//! timestamps. No process handles, callbacks or ambient environment are needed.
use serde_json::{json, Value as V};
use std::collections::{HashMap, HashSet};

type Answer = Result<V, String>;
macro_rules! re {
    ($p:literal) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        RE.get_or_init(|| regex::Regex::new($p).unwrap())
    }};
}

fn strval(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn list(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn truth(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(b) => *b,
        V::String(s) => !s.is_empty(),
        V::Number(n) => n.as_f64() != Some(0.),
        _ => true,
    }
}
fn len(s: &str) -> usize {
    s.encode_utf16().count()
}
fn head(s: &str, n: usize) -> String {
    let mut count = 0;
    s.chars()
        .take_while(|c| {
            count += c.len_utf16();
            count <= n
        })
        .collect()
}
fn require(ok: bool, message: &str) -> Result<(), String> {
    if ok {
        Ok(())
    } else {
        Err(message.to_string())
    }
}
fn select(v: &V, keys: &[&str]) -> V {
    V::Object(
        keys.iter()
            .filter_map(|k| v.get(k).map(|x| ((*k).to_owned(), x.clone())))
            .collect(),
    )
}
fn extend(target: &mut V, data: &V) {
    if let (Some(to), Some(from)) = (target.as_object_mut(), data.as_object()) {
        to.extend(from.clone())
    }
}
fn uuid(v: &V) -> bool {
    re!(r"(?i)^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$").is_match(strval(v))
}
fn field(key: &str, v: &V) -> bool {
    static RULES: std::sync::OnceLock<HashMap<String, regex::Regex>> = std::sync::OnceLock::new();
    let rules = RULES.get_or_init(|| {
        let source: HashMap<String, String> = serde_json::from_str(include_str!(
            "../../dsh-plugin-agent-workbench/ui/model-fields.json"
        ))
        .unwrap();
        source
            .into_iter()
            .map(|(k, pattern)| (k, regex::Regex::new(&pattern).unwrap()))
            .collect()
    });
    rules[key].is_match(strval(v))
}
fn model(v: &V) -> bool {
    field("model", v)
}
fn effort(v: &V) -> bool {
    field("effort", v)
}
fn primary(v: &V) -> bool {
    matches!(strval(v), "codex" | "claude")
}
fn provider(v: &V) -> bool {
    matches!(strval(v), "gemini" | "opencode" | "codebuddy" | "workbuddy") || primary(v)
}
fn home(v: &V) -> &'static str {
    match strval(v) {
        "codex" => "CODEX_HOME",
        "claude" => "CLAUDE_CONFIG_DIR",
        "dsh" => "DSH_HOME",
        _ => "",
    }
}

mod accounts;
mod board;
mod project;
mod protocol;
mod runtime;
mod session;
mod terminal;
pub(crate) mod windows;

pub fn dispatch(op: &str, args: V) -> Answer {
    let (group, action) = op.split_once('.').unwrap_or((op, ""));
    match group {
        "model" => Ok(json!(model(&args))),
        "effort" => Ok(json!(effort(&args))),
        "project" => project::dispatch(action, &args),
        "windows" => windows::dispatch(action, &args),
        "terminal" => terminal::dispatch(action, &args),
        "protocol" => protocol::dispatch(action, args),
        "board" => board::dispatch(action, &args),
        "accounts" => accounts::dispatch(action, &args),
        "runtime" => runtime::dispatch(action, &args),
        "session" => session::dispatch(action, args),
        _ => Err(format!("Unknown workbench method {op}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn probe_preserves_login_and_withholds_quota_near_deadline() {
        let mut a = json!({"agent":"codex","auth":{"account":{"type":"chatgpt","email":"private@example.org"}},
            "usage":true,"remaining":1949});
        let short = dispatch("accounts.auth", a.clone()).unwrap();
        assert_eq!(short["result"]["state"], "connected");
        assert!(short.get("quota").is_none());
        assert!(!short.to_string().contains("private"));
        a["remaining"] = json!(1950);
        assert_eq!(
            dispatch("accounts.auth", a.clone()).unwrap()["quota"]["timeout"].as_f64(),
            Some(250.0)
        );
        a["remaining"] = json!(12000);
        assert_eq!(
            dispatch("accounts.auth", a.clone()).unwrap()["quota"]["timeout"].as_f64(),
            Some(4300.0)
        );
        a["auth"]["account"]["type"] = json!("apiKey");
        assert!(dispatch("accounts.auth", a).unwrap().get("quota").is_none());
        let probe = dispatch("accounts.probe", V::Null).unwrap();
        assert_eq!(
            probe["codex"]["auth"]["params"],
            json!({"refreshToken":false})
        );
    }

    #[test]
    fn stale_account_messages_do_not_finish_the_current_probe() {
        let mut a = json!({"agent":"claude","seq":2,"kind":"control_response","requestId":"1",
            "subtype":"success","controlResult":true});
        assert!(dispatch("accounts.probeReply", a.clone())
            .unwrap()
            .is_null());
        a["requestId"] = json!("2");
        assert_eq!(dispatch("accounts.probeReply", a).unwrap(), "control");
        let a = json!({"agent":"codex","seq":1,"id":1,"method":"notification","result":true});
        assert!(dispatch("accounts.probeReply", a).unwrap().is_null());
    }

    #[test]
    fn cancellation_and_release_are_terminal_once() {
        let events = dispatch(
            "runtime.finish",
            json!({"cancelled":true,"error":"late error"}),
        )
        .unwrap();
        assert_eq!(
            events,
            json!([{"type":"status","text":"已停止"},{"type":"done"}])
        );
        let release = dispatch("session.release", json!("terminal")).unwrap();
        assert_eq!(release["patch"]["status"], "stopped");
        assert_eq!(release["clear"], true);
        assert_eq!(release["disconnect"], true);
        assert_eq!(
            dispatch("runtime.expired", V::Null).unwrap()["allow"],
            false
        );
    }

    #[test]
    fn explorer_caps_visible_entries_and_keeps_targeted_diff_after_cap() {
        let batch = |names: V| {
            dispatch(
                "project.entries",
                json!({"count":999,"windows":true,"names":names}),
            )
            .unwrap()
        };
        assert_eq!(
            batch(json!(["safe", "con.txt", ".env"])),
            json!({"indices":[0],"limited":false})
        );
        assert_eq!(
            batch(json!([".env", "safe", "another"])),
            json!({"indices":[1],"limited":true})
        );
        let mut rows = String::from("## main\0");
        for n in 0..1002 {
            rows.push_str(&format!("?? dir/f{n}\0"));
        }
        let mut a = json!({"windows":true,"result":rows});
        let overview = dispatch("project.status", a.clone()).unwrap();
        assert_eq!(overview["count"], 1002);
        assert_eq!(list(&overview["changes"]).len(), 1000);
        assert_eq!(list(&overview["parents"]["dir"]).len(), 1000);
        a["rel"] = json!("dir/F1001");
        a["canonical"] = json!("dir/f1001");
        assert_eq!(dispatch("project.status", a).unwrap()["path"], "dir/f1001");
    }

    #[test]
    fn workbuddy_desktop_identity_and_terminal_modes_are_distinct() {
        let mut a = json!({"product":"WorkBuddy AI","folder":".workbuddy","headless":true});
        assert!(dispatch("terminal.workBuddy", a.clone()).unwrap().is_null());
        a["folder"] = json!(".workbuddy-ai");
        assert_eq!(
            dispatch("terminal.workBuddy", a.clone()).unwrap()["terminal"],
            false
        );
        a["tui"] = json!(true);
        assert_eq!(dispatch("terminal.workBuddy", a).unwrap()["terminal"], true);
    }

    #[test]
    fn board_excludes_launcher_credentials_and_runtime_ids() {
        let data=dispatch("board.members",json!({
            "projects":[{"id":"p","name":"demo","path":"/project","key":"private"}],
            "agents":[{"id":"codex","command":"private","env":{"SECRET":"private"}}],
            "tabs":[{"id":"t","agent":"codex","native":"private","profile":"system","generation":"private"}]
        })).unwrap();
        assert!(!data.to_string().contains("private"));
        assert_eq!(data["tabs"][0]["profileName"], "系统默认");
        assert_eq!(data["tabs"][0]["canResume"], false);
    }
    #[test]
    fn truncation_respects_utf16_boundaries() {
        let text = format!("🌐{}", "x".repeat(127999));
        let delta = dispatch(
            "session.note",
            json!({"type":"text","text":text,"lengths":[128000],"size":128000}),
        )
        .unwrap();
        assert_eq!(delta["size"], 255999);
        assert_eq!(delta["body"].as_str().unwrap().len(), 127999);
    }
    #[test]
    fn unknown_or_unsafe_approval_keys_never_authorize() {
        for key in [json!(""), json!(false), json!(9007199254740992_u64)] {
            assert!(dispatch("protocol.approval", json!({"key":key,"keys":[]})).is_err());
        }
        assert!(dispatch("protocol.approval", json!({"key":"same","keys":["same"]})).is_err());
        assert!(
            dispatch("protocol.approval", json!({"key":"ok","text":"a\u{202e}b"}))
                .unwrap()
                .is_string()
        );
    }
}
