use super::*;
impl Machine<'_> {
    fn tier(&self) -> Option<&'static str> {
        self.opts["fast"]
            .as_bool()
            .map(|fast| if fast { "priority" } else { "default" })
    }
    fn codex_thread(&mut self) {
        self.write(json!({"method":"initialized","params":{}}));
        let o = self.opts;
        let mut p = json!({"cwd":o["cwd"],"approvalPolicy":"on-request","sandbox":if o["readOnly"]==true{"read-only"}else{"workspace-write"}});
        if truth(&o["model"]) {
            p["model"] = o["model"].clone()
        }
        if let Some(tier) = self.tier() {
            p["serviceTier"] = json!(tier)
        }
        let method = if truth(&self.session) {
            p["threadId"] = self.session.clone();
            "thread/resume"
        } else {
            "thread/start"
        };
        self.request(method, p, "thread")
    }
    fn codex_prompt(&mut self, text: &V) {
        self.state = json!({"tools":{},"streamed":{},"queuedBytes":0,"queued":0});
        let mut p = json!({"threadId":self.session,"input":[{"type":"text","text":text}]});
        for k in ["model", "effort"] {
            if truth(&self.opts[k]) {
                p[k] = self.opts[k].clone()
            }
        }
        if let Some(tier) = self.tier() {
            p["serviceTierForTurn"] = json!(tier)
        }
        self.request("turn/start", p, "turn")
    }
    fn codex_approve(&mut self, id: &V, method: &str, p: &V) {
        let reply = |d: &str| json!({"id":id,"result":{"decision":d}});
        let command = method == "item/commandExecution/requestApproval";
        if command || method == "item/fileChange/requestApproval" {
            if self.opts["readOnly"] == true {
                self.report("status", "只读模式已拒绝额外的命令或文件权限。");
                return self.write(reply("decline"));
            }
            let mut details = json!({});
            extend(&mut details, &self.state["tools"][p["itemId"].to_string()]);
            extend(&mut details, p);
            if (command
                && !truth(&details["command"])
                && !truth(&details["networkApprovalContext"]))
                || (!command && !truth(&details["changes"]) && !truth(&p["grantRoot"]))
                || (truth(&p["availableDecisions"])
                    && !list(&p["availableDecisions"]).iter().any(|v| v == "accept"))
            {
                self.report(
                    "status",
                    "审批信息不足或需要持久授权，已拒绝。可在原生终端确认。",
                );
                return self.write(reply("decline"));
            }
            let title = if command {
                "执行命令"
            } else {
                "修改文件"
            };
            return self.ask(
                id,
                format!("{title}\n{details:#}"),
                reply("accept"),
                reply("decline"),
                None,
            );
        }
        self.report(
            "status",
            format!("聊天模式无法处理 {method}，已拒绝。请在终端继续。"),
        );
        self.write(match method {
            "item/permissions/requestApproval" => {
                json!({"id":id,"result":{"permissions":{},"scope":"turn"}})
            }
            "mcpServer/elicitation/request" => {
                json!({"id":id,"result":{"action":"decline","content":null,"_meta":null}})
            }
            _ => json!({"id":id,"error":{"code":-32601,"message":"Unsupported request"}}),
        })
    }
    fn codex_frame(&mut self, f: &V) -> Step {
        let method = strval(&f["method"]);
        if method.is_empty() {
            return Ok(());
        }
        let p = &f["params"];
        let error = |message: &str| json!({"id":f["id"],"error":{"code":-32602,"message":message}});
        if p.get("threadId") != Some(&self.session) {
            if f.get("id").is_some() {
                self.write(error("Session mismatch"))
            }
            return Ok(());
        }
        if method == "serverRequest/resolved" {
            self.revoked(&p["requestId"]);
            return Ok(());
        }
        let turn = if truth(&p["turnId"]) {
            &p["turnId"]
        } else {
            &p["turn"]["id"]
        };
        if !truth(&self.state["turn"]) && truth(&self.session) && truth(turn) {
            // The host retains queued frames by reference until the ack. Avoid
            // serializing the entire early buffer on every incoming frame.
            let bytes =
                self.state["queuedBytes"].as_u64().unwrap_or(0) + f.to_string().len() as u64;
            let count = self.state["queued"].as_u64().unwrap_or(0) + 1;
            require(
                count <= 512 && bytes <= 8 * 1024 * 1024,
                "Codex 启动事件过多",
            )?;
            self.state["queuedBytes"] = json!(bytes);
            self.state["queued"] = json!(count);
            self.effects.push(json!({"op":"queue"}));
            return Ok(());
        }
        if !truth(turn) || turn != &self.state["turn"] {
            if f.get("id").is_some() {
                self.write(error("Inactive turn"))
            }
            return Ok(());
        }
        if let Some(id) = f.get("id") {
            self.codex_approve(id, method, p);
            return Ok(());
        }
        let item = &p["item"];
        let key = item["id"].to_string();
        match method {
            "item/agentMessage/delta" => {
                self.state["streamed"][p["itemId"].to_string()] = json!(true);
                self.report("text", p["delta"].clone())
            }
            "item/completed"
                if item["type"] == "agentMessage" && self.state["streamed"][&key] != true =>
            {
                self.report("text", item["text"].clone())
            }
            "item/completed" => {
                for k in ["tools", "streamed"] {
                    if let Some(map) = self.state[k].as_object_mut() {
                        map.remove(&key);
                    }
                }
            }
            "item/started" => {
                let kind = strval(&item["type"]);
                if matches!(kind, "commandExecution" | "fileChange")
                    && self.state["tools"]
                        .as_object()
                        .is_some_and(|m| m.len() < 128)
                    && len(&item.to_string()) <= 10000
                {
                    self.state["tools"][&key] = item.clone()
                }
                match kind {
                    "commandExecution" => self.report("tool", item["command"].clone()),
                    "fileChange" => self.report(
                        "tool",
                        format!(
                            "修改文件 {}",
                            list(&item["changes"])
                                .iter()
                                .map(|c| strval(&c["path"]))
                                .collect::<Vec<_>>()
                                .join("、")
                        ),
                    ),
                    "mcpToolCall" => self.report(
                        "tool",
                        format!("{} · {}", strval(&item["server"]), strval(&item["tool"])),
                    ),
                    "webSearch" => self.report("tool", format!("搜索 {}", strval(&item["query"]))),
                    _ => {}
                }
            }
            "error" => self.report(
                if truth(&p["willRetry"]) {
                    "status"
                } else {
                    "error"
                },
                p["error"]["message"].as_str().unwrap_or("Codex 连接异常"),
            ),
            "turn/completed" => {
                self.state["turn"] = V::Null;
                self.done(if p["turn"]["status"] == "completed" {
                    ""
                } else {
                    p["turn"]["error"]["message"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Codex 执行中断")
                })
            }
            _ => {}
        }
        Ok(())
    }
    pub(super) fn codex(&mut self, event: &str, data: &V) -> Step {
        match event {
            "init"=>{
                self.state["text"]=data.clone();
                self.request("initialize",json!({"clientInfo":{"name":"dsh_agent_workbench","version":"1.0.0"}}),"initialized")
            }
            "initialized"=>self.codex_thread(),
            "thread"=>{
                require(!truth(&data["cwd"])||data["cwd"]==self.opts["cwd"],"Codex 工作目录与当前项目不符，已阻止发送")?;
                require(data["approvalPolicy"]!="never"&&data["sandbox"]["type"]!="dangerFullAccess","Codex 未启用工作区安全限制，已阻止发送")?;
                require(self.opts["readOnly"]!=true||data["sandbox"]["type"]=="readOnly","Codex 未确认只读沙箱，已阻止发送")?;
                if let Some(tier)=self.tier(){
                    require(data["model"]==self.opts["model"]&&data.get("serviceTier").is_some()&&
                        (data["serviceTier"]==tier||(data["serviceTier"].is_null()&&tier=="default")),"Codex 未确认所选模型或速度，已阻止发送")?
                }
                self.ready(&data["thread"]["id"]);
                let text=self.state["text"].take();
                self.codex_prompt(&text)
            }
            "prompt"=>self.codex_prompt(data),
            "turn"=>{
                require(truth(&data["turn"]["id"]),"Codex 未返回本轮编号")?;
                self.state["turn"]=data["turn"]["id"].clone();
                self.effects.push(json!({"op":"flush"}))
            }
            "receive"=>self.codex_frame(data)?,
            "cancel" if truth(&self.state["turn"])=>self.write(json!({"id":-1,"method":"turn/interrupt","params":{"threadId":self.session,"turnId":self.state["turn"]}})),
            _=>{}
        }
        Ok(())
    }
}
