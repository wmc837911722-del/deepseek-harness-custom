use super::*;
impl Machine<'_> {
    fn claude_send(&mut self) {
        self.state["running"] = json!(true);
        self.state["streaming"] = json!(false);
        self.state["hasText"] = json!(false);
        let text = self.state["text"].take();
        self.write(json!({"type":"user","session_id":self.session.as_str().unwrap_or(""),"parent_tool_use_id":null,
            "message":{"role":"user","content":text}}))
    }
    fn claude_control(&mut self, f: &V) {
        let id = &f["request_id"];
        let r = &f["request"];
        let tool = strval(&r["tool_name"]);
        let response = |v: V| json!({"type":"control_response","response":{"request_id":id,"subtype":"success","response":v}});
        if !truth(&self.state["running"])
            || r["subtype"] != "can_use_tool"
            || !r["tool_name"].is_string()
            || !truth(&r["input"])
        {
            return self.write(json!({"type":"control_response","response":{"request_id":id,"subtype":"error","error":"Unsupported control request"}}));
        }
        let deny = response(json!({"behavior":"deny","message":"用户未授权本次操作"}));
        if matches!(tool, "AskUserQuestion" | "ExitPlanMode") {
            self.report(
                "status",
                "该操作需要交互输入或修改权限模式，请在 Claude 原生终端中继续",
            );
            return self.write(deny);
        }
        self.ask(
            id,
            format!("{tool}\n{:#}", r["input"]),
            response(json!({"behavior":"allow","updatedInput":r["input"]})),
            deny,
            None,
        )
    }
    fn claude_text(&mut self, text: &V) {
        if truth(text) {
            self.report("text", text.clone());
            self.state["hasText"] = json!(true)
        }
    }
    fn claude_frame(&mut self, f: &V) {
        let kind = strval(&f["type"]);
        if kind == "control_request" {
            return self.claude_control(f);
        }
        if kind == "control_cancel_request" {
            return self.revoked(&f["request_id"]);
        }
        if !truth(&self.state["running"]) || truth(&f["parent_tool_use_id"]) {
            return;
        }
        if truth(&f["session_id"]) && matches!(kind, "system" | "assistant" | "result") {
            self.ready(&f["session_id"])
        }
        match kind {
            "stream_event" => {
                let e = &f["event"];
                if e["type"] == "message_start" {
                    self.state["streaming"] = json!(false)
                }
                if e["delta"]["type"] == "text_delta" {
                    self.state["streaming"] = json!(true);
                    self.claude_text(&e["delta"]["text"])
                }
            }
            "assistant" => {
                for part in list(&f["message"]["content"]) {
                    if part["type"] == "text" && self.state["streaming"] != true {
                        self.claude_text(&part["text"])
                    }
                    if part["type"] == "tool_use" {
                        self.report("tool", part["name"].clone())
                    }
                }
            }
            "result" => {
                self.state["running"] = json!(false);
                if truth(&f["is_error"]) || f["subtype"] != "success" {
                    return self.done(
                        f["errors"][0]
                            .as_str()
                            .or(f["result"].as_str())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("Claude 执行失败"),
                    );
                }
                if self.state["hasText"] != true {
                    self.claude_text(&f["result"])
                }
                self.done("")
            }
            _ => {}
        }
    }
    pub(super) fn claude(&mut self, event: &str, data: &V) -> Step {
        let o = self.opts;
        if matches!(event, "init" | "prompt") {
            self.state["text"] = data.clone()
        }
        match event {
            "init"=>self.request("initialize",json!({"hooks":null}),"initialized"),
            "initialized" if o.get("fast").is_some()=>{
                let offered:Vec<_>=list(&data["models"]).iter().filter(|r|!truth(&r["hidden"]) &&
                    (if truth(&r["resolvedModel"]){&r["resolvedModel"]}else{&r["value"]})==&o["model"]).collect();
                require(offered.iter().any(|item|item["supportsFastMode"]==true),"Claude 未确认该模型支持快速模式，已阻止发送")?;
                self.state["matches"]=json!(offered.iter().filter_map(|r|r["value"].as_str()).collect::<Vec<_>>());
                self.request("apply_flag_settings",json!({"settings":{"fastMode":o["fast"]}}),"applied")
            }
            "prompt"|"applied" if o.get("fast").is_some()=>self.request("get_settings",json!({}),"settings"),
            "initialized"|"prompt"=>self.claude_send(),
            "settings"=>{
                let applied=&data["applied"];
                require(data["effective"]["fastMode"]==o["fast"]&&(applied["model"]==o["model"]||list(&self.state["matches"]).contains(&applied["model"])) &&
                    (!truth(&o["effort"])||applied["effort"]==o["effort"]),"Claude 未确认所选模型、推理等级或速度，已阻止发送")?;
                self.claude_send()
            }
            "receive"=>self.claude_frame(data),
            "cancel" if self.state["running"]==true=>self.write(json!({"type":"control_request","request_id":data,"request":{"subtype":"interrupt"}})),
            _=>{}
        }
        Ok(())
    }
}
