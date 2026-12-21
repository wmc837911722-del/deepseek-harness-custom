//! Native JSON protocols. Each transition receives a serializable state plus
//! one IO event, then returns state and ordered effects for the host to apply.
use super::*;
mod acp;
mod claude;
mod codex;

type Step = Result<(), String>;

fn valid_session(v: &V) -> bool {
    re!(r"^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,255}$").is_match(strval(v))
}
fn flags(o: &V, session: &V) -> Answer {
    if primary(&o["agent"]) {
        if let Some(level) = o.get("effort").filter(|v| *v != "") {
            require(
                effort(level) && strval(level) == strval(level).to_ascii_lowercase(),
                "无效的推理等级",
            )?
        }
        if let Some(fast) = o.get("fast") {
            require(fast.is_boolean() && truth(&o["model"]), "无效的快速模式")?
        }
    }
    Ok(match strval(&o["agent"]) {
        "codex" => {
            require(
                o.get("readOnly").is_none_or(V::is_boolean),
                "无效的 Codex 工作区权限",
            )?;
            json!(["--no-daemon", "app-server", "--stdio"])
        }
        "claude" => {
            let mut flags = vec![
                "--print",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--permission-mode",
                "default",
                "--permission-prompt-tool",
                "stdio",
            ];
            for (key, val) in [
                ("--model", &o["model"]),
                ("--effort", &o["effort"]),
                ("--resume", session),
            ] {
                if truth(val) {
                    flags.extend([key, strval(val)])
                }
            }
            json!(flags)
        }
        "dsh" => json!(["--profile", "acp"]),
        "opencode" => json!(["acp"]),
        "gemini" | "codebuddy" | "workbuddy" => json!(["--acp"]),
        _ => return Err("助手或工作目录不正确".into()),
    })
}

struct Machine<'a> {
    opts: &'a V,
    session: V,
    state: V,
    effects: Vec<V>,
}
impl Machine<'_> {
    fn request(&mut self, method: &str, params: V, then: &str) {
        self.effects.push(json!({"op":"request","method":method,"params":params,"then":then,"long":method=="session/prompt"}))
    }
    fn ready(&mut self, id: &V) {
        self.session = id.clone();
        self.effects.push(json!({"op":"sessionReady","id":id}))
    }
    fn write(&mut self, frame: V) {
        self.effects.push(json!({"op":"write","frame":frame}))
    }
    fn report(&mut self, kind: &str, text: impl Into<V>) {
        self.effects
            .push(json!({"op":"report","kind":kind,"text":text.into()}))
    }
    fn done(&mut self, error: &str) {
        self.effects.push(json!({"op":"done","error":error}))
    }
    fn revoked(&mut self, key: &V) {
        self.effects.push(json!({"op":"revoked","key":key}))
    }
    fn ask(&mut self, key: &V, text: String, allow: V, deny: V, cancel: Option<V>) {
        self.effects.push(json!({"op":"ask","key":key,"text":text,"allow":allow,"deny":deny,"cancel":cancel.unwrap_or_else(||deny.clone())}))
    }
    fn transition(&mut self, event: &str, data: &V) -> Step {
        match strval(&self.opts["agent"]) {
            "codex" => self.codex(event, data),
            "claude" => self.claude(event, data),
            _ => self.acp(event, data),
        }
    }
}
pub(super) fn dispatch(op: &str, mut a: V) -> Answer {
    match op {
        "validate" => {
            require(
                provider(&a["agent"]) || a["agent"] == "dsh",
                "助手或工作目录不正确",
            )?;
            require(
                !truth(&a["model"]) || model(&a["model"]),
                "请使用有效模型 ID",
            )?;
            require(
                !truth(&a["resumeId"]) || valid_session(&a["resumeId"]),
                "无法识别会话编号",
            )?;
            Ok(json!(if primary(&a["agent"]) {
                strval(&a["agent"])
            } else {
                "acp"
            }))
        }
        "flags" => flags(&a["options"], &a["session"]),
        "session" => {
            require(
                valid_session(&a["id"]) && (!truth(&a["session"]) || a["session"] == a["id"]),
                "助手返回了不匹配的会话，已中止",
            )?;
            Ok(json!(!truth(&a["session"])))
        }
        "approval" => {
            let key = &a["key"];
            require(
                !strval(key).is_empty()
                    || key
                        .as_i64()
                        .is_some_and(|n| n.unsigned_abs() <= 9_007_199_254_740_991),
                "无效审批编号",
            )?;
            let text = strval(&a["text"]);
            if len(text) > 10000 || re!(r"[\u{202a}-\u{202e}\u{2066}-\u{2069}]").is_match(text) {
                return Ok(json!(
                    "审批内容过长或包含方向控制符，已拒绝。请在原生终端核对。"
                ));
            }
            let keys = list(&a["keys"]);
            require(keys.len() < 32, "等待授权的请求过多")?;
            require(!keys.contains(key), "重复的审批请求")?;
            Ok(V::Null)
        }
        "step" => {
            let state = a["state"].take();
            let session = a["session"].take();
            let mut m = Machine {
                opts: &a["options"],
                session,
                state,
                effects: vec![],
            };
            let error = m.transition(strval(&a["event"]), &a["data"]).err();
            Ok(json!({"state":m.state,"effects":m.effects,"error":error}))
        }
        "hint" => {
            let text = strval(&a);
            Ok(if re!(r"(?i)not (?:logged|signed) in|unauthorized|authentication required|please log in|未登录").is_match(text){json!("请先在原生终端中登录")}
            else if re!(r"(?i)unknown (?:option|argument)|unrecognized flag|unexpected argument").is_match(text){json!("当前版本不支持此启动参数，请更新 CLI 或使用终端")}
            else {V::Null})
        }
        _ => Err("Unknown protocol operation".into()),
    }
}
