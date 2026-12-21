mod authority;
mod delivery;
mod desktop;
mod events;
mod handoff;
mod investigation;
mod skills;
mod teams;
use serde_json::{json, Value};

mod media;
mod models;
mod queue;
mod staffing;

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn units(s: &str) -> usize {
    s.encode_utf16().count()
}
fn on(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn ticket_id(v: &Value) -> bool {
    let s = text(v);
    s.len() == 9
        && s.starts_with('t')
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

pub fn dispatch(op: &str, a: Value) -> Result<Value, String> {
    match op.split_once('.') {
        Some(("media", name)) => media::call(name, &a),
        Some(("queue", name)) => queue::call(name, &a),
        Some(("handoff", name)) => handoff::call(name, &a),
        Some(("authority", name)) => authority::call(name, &a),
        Some(("teams", name)) => teams::call(name, &a),
        Some(("skills", name)) => skills::call(name, &a),
        Some(("events", name)) => events::call(name, &a),
        Some(("desktop", name)) => desktop::call(name, &a),
        Some(("delivery", name)) => delivery::call(name, &a),
        Some(("investigation", name)) => investigation::call(name, &a),
        Some(("staff", name)) => staffing::call(name, &a),
        Some(("model", name)) => models::call(name, &a),
        _ if op == "validTicket" => Ok(json!(ticket_id(&a))),
        _ => Err(format!("Unsupported bots operation: {op}")),
    }
}
