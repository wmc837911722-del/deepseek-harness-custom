use super::{list, on, text, units};
use serde_json::{json, Value};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

fn whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}
fn key(s: &str) -> String {
    s.nfkc()
        .filter(|c| !whitespace(*c))
        .collect::<String>()
        .to_lowercase()
}
fn brief(plan: &Value, full: bool) -> String {
    let rows = list(&plan["positions"]);
    if full && rows.is_empty() {
        return String::new();
    }
    let mut result = String::from("初始专员规划（不含负责人，仅供核对，以当前授权为准）");
    for (index, p) in rows.iter().enumerate() {
        result.push_str(&format!(
            "\n{}. {}｜{}｜交付 {}",
            index + 1,
            text(&p["name"]),
            text(&p["responsibility"]),
            text(&p["deliverable"])
        ));
    }
    if full {
        result.push_str("\n负责人只统筹、派单和验收。按本次授权用 bot_send_message 给负责人下达组建工单，带上以上逐岗方案。由负责人先用 bot_list 核对本部成员，合适的复用，缺岗才用 bot_create 逐岗创建不同 Bot，沿用岗位名，写明职责和交付物。核对实际名册后逐岗回报新建、复用或受阻情况。未获配员授权时只汇报方案。");
    }
    result
}

fn plan(a: &Value) -> Result<Value, String> {
    let mode = text(&a["staffing"]);
    if !matches!(mode, "empty" | "lead_only" | "single_scope" | "multi_scope") {
        return Err("请先明确建部范围 staffing，再按实际需求规划岗位。".into());
    }
    if a.get("positions").is_some() && !a["positions"].is_array() {
        return Err("positions 必须是岗位数组。".into());
    }
    let rows = list(&a["positions"]);
    match mode {
        "empty" | "lead_only" if !rows.is_empty() => {
            return Err("空部门或只设负责人不能同时安排专员。".into())
        }
        "single_scope" | "multi_scope"
            if (mode == "single_scope" && rows.len() != 1)
                || (mode == "multi_scope" && rows.len() < 2) =>
        {
            return Err(
                "单一专业需一个专员，多项独立职责至少拆为两个专员。负责人不计入岗位。".into(),
            )
        }
        _ => {}
    }
    let mut seen = HashSet::new();
    let mut positions = vec![];
    for row in rows {
        let mut p = json!({});
        for (field, label, limit) in [
            ("name", "名称", 60),
            ("responsibility", "职责", 300),
            ("deliverable", "交付物", 300),
        ] {
            let value = text(&row[field])
                .split(whitespace)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            if value.is_empty() || units(&value) > limit {
                return Err(format!("请填写每岗的{label}，最多 {limit} 字符。"));
            }
            if !seen.insert((field, key(&value))) {
                return Err(format!("岗位{label}重复，请划清职责和交付边界。"));
            }
            p[field] = Value::String(value);
        }
        positions.push(p);
    }
    let result = json!({"staffing":mode,"positions":positions});
    let max = a["limit"]
        .as_u64()
        .ok_or("Missing message limit")?
        .saturating_sub(1024);
    if units(&brief(&result, true)) as u64 > max {
        return Err("岗位方案过长，无法完整交接。请精简每岗描述，保留全部岗位后重试。".into());
    }
    Ok(result)
}

fn status(a: &Value) -> String {
    let positions = list(&a["plan"]["positions"]);
    if positions.is_empty() {
        return String::new();
    }
    let names: HashSet<_> = list(&a["roster"])
        .iter()
        .filter(|b| b["team"] == a["team"] && b["role"] != "primary" && !on(&b["lead"]))
        .map(|b| key(text(&b["name"])))
        .collect();
    let missing: Vec<_> = positions
        .iter()
        .map(|p| text(&p["name"]))
        .filter(|name| !names.contains(&key(name)))
        .collect();
    let suffix = if missing.is_empty() {
        String::new()
    } else {
        format!("，未匹配 {}", missing.join("、"))
    };
    format!(
        "初始专员按岗位名称匹配 {}/{}{}。以负责人核实的实际分工为准。",
        positions.len() - missing.len(),
        positions.len(),
        suffix
    )
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    match op {
        "plan" => plan(a),
        "brief" | "list" => Ok(Value::String(brief(a, op == "brief"))),
        "status" => Ok(Value::String(status(a))),
        _ => Err("Unknown staffing operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_deliverables() {
        let mut a = json!({"staffing":"multi_scope","limit":8000,"positions":[{"name":"A","responsibility":"拆单","deliverable":"计划"},{"name":" Ａ ","responsibility":"评审","deliverable":"评审记录"}]});
        assert!(plan(&a).unwrap_err().contains("名称重复"));
        a["positions"][1]["name"] = json!("审查");
        let p = plan(&a).unwrap();
        assert!(status(&json!({"plan":p,"team":"a","roster":[{"team":"a","name":"Ａ","lead":true},{"team":"b","name":"审查"}]})).contains("0/2"));
        a["limit"] = json!(1025);
        assert!(plan(&a).unwrap_err().contains("过长"));
    }
}
