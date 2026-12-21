use super::*;
use std::collections::HashSet;

pub(super) fn schema() -> Value {
    json!({"type":"object","additionalProperties":false,"required":["text","toolCalls"],"properties":{
        "text":{"type":"string"},"toolCalls":{"type":"array","items":{
            "type":"object","additionalProperties":false,"required":["name","arguments"],
            "properties":{"name":{"type":"string"},"arguments":{"type":"string"}}
        }}
    }})
}

fn parse(raw: &Value) -> Value {
    let parsed: Value = serde_json::from_str(text(raw)).unwrap_or_default();
    if parsed["text"].is_string() && parsed["toolCalls"].is_array() {
        parsed
    } else {
        Value::Null
    }
}

fn safe_numbers(value: &Value) -> bool {
    match value {
        Value::Array(a) => a.iter().all(safe_numbers),
        Value::Object(o) => o.values().all(safe_numbers),
        Value::Number(n) => n
            .as_f64()
            .is_some_and(|v| v.is_finite() && (v.fract() != 0.0 || v.abs() <= MAX_SAFE as f64)),
        _ => true,
    }
}
fn unescaped(input: &str) -> bool {
    let mut quoted = false;
    let mut bytes = input.bytes();
    while let Some(byte) = bytes.next() {
        match byte {
            b'"' => quoted = !quoted,
            b'\\' if quoted => {
                bytes.next();
            }
            0..=31 if quoted => return true,
            _ => (),
        }
    }
    false
}
fn arguments(value: &Value) -> Result<String, &'static str> {
    const OBJECT: &str =
        "Arguments must decode to a JSON object. Use the fields from the current tool schema.";
    if value.is_object() {
        if !safe_numbers(value) {
            return Err("Serialize the argument object as JSON text so its numeric values can be preserved.");
        }
        return Ok(value.to_string());
    }
    // Keep the original encoded bytes, particularly large integers and regexes.
    let mut input = value.as_str().ok_or(OBJECT)?.to_owned();
    for depth in 0..=1 {
        match serde_json::from_str::<Value>(&input){
            Ok(Value::Object(_))=>return Ok(input),
            Ok(Value::String(decoded)) if depth==0=>input=decoded,
            Ok(_)=>return Err(OBJECT),
            Err(_) if unescaped(&input)=>return Err(r"Arguments contain an unescaped control character inside a JSON string. Use JSON escapes such as \n, \r, and \t, and preserve the decoded value."),
            Err(_)=>return Err("Arguments contain invalid JSON syntax. Rebuild the argument object and serialize it once as JSON."),
        }
    }
    Err(OBJECT)
}

fn inspect(a: &Value) -> Value {
    let answer = &a["reply"];
    let body = text(&answer["text"]);
    let stop = array(&a["stops"])
        .iter()
        .map(text)
        .filter(|s| !s.is_empty())
        .filter_map(|s| body.find(s))
        .min();
    let visible = &body[..stop.unwrap_or(body.len())];
    let mut blocks = vec![];
    if !visible.is_empty() {
        blocks.push(json!({"type":"text","text":visible}));
    }
    if stop.is_some() {
        return json!({"blocks":blocks});
    }
    // All calls must belong to the active tool set before even a lookup is permitted.
    let calls = array(&answer["toolCalls"]);
    let names: HashSet<_> = array(&a["names"])
        .iter()
        .filter_map(Value::as_str)
        .collect();
    if calls
        .iter()
        .any(|call| !call["name"].as_str().is_some_and(|n| names.contains(n)))
    {
        return json!({"error":fault("INVALID_RESPONSE","Codex requested a tool outside the active Harness tool set.")});
    }
    let deferred: HashSet<_> = array(&a["deferred"]).iter().map(text).collect();
    let mut seen = HashSet::new();
    let lookups: Vec<_> = calls
        .iter()
        .map(|call| text(&call["name"]))
        .filter(|name| deferred.contains(name) && seen.insert(*name))
        .collect();
    if !lookups.is_empty() {
        return json!({"lookups":lookups});
    }
    for (index, call) in calls.iter().enumerate() {
        let name = &call["name"];
        match arguments(&call["arguments"]) {
            Ok(encoded) => blocks.push(json!({"type":"tool-call","name":name,"arguments":encoded})),
            Err(reason) => return json!({"issue":{"tool":name,"callIndex":index,"reason":reason}}),
        }
    }
    if blocks.is_empty() {
        return json!({"error":fault("EMPTY_RESPONSE","Codex CLI returned an empty response without any text or tool calls.")});
    }
    json!({"blocks":blocks})
}

fn usage(samples: &[Value]) -> Option<Value> {
    let (mut input, mut output, mut cached, mut reasoning) = (0u64, 0u64, Some(0u64), Some(0u64));
    for sample in samples {
        let i = count(&sample["input_tokens"])?;
        let o = count(&sample["output_tokens"])?;
        input += i;
        output += o;
        if input > MAX_SAFE || output > MAX_SAFE {
            return None;
        }
        let cache = &sample["cached_input_tokens"];
        let c = if cache.is_null() {
            Some(0)
        } else {
            count(cache)
        };
        cached = cached.zip(c.filter(|v| *v <= i)).map(|(sum, v)| sum + v);
        let r = if sample["reasoning_output_tokens"].is_null() {
            &sample["output_tokens_details"]["reasoning_tokens"]
        } else {
            &sample["reasoning_output_tokens"]
        };
        reasoning = reasoning
            .zip(count(r).filter(|v| *v <= o))
            .map(|(sum, v)| sum + v);
    }
    let mut data = json!({"inputTokens":input-cached.unwrap_or_default(),"outputTokens":output});
    if input + output <= MAX_SAFE {
        data["totalTokens"] = json!(input + output);
    }
    if let Some(n) = cached {
        data["cacheReadTokens"] = json!(n);
    }
    if let Some(n) = reasoning {
        data["reasoningTokens"] = json!(n);
    }
    Some(json!({"type":"usage","usage":data}))
}
fn events(a: &Value) -> Value {
    let mut events = Vec::new();
    let mut tools = false;
    for (index, block) in array(&a["blocks"]).iter().enumerate() {
        let kind = &block["type"];
        events.push(json!({"type":"block-start","index":index,"blockType":kind}));
        if kind == "text" {
            events.push(json!({"type":"text-delta","index":index,"text":block["text"]}));
        } else {
            tools = true;
            events.push(json!({"type":"tool-call-delta","index":index,"id":block["id"],"name":block["name"],"argumentsDelta":block["arguments"]}));
        }
        events.push(json!({"type":"block-end","index":index,"block":block}));
    }
    events.extend(usage(array(&a["usages"])));
    events.push(json!({"type":"finish","reason":{"kind":if tools {"tool-calls"} else {"stop"}}}));
    Value::Array(events)
}

// Discovery, one argument correction, and one interrupted/empty continuation
// have independent budgets. Never carry the rejected draft into a new prompt.
fn retry(a: &Value) -> Output {
    let error = text(&a["code"]);
    let mut next = pick(
        &a["state"],
        &[
            "mode",
            "input",
            "correction",
            "usedCorrection",
            "retryPrevious",
        ],
    );
    if a["native"] == true && matches!(error, "EMPTY_RESPONSE" | "CODEX_TURN_IDLE_INTERRUPTED") {
        let empty = error == "EMPTY_RESPONSE";
        if truthy(&next["retryPrevious"]) {
            return Err(fault(
                "INVALID_RESPONSE",
                if empty {
                    "Codex 续答后仍然返回空回复。"
                } else {
                    "Codex 续答时再次超时，原生轮次已停止。"
                },
            ));
        }
        let reason = if empty {
            "The model returned no answer."
        } else {
            "The preceding model turn was interrupted after an idle timeout."
        };
        next["retryPrevious"] = json!(reason);
        next["input"]["conversation"] = json!([]);
        next["input"]["retryPreviousModelStep"] = json!(reason);
    } else if a["failed"] == true {
        return Ok(Value::Null);
    } else if a["lookups"].is_array() {
        let mut input = json!({"tools":a["tools"],"lookedUpTools":a["lookups"],"conversation":next["input"]["conversation"]});
        if truthy(&next["retryPrevious"]) {
            input["retryPreviousModelStep"] = next["retryPrevious"].clone();
        }
        next["input"] = input;
        next["mode"] = json!("expanded");
        next["correction"] = Value::Null;
    } else {
        let issue = &a["issue"];
        if next["usedCorrection"] == true {
            return Err(fault("INVALID_RESPONSE",format!("Expected JSON object arguments for Harness tool {} after one correction (call {}).",
                text(&issue["tool"]),count(&issue["callIndex"]).unwrap_or_default()+1)));
        }
        next["usedCorrection"] = json!(true);
        next["correction"] = issue.clone();
        next["input"]["toolCallCorrection"] = issue.clone();
    }
    Ok(next)
}
fn native_result(a: &Value) -> Output {
    if a["terminal"] != "completed" {
        return Err(fault("CODEX_TURN", "Codex 未完成这一轮请求。"));
    }
    if a.get("answer").is_none() || a["answer"] == "" {
        return Ok(json!({"text":"","toolCalls":[]}));
    }
    let reply = parse(&a["answer"]);
    if reply.is_null() {
        return Err(fault(
            "INVALID_RESPONSE",
            "Codex did not return the structured Harness response.",
        ));
    }
    Ok(reply)
}

pub(super) fn dispatch(a: &Value) -> Output {
    Ok(match text(&a["op"]) {
        "parse" => parse(&a["raw"]),
        "inspect" => {
            let mut result = inspect(a);
            result["outcome"] = json!(if truthy(&result["issue"]) {
                "invalid-tool-arguments"
            } else if truthy(&result["error"]) {
                "invalid-response"
            } else {
                "completed"
            });
            result
        }
        "events" => events(a),
        "retry" => return retry(a),
        "interim" => {
            let samples = array(&a["usages"]);
            if a["failed"] == true && samples.len() <= 1 {
                Value::Null
            } else {
                usage(samples).unwrap_or_default()
            }
        }
        "nativeEvent" => match text(&a["method"]) {
            "error" if a["retry"] == true => json!("retry"),
            "item/completed" if a["itemType"] == "agentMessage" => json!("answer"),
            "thread/tokenUsage/updated" => json!("usage"),
            "turn/completed" => json!("terminal"),
            _ => Value::Null,
        },
        "nativeResult" => return native_result(a),
        "nativeUsage" => {
            let last = &a["usage"];
            let mut result = json!({});
            if count(&last["inputTokens"]).is_some() {
                result["context"] = json!({"inputTokens":last["inputTokens"]});
                if count(&a["size"]).is_some() {
                    result["context"]["size"] = a["size"].clone();
                }
            }
            if truthy(last) {
                result["usage"] = json!({"input_tokens":last["inputTokens"],"cached_input_tokens":last["cachedInputTokens"],
                "output_tokens":last["outputTokens"],"reasoning_output_tokens":last["reasoningOutputTokens"]});
            }
            result
        }
        "sampleFailure" => {
            if a["native"] != true {
                if a["billed"] == true {
                    json!({"accept":false})
                } else {
                    Value::Null
                }
            } else if a["code"] == "CODEX_TURN_IDLE_INTERRUPTED"
                && a["threadId"] == a["expected"]
                && valid_id(&a["threadId"])
                && valid_id(&a["turnId"])
            {
                json!({"accept":true,"outcome":"interrupted"})
            } else {
                Value::Null
            }
        }
        _ => return Err(fault("INVALID_REQUEST", "Unknown Codex reply operation.")),
    })
}
