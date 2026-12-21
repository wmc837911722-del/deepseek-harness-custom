use super::*;
use sha2::{Digest, Sha256};

fn sensitive(s: &str) -> bool {
    s.split_once('@')
        .is_some_and(|(_, x)| x.is_empty() || !x.bytes().all(|b| b.is_ascii_digit()))
        || re!(r"(?i)://|(?:^|[ /:])(?:sk-|gh[pors]_|github_pat_|Bearer |eyJ[A-Za-z0-9_-]{12})")
            .is_match(s)
}
fn safe_id(v: &V) -> bool {
    model(v) && !sensitive(strval(v))
}
fn label(name: &str) -> bool {
    !sensitive(name) && re!(r"^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+:/()\[\]-]{0,99}$").is_match(name)
}
fn choices(option: &V) -> Vec<&V> {
    list(&option["options"])
        .iter()
        .flat_map(|item| {
            item["options"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(item))
        })
        .collect()
}
fn unique(config: &[V], matches: impl Fn(&V) -> bool) -> Option<&V> {
    let mut options = config.iter().filter(|o| matches(o) && o["id"].is_string());
    let first = options.next()?;
    let id = strval(&first["id"]);
    (options.next().is_none()
        && !id.is_empty()
        && len(id) <= 200
        && config.iter().filter(|o| o["id"] == id).count() == 1)
        .then_some(first)
}
fn level(config: &[V]) -> Option<V> {
    let o = unique(config, |o| {
        o["type"] == "select"
            && re!(r"(?i)^(?:(?:thought|thinking|reasoning)[_-]?level|reasoning[_-]?effort)$")
                .is_match(strval(if o["category"].is_null() {
                    &o["id"]
                } else {
                    &o["category"]
                }))
    })?;
    let mut ids = HashSet::new();
    let mut rows = vec![];
    for item in choices(o) {
        let id = strval(&item["value"]);
        if !effort(&item["value"]) || sensitive(id) {
            continue;
        }
        if !ids.insert(id) || ids.len() > 32 {
            return None;
        }
        let name = strval(&item["name"]);
        rows.push(json!({"id":id,"name":if label(name){name}else{id}}))
    }
    if rows.is_empty() {
        return None;
    }
    let mut v = json!({"configId":o["id"],"reasoning":{"efforts":rows}});
    if ids.contains(strval(&o["defaultValue"])) {
        v["reasoning"]["defaultEffort"] = o["defaultValue"].clone()
    }
    if ids.contains(strval(&o["currentValue"])) {
        v["current"] = o["currentValue"].clone()
    }
    Some(v)
}
fn speed(config: &[V]) -> Option<V> {
    let named = |s: &str| re!(r"(?i)^fast(?:[_-]?mode)?$").is_match(s);
    let o = unique(config, |o| {
        o["category"] == "speed"
            || (o["category"].is_null() && (o["id"] == "speed" || named(strval(&o["id"]))))
    })?;
    let current = &o["currentValue"];
    let id = strval(&o["id"]);
    if o["type"] == "boolean" && named(id) && current.is_boolean() {
        return Some(
            json!({"configId":id,"type":"boolean","current":current,"on":true,"off":false}),
        );
    }
    let values = choices(o);
    if o["type"] != "select" || values.len() != 2 {
        return None;
    }
    let on = &values
        .iter()
        .find(|v| strval(&v["value"]).eq_ignore_ascii_case("fast"))?["value"];
    let off = &values
        .iter()
        .find(|v| re!(r"(?i)^(?:normal|default|standard)$").is_match(strval(&v["value"])))?
        ["value"];
    if current != on && current != off {
        return None;
    }
    Some(json!({"configId":id,"type":"select","current":current==on,"on":on,"off":off}))
}
fn same_selector(a: &V, b: &V) -> bool {
    ["configId", "on", "off"].iter().all(|k| a[*k] == b[*k])
}

// Only safe, unique labels can stand in for opaque provider values. Keep
// resolution local and return neither the raw tuple nor server metadata.
struct Options {
    config: V,
    current: V,
    legacy: bool,
    level: V,
    speed: V,
    rows: Vec<(String, String, String)>,
    ids: HashSet<String>,
    aliases: HashMap<String, Option<String>>,
}
impl Options {
    fn parse(session: &V) -> Self {
        let config = list(&session["configOptions"]);
        let option = config.iter().find(|o| {
            o["type"] == "select"
                && !strval(&o["id"]).is_empty()
                && (o["category"] == "model" || (!truth(&o["category"]) && o["id"] == "model"))
        });
        let legacy = &session["models"];
        let current = option
            .map(|o| &o["currentValue"])
            .unwrap_or(&legacy["currentModelId"]);
        let mut entries = if let Some(o) = option {
            choices(o)
                .into_iter()
                .map(|v| (&v["value"], &v["name"]))
                .collect::<Vec<_>>()
        } else {
            list(&legacy["availableModels"])
                .iter()
                .map(|v| (&v["modelId"], &v["name"]))
                .collect()
        };
        if option.is_none() && safe_id(current) && !entries.iter().any(|(v, _)| *v == current) {
            entries.push((current, &V::Null))
        }
        let mut ids = HashSet::new();
        let mut order = vec![];
        let mut names = HashMap::new();
        let mut aliases = HashMap::new();
        for (v, n) in entries {
            let value = strval(v);
            if value.is_empty() {
                continue;
            }
            if ids.insert(value.to_owned()) {
                order.push(v)
            }
            names.insert(value, strval(n));
            if let Some(name) = n.as_str() {
                aliases
                    .entry(name.to_owned())
                    .and_modify(|e| *e = None)
                    .or_insert_with(|| Some(value.to_owned()));
            }
        }
        let mut rows = vec![];
        for v in order {
            let value = strval(v);
            let name = names[value];
            let unique = label(name) && aliases.get(name).is_some_and(Option::is_some);
            let id = if safe_id(v) && !value.starts_with("acp-alias:") {
                value.to_owned()
            } else if unique && (!ids.contains(name) || name == value) {
                format!("acp-alias:{:x}", Sha256::digest(name.as_bytes()))
            } else {
                continue;
            };
            rows.push((
                value.to_owned(),
                id.clone(),
                if unique { name.to_owned() } else { id },
            ))
        }
        Self {
            config: option.map(|v| v["id"].clone()).unwrap_or_default(),
            current: current.clone(),
            legacy: option.is_none() && truth(legacy),
            level: level(config).unwrap_or_default(),
            speed: speed(config).unwrap_or_default(),
            rows,
            ids,
            aliases,
        }
    }
    fn resolve(&self, model: &str, listed: bool) -> Option<String> {
        if listed {
            return self.rows.iter().find(|r| r.1 == model).map(|r| r.0.clone());
        }
        if self.ids.contains(model) {
            return Some(model.to_owned());
        }
        self.aliases.get(model).cloned().flatten()
    }
    fn snapshot(&self, selected: &V) -> V {
        let mut current = "";
        let mut models = vec![];
        for (value, id, label) in &self.rows {
            if selected == value {
                current = id;
                if models.len() == 200 {
                    models.pop();
                }
            } else if models.len() == 200 {
                continue;
            }
            models.push(json!({"id":id,"label":label}))
        }
        json!({"current":current,"models":models})
    }
}
fn bump(s: &mut V, key: &str) {
    s[key] = json!(s[key].as_u64().unwrap_or_default() + 1)
}
fn pinned(s: &V) -> bool {
    s["pinned"]["value"] == s["active"] && s["pinned"]["id"] == s["catalog"]["current"]
}

impl Machine<'_> {
    fn observe(&mut self, o: &Options, selected: &V) {
        let s = &mut self.state;
        let mut catalog = o.snapshot(selected);
        let id = catalog["current"].clone();
        if s["active"] != *selected || s["catalog"]["current"] != id {
            bump(s, "modelRev")
        }
        let row = list(&catalog["models"])
            .iter()
            .position(|row| row["id"] == id && selected == &o.current);
        let (level, speed) = if row.is_some() {
            (&o.level, &o.speed)
        } else {
            (&V::Null, &V::Null)
        };
        // Detect reversals even if a later update restores the initial value.
        let level_changed = s["level"]["configId"] != level["configId"];
        let speed_changed = !same_selector(&s["speed"], speed);
        let different = s["speed"]["current"] != speed["current"];
        let reversed = truth(&s["speed"]) && different && speed["current"] != self.opts["fast"];
        let changed_target = s["level"]["current"] == self.opts["effort"]
            && (level["current"] != self.opts["effort"] || speed_changed || different);
        if level_changed || s["level"]["current"] != level["current"] || speed_changed || reversed {
            bump(s, "settingsRev")
        }
        if level_changed || changed_target || (truth(&s["speed"]) && speed_changed) || reversed {
            bump(s, "effortRev")
        }
        if let Some(index) = row {
            if truth(level) {
                catalog["models"][index]["reasoning"] = level["reasoning"].clone()
            }
            if truth(&level["current"]) {
                catalog["effort"] = level["current"].clone()
            }
            if truth(speed) {
                catalog["models"][index]["fast"] = speed["current"].clone()
            }
        }
        bump(s, "revision");
        s["level"] = level.clone();
        s["speed"] = speed.clone();
        s["active"] = selected.clone();
        s["legacy"] = json!(o.legacy);
        s["catalog"] = catalog;
    }
    fn acp_model(&mut self, data: &V) -> Step {
        let id = data
            .get("sessionId")
            .filter(|v| !v.is_null())
            .unwrap_or(&self.session)
            .clone();
        self.ready(&id);
        let o = Options::parse(data);
        self.observe(&o, &o.current);
        let id = &self.opts["model"];
        if !truth(id) {
            return self.acp_prompt();
        }
        let value = (model(id)
            .then(|| o.resolve(strval(id), truth(&self.opts["fromCatalog"])))
            .flatten())
        .ok_or("助手未提供唯一匹配的模型，请检查模型 ID 或留空")?;
        if o.current == value {
            return self.acp_prompt();
        }
        let selected = json!(value);
        self.state["pending"] = json!({"value":value,"config":o.config,"revision":self.state["revision"],"target":o.snapshot(&selected)});
        if truth(&o.config) {
            self.request(
                "session/set_config_option",
                json!({"sessionId":self.session,"configId":o.config,"value":value}),
                "model",
            )
        } else {
            self.request(
                "session/set_model",
                json!({"sessionId":self.session,"modelId":value}),
                "model",
            )
        }
        Ok(())
    }
    fn model_ack(&mut self, data: &V) -> Step {
        let pending = self.state["pending"].take();
        let value = &pending["value"];
        let msg = "助手未切换到所选模型，请重新选择";
        if truth(&data["models"]) || (truth(&pending["config"]) && truth(&data["configOptions"])) {
            let next = Options::parse(data);
            require(next.current == *value, msg)?;
            self.observe(&next, value)
        } else if self.state["revision"] == pending["revision"] {
            self.state["active"] = value.clone();
            self.state["catalog"] = pending["target"].clone();
            self.state["level"] = V::Null;
            self.state["speed"] = V::Null;
            bump(&mut self.state, "modelRev");
        } else {
            require(
                self.state["active"] == *value
                    && self.state["catalog"]["current"] == pending["target"]["current"],
                msg,
            )?
        }
        self.acp_prompt()
    }
    fn acp_prompt(&mut self) -> Step {
        let o = self.opts;
        let s = &mut self.state;
        let explicit = o.get("effort").is_some() && o["effort"] != "";
        require(o.get("fast").is_none_or(V::is_boolean), "快速模式设置无效")?;
        let listed = truth(&o["fromCatalog"]) && truth(&o["model"]);
        if explicit || o.get("fast").is_some() || listed {
            if s["pinned"].is_null() {
                s["pinned"] = json!({"value":s["active"],"id":if listed{&o["model"]}else{&s["catalog"]["current"]}})
            }
            require(pinned(s), "助手模型已更改，请重新选择")?
        }
        if !explicit {
            return self.acp_speed();
        }
        let level = &s["level"];
        require(
            effort(&o["effort"])
                && list(&level["reasoning"]["efforts"])
                    .iter()
                    .any(|v| v["id"] == o["effort"]),
            "当前模型不支持所选推理等级，请重新选择",
        )?;
        if level["current"] == o["effort"] {
            return self.acp_speed();
        }
        let id = level["configId"].clone();
        s["pending"] = json!({"id":id,"modelRev":s["modelRev"],"effortRev":s["effortRev"],"revision":s["revision"]});
        self.request(
            "session/set_config_option",
            json!({"sessionId":self.session,"configId":id,"value":o["effort"]}),
            "effort",
        );
        Ok(())
    }
    fn effort_ack(&mut self, data: &V) -> Step {
        let s = &mut self.state;
        let p = s["pending"].take();
        let effort = &self.opts["effort"];
        require(s["modelRev"] == p["modelRev"], "助手模型已更改，请重新选择")?;
        let next = Options::parse(data);
        require(
            p["effortRev"] == s["effortRev"]
                && !(p["revision"] != s["revision"]
                    && s["level"]["current"] == *effort
                    && (!same_selector(&s["speed"], &next.speed)
                        || s["speed"]["current"] != next.speed["current"])),
            "助手推理等级或速度选项已更改，请重新选择",
        )?;
        self.observe(&next, &next.current);
        require(
            pinned(&self.state)
                && self.state["level"]["configId"] == p["id"]
                && self.state["level"]["current"] == *effort,
            "助手未确认所选模型和推理等级，请重新选择",
        )?;
        self.acp_speed()
    }
    fn acp_speed(&mut self) -> Step {
        let Some(fast) = self.opts.get("fast") else {
            return self.submit();
        };
        let speed = &self.state["speed"];
        require(truth(speed), "当前模型或推理等级不支持快速模式，请重新选择")?;
        if speed["current"] == *fast {
            return self.submit();
        }
        let mut params = json!({"sessionId":self.session,"configId":speed["configId"],"value":speed[if fast==true{"on"}else{"off"}]});
        if speed["type"] == "boolean" {
            params["type"] = json!("boolean")
        }
        self.state["pending"] = select(&self.state, &["modelRev", "settingsRev"]);
        self.request("session/set_config_option", params, "speed");
        Ok(())
    }
    fn submit(&mut self) -> Step {
        self.state["running"] = json!(true);
        self.state["calls"] = json!({});
        let text = self.state["text"].take();
        self.request(
            "session/prompt",
            json!({"sessionId":self.session,"prompt":[{"type":"text","text":text}]}),
            "submitted",
        );
        Ok(())
    }
    fn permission(&mut self, id: &V, p: &V) {
        let tool = &p["toolCall"];
        let mut entry = json!({});
        extend(
            &mut entry,
            &self.state["calls"][tool["toolCallId"].to_string()],
        );
        extend(&mut entry, tool);
        let reply = |option: Option<&V>| {
            let outcome = if let Some(option) = option {
                json!({"outcome":"selected","optionId":option["optionId"]})
            } else {
                json!({"outcome":"cancelled"})
            };
            json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
        };
        let find = |kind: &str| list(&p["options"]).iter().find(|o| o["kind"] == kind);
        let once = find("allow_once");
        let deny = reply(find("reject_once"));
        let title = strval(&entry["title"]);
        if !once.is_some_and(|o| truth(&o["optionId"]))
            || title.is_empty()
            || truth(&entry["tooLarge"])
            || (entry["rawInput"].is_null()
                && list(&entry["locations"]).is_empty()
                && list(&entry["content"]).is_empty())
        {
            self.report(
                "status",
                "审批信息不足或未提供单次授权，已拒绝。请在终端中确认。",
            );
            return self.write(deny);
        }
        let detail = select(&entry, &["kind", "rawInput", "locations", "content"]);
        self.ask(
            id,
            format!("{title}\n{detail:#}"),
            reply(once),
            deny,
            Some(reply(None)),
        )
    }
    fn acp_receive(&mut self, f: &V) -> Step {
        let method = strval(&f["method"]);
        let p = &f["params"];
        if method == "$/cancel_request" {
            self.revoked(&p["id"]);
            return Ok(());
        }
        let same = p.get("sessionId") == Some(&self.session);
        let running = same && self.state["running"] == true;
        if f.get("id").is_some() && !method.is_empty() {
            if running && method == "session/request_permission" {
                self.permission(&f["id"], p)
            } else {
                self.write(json!({"jsonrpc":"2.0","id":f["id"],"error":{"code":-32601,"message":"Unsupported request"}}))
            }
            return Ok(());
        }
        if method != "session/update" || self.state["catalog"].is_null() || !same {
            return Ok(());
        }
        let u = &p["update"];
        match strval(&u["sessionUpdate"]) {
            "config_option_update" => {
                let next = Options::parse(u);
                if self.state["legacy"] == true && !truth(&next.config) && !truth(&u["models"]) {
                    if truth(&self.state["level"]) || truth(&self.state["speed"]) {
                        bump(&mut self.state, "settingsRev");
                        bump(&mut self.state, "effortRev")
                    }
                    self.state["level"] = V::Null;
                    self.state["speed"] = V::Null;
                    let catalog = &mut self.state["catalog"];
                    if let Some(c) = catalog.as_object_mut() {
                        c.remove("effort");
                    }
                    if let Some(rows) = catalog["models"].as_array_mut() {
                        for row in rows {
                            *row = select(row, &["id", "label"])
                        }
                    }
                } else {
                    self.observe(&next, &next.current)
                }
            }
            "agent_message_chunk" if running && u["content"]["type"] == "text" => {
                self.report("text", u["content"]["text"].clone())
            }
            "tool_call" | "tool_call_update" if running => {
                let key = u["toolCallId"].to_string();
                let calls = self.state["calls"]
                    .as_object_mut()
                    .ok_or("无效的工具请求")?;
                if matches!(strval(&u["status"]), "completed" | "failed") {
                    calls.remove(&key);
                } else {
                    require(
                        calls.contains_key(&key) || calls.len() < 128,
                        "同时待处理的工具请求过多",
                    )?;
                    let entry = calls.entry(key).or_insert_with(|| json!({}));
                    extend(entry, u);
                    if len(&entry.to_string()) > 10000 {
                        *entry = json!({"tooLarge":true})
                    }
                }
                if truth(&u["title"]) {
                    self.report("tool", u["title"].clone())
                }
            }
            _ => {}
        }
        Ok(())
    }
    pub(super) fn acp(&mut self, event: &str, data: &V) -> Step {
        match event {
            "init"=>{
                self.state["text"]=data.clone();
                self.request("initialize",json!({"protocolVersion":1,"clientInfo":{"name":"dsh-agent-workbench","version":"1.0.0"},
                    "clientCapabilities":{"session":{"configOptions":{"boolean":{}}}}}),"initialized")
            }
            "initialized"=>{
                require(data["protocolVersion"]==1,"助手不支持 ACP v1")?;
                let caps=&data["agentCapabilities"];
                let mut params=json!({"cwd":self.opts["cwd"],"mcpServers":[]});
                let method=if truth(&self.session) {
                    params["sessionId"]=self.session.clone();
                    if truth(&caps["sessionCapabilities"]["resume"]){"session/resume"}
                    else if truth(&caps["loadSession"]){"session/load"}
                    else{return Err("该助手版本不支持恢复历史，请新建聊天".into())}
                }else{"session/new"};
                self.request(method,params,"setup")
            }
            "setup"=>self.acp_model(data)?,
            "model"=>self.model_ack(data)?,
            "effort"=>self.effort_ack(data)?,
            "speed"=>{
                let p=self.state["pending"].take();
                let changed=|s:&V|s["modelRev"]!=p["modelRev"]||s["settingsRev"]!=p["settingsRev"];
                require(!changed(&self.state),"助手模型、推理等级或速度选项已更改，请重新选择")?;
                let next=Options::parse(data);
                self.observe(&next,&next.current);
                require(!changed(&self.state)&&self.state["speed"]["current"]==self.opts["fast"],"助手未确认所选模型、推理等级和快速模式，请重新选择")?;
                self.submit()?
            }
            "prompt"=>{self.state["text"]=data.clone();self.acp_prompt()?}
            "submitted"=>{
                self.state["running"]=json!(false);
                self.done(match strval(&data["stopReason"]){
                    "end_turn"=>"","max_tokens"=>"已达到输出长度上限","max_turn_requests"=>"已达到工具调用上限",
                    "refusal"=>"助手拒绝了此请求","cancelled"=>"助手已取消操作",_=>"助手未正常结束本轮"
                })
            }
            "receive"=>self.acp_receive(data)?,
            "cancel" if self.state["running"]==true=>self.write(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":self.session}})),
            _=>{}
        }
        Ok(())
    }
}
