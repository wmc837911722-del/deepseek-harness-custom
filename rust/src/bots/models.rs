use super::{list, on, text, units};
use serde_json::{json, Value};

// Provider identifiers only. Actual model identifiers and supported efforts
// are read from the user's current provider catalog on every change.
const STANDARD: &str = "codex-cli";
const FAST: &str = "codex-cli-fast";

fn speed(provider: &str) -> Option<&'static str> {
    match provider {
        STANDARD => Some("standard"),
        FAST => Some("fast"),
        _ => None,
    }
}

fn route(provider: &str, mode: &Value) -> Result<&'static str, String> {
    match (speed(provider), text(mode)) {
        (Some(_), "standard") => Ok(STANDARD),
        (Some(_), "fast") => Ok(FAST),
        _ => Err("当前来源不支持所选速度。Codex CLI 可选标准或快速模式。".into()),
    }
}

fn compatible(a: &Value, b: &Value) -> bool {
    speed(text(a)).is_some() && speed(text(b)).is_some()
}

// Compiled once into the prebuilt browser bundle. The UI has no native
// module loader. Only matching transitions replace a user's chosen route.
fn picker() -> Value {
    json!({
        "routes": {"standard":STANDARD, "fast":FAST},
        "transitions":[
            {"previous":FAST,"selected":STANDARD,"available":true,"result":{"provider":FAST}},
            {"previous":FAST,"selected":STANDARD,"available":false,"result":{"changedToStandard":true}},
        ],
    })
}

fn selection(model: &Value) -> Value {
    if !on(&model["provider"]) || !on(&model["model"]) {
        return Value::Null;
    }
    let mut out = json!({"provider":model["provider"],"model":model["model"]});
    if on(&model["reasoningEffort"]) {
        out["reasoningEffort"] = model["reasoningEffort"].clone();
    }
    out
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    let input = &a["input"];
    let previous = &a["previous"];
    match op {
        "picker" => Ok(picker()),
        "route" => Ok(json!(route(text(&a["provider"]), &a["speed"])?)),
        "speed" => Ok(json!(speed(text(&a["provider"])))),
        "selection" => Ok(selection(input)),
        "memory" => {
            for candidate in [&a["memory"], &a["bot"]] {
                if on(candidate) {
                    return Ok(selection(candidate));
                }
            }
            if a["pendingReset"] == true {
                Ok(Value::Null)
            } else {
                Ok(selection(&a["current"]))
            }
        }

        "request" => {
            let mut request = input.clone();
            if input.get("speed").is_none() && compatible(&input["provider"], &previous["provider"])
            {
                request["provider"] = previous["provider"].clone();
            }
            Ok(request)
        }
        "validate" => {
            let mut provider = text(&input["provider"]).trim();
            let model = text(&input["model"]).trim();
            let effort = text(&input["reasoningEffort"]);
            if provider.is_empty()
                || model.is_empty()
                || units(provider) > 200
                || units(model) > 200
                || (input.get("reasoningEffort").is_some()
                    && (!(1..=32).contains(&effort.len())
                        || !effort.bytes().all(|c| {
                            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-')
                        })))
            {
                return Err("请使用有效的模型来源、型号和推理档位。可用 bot_model 查询。".into());
            }
            if let Some(speed) = input.get("speed") {
                provider = route(provider, speed)?;
            }
            let mut result = json!({"provider":provider,"model":model});
            if !effort.is_empty() {
                result["effort"] = json!(effort)
            }
            Ok(result)
        }
        "check" => {
            let model = text(&input["model"]);
            let provider = text(&input["provider"]);
            if !list(&a["ids"]).contains(&input["model"]) {
                return Err(format!(
                    "模型 {model} 在 {provider} 不可用。可用 bot_model 查询该来源支持的选项。"
                ));
            }
            let efforts = list(&a["efforts"]);
            if let Some(effort) = input.get("effort") {
                if !efforts.contains(effort) {
                    return Err(format!("模型 {model} 不支持推理档位 {}。", text(effort)));
                }
            }
            let mut result = input.clone();
            if efforts.contains(&a["defaultEffort"]) {
                result["defaultEffort"] = a["defaultEffort"].clone()
            }
            Ok(result)
        }
        "configured" => {
            let preserve = previous["model"] == input["model"]
                && (previous["provider"] == input["provider"]
                    || compatible(&previous["provider"], &input["provider"]));
            let effort = if !input["effort"].is_null() {
                &input["effort"]
            } else if preserve && list(&input["efforts"]).contains(&previous["reasoningEffort"]) {
                &previous["reasoningEffort"]
            } else {
                &input["defaultEffort"]
            };
            let mut result = json!({"provider":input["provider"],"model":input["model"]});
            if on(effort) {
                result["reasoningEffort"] = effort.clone()
            }
            Ok(result)
        }
        _ => Err("Unknown model operation".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selector_preserves_only_supported_provider_modes() {
        assert_eq!(route(STANDARD, &json!("fast")).unwrap(), FAST);
        assert_eq!(route(FAST, &json!("standard")).unwrap(), STANDARD);
        assert!(route("external", &json!("fast")).is_err());
        let a = json!({"current":{"provider":"p","model":"local","private":"omit"},"pendingReset":true});
        assert_eq!(call("memory", &a).unwrap(), Value::Null);
        let mut b = a;
        b["pendingReset"] = json!(false);
        assert_eq!(
            call("memory", &b).unwrap(),
            json!({"provider":"p","model":"local"})
        );
    }
    #[test]
    fn custom_models_keep_supported_effort() {
        let a = json!({"previous":{"provider":"p","model":"new","reasoningEffort":"x"},"input":{"provider":"p","model":"new","efforts":["x"],"defaultEffort":"y"}});
        assert_eq!(call("configured", &a).unwrap()["reasoningEffort"], "x");
        assert!(call(
            "validate",
            &json!({"input":{"provider":"p","model":"new","speed":"fast"}})
        )
        .is_err());
    }
}
