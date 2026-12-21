//! Schedule validation and dispatch constraints. The host resolves time zones,
//! parses dates, inspects shell syntax and performs the actual schedule RPC.
use super::{list, on, text};
use serde_json::{json, Value};
fn clock(a: &Value) -> Result<String, String> {
    let raw = text(&a["time"]);
    let parts: Vec<_> = raw.trim().split(':').collect();
    let mut numbers = [0u8; 3];
    let error = || format!("time \"{raw}\" must be HH:MM");
    if !(2..=3).contains(&parts.len()) {
        return Err(error());
    }
    for (i, p) in parts.into_iter().enumerate() {
        if p.len() > 2 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return Err(error());
        }
        numbers[i] = p.parse().map_err(|_| error())?;
        if numbers[i] > if i == 0 { 23 } else { 59 } {
            return Err(error());
        }
    }
    let [h, m, s] = numbers;
    Ok(format!("{h:02}:{m:02}:{s:02}"))
}

fn timing(a: &Value) -> Result<Value, String> {
    let tz = &a["zone"];
    Ok(match text(&a["kind"]) {
        "at" => {
            if !on(&a["at"]) {
                return Err("at must be an ISO date-time, e.g. 2026-11-16T09:00:00+08:00".into());
            }
            json!({"kind":"at","at":a["at"]})
        }
        "every" => {
            let minutes = a["minutes"].as_f64().unwrap_or_default();
            if minutes < 1. {
                return Err("every_minutes must be at least 1".into());
            }
            json!({"kind":"every","every_seconds":(minutes*60.).round()})
        }
        "daily" => json!({"kind":"daily","daily":{"time":clock(a)?,"time_zone":tz}}),
        "weekly" => {
            let mut days: Vec<_> = list(&a["weekdays"])
                .iter()
                .filter_map(Value::as_f64)
                .filter(|n| (1.0..=7.).contains(n))
                .collect();
            days.sort_by(f64::total_cmp);
            days.dedup();
            if days.is_empty() {
                return Err("weekdays must list ISO weekdays, 1 = Monday … 7 = Sunday".into());
            }
            json!({"kind":"weekly","weekly":{"time":clock(a)?,"time_zone":tz,"weekdays":days}})
        }
        "cron" => {
            if !on(&a["cron"]) {
                return Err("cron needs a five-field expression".into());
            }
            json!({"kind":"cron","cron":{"expression":a["cron"],"time_zone":tz}})
        }
        _ => return Err("kind must be one of at, every, daily, weekly, cron".into()),
    })
}
fn wait(a: &Value) -> &'static str {
    let t = a["timeout"].as_f64().unwrap_or(f64::INFINITY);
    match text(&a["name"]) {
        "bash" | "pwsh" if a["sleep"] == true => "sleep",
        "bash" | "pwsh" if a["background"] != true && !(t > 0. && t <= 30_000.) => "command",
        "job_output" if a["wait"] == true && t > 5000. => "job",
        _ => "",
    }
}
pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "clock" => json!(clock(a)?),
        "timing" => return timing(a),
        "wait" => json!(wait(a)),
        "direct" => {
            json!(!on(&a["relay"]) && on(&a["thread"]) && !on(&a["parent"]) && !on(&a["nested"]))
        }
        "lookup" => json!(
            a["primary"] == true
                && matches!(
                    text(&a["action"]),
                    "update" | "run" | "pause" | "resume" | "delete"
                )
        ),
        "check" => {
            if !on(&a["target"]) || (a["target"] != a["actor"] && a["target"] != a["head"]) {
                return Err(
                    "The dispatcher can manage schedules only for itself and department heads."
                        .into(),
                );
            }
            Value::Null
        }
        "save" => {
            let fields: Vec<_> = ["title", "prompt", "timing"]
                .into_iter()
                .filter(|k| a[k] == true)
                .collect();
            if !on(&a["edit"]) && fields.len() != 3 {
                return Err("a new task needs a title, a prompt and a timing".into());
            }
            json!(fields)
        }
        _ => return Err(format!("unknown schedule operation {op}")),
    })
}
