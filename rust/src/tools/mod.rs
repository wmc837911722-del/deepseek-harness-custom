mod meegle;
mod preview;
mod provision;
mod wechat;
mod workflow;
use serde_json::Value;
mod secretary;

pub fn dispatch(op: &str, args: Value) -> Result<Value, String> {
    match op.split_once('.') {
        Some(("provision", name)) => provision::dispatch(name, args),
        Some(("preview", name)) => preview::dispatch(name, args),
        Some(("wechat", name)) => wechat::dispatch(name, args),
        Some(("meegle", name)) => meegle::dispatch(name, args),
        Some(("workflow", name)) => workflow::dispatch(name, args),
        Some(("secretary", name)) => secretary::dispatch(name, args),
        _ => Err(format!("Unsupported tools operation: {op}")),
    }
}
