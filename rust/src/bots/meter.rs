//! Pricing, billing windows and usage accounting. Rows are projected to
//! [input, output, cache read, cache write, model, task, bot, time,
//! provider, kind, ticket]. No prompts, titles or session IDs are needed.
use super::{list, on, text};
use serde_json::{json, Value};
use std::collections::HashMap;
const DAY: f64 = 86_400_000.;
fn num(a: &Value) -> f64 {
    a.as_f64().unwrap_or_default()
}
fn tokens(r: &Value) -> f64 {
    num(&r[0]) + num(&r[1]) + num(&r[2]) + num(&r[3])
}
fn cost<'a>(r: &Value, p: &'a Value) -> Option<(&'a str, f64)> {
    if !on(p) {
        return None;
    }
    let input = num(&p["input"]);
    let sum = num(&r[0]) * input
        + num(&r[2]) * p["cacheRead"].as_f64().unwrap_or(input)
        + num(&r[3]) * p["cacheWrite"].as_f64().unwrap_or(input)
        + num(&r[1]) * num(&p["output"]);
    Some((p["currency"].as_str().unwrap_or("USD"), sum / 1e6))
}

fn window(a: &Value) -> Value {
    let off = num(&a["tz"]) * 60_000.;
    let to = ((num(&a["now"]) + off) / DAY).floor() * DAY - off + DAY;
    let (from, bucket) = match text(&a["range"]) {
        "today" => (to - DAY, DAY / 24.),
        "30d" => (to - 30. * DAY, DAY),
        "90d" => (to - 90. * DAY, DAY),
        "all" => (0., DAY),
        _ => (to - 7. * DAY, DAY),
    };
    json!({"from":from,"to":to,"bucket":bucket})
}

fn inc(o: &mut Value, k: &str, n: f64) {
    o[k] = json!(num(&o[k]) + n)
}
fn charge(o: &mut Value, c: Option<(&str, f64)>) {
    if let Some((currency, amount)) = c {
        inc(&mut o["cost"], currency, amount)
    }
}
fn add(o: &mut Value, r: &Value, c: Option<(&str, f64)>) {
    if o["cost"].is_null() {
        o["cost"] = json!({});
        o["unpriced"] = json!(0)
    }
    for (i, k) in ["input", "output", "cacheRead", "cacheWrite"]
        .iter()
        .enumerate()
    {
        inc(o, k, num(&r[i]))
    }
    inc(o, "tokens", tokens(r));
    inc(o, "calls", 1.);
    if c.is_none() {
        inc(o, "unpriced", tokens(r))
    }
    charge(o, c)
}
fn bill(a: &Value, detail: bool) -> Value {
    let from = num(&a["from"]);
    let to = num(&a["to"]);
    let named = num(&a["bucket"]);
    let rows = list(&a["rows"]);
    let earliest = if from == 0. {
        rows.iter().map(|r| num(&r[7])).fold(to - named, f64::min)
    } else {
        from
    };
    let bucket = if from == 0. && to - earliest > 180. * DAY {
        7. * DAY
    } else {
        named
    };
    let key = |t: f64| to - ((to - t) / bucket).ceil() * bucket;
    let mut result = json!({"total":{},"prev":{},"bot":{},"model":{},"kind":{},"run":{},"ticket":{},"series":{}});
    if !detail {
        result["start"] = json!(key(from.max(earliest)));
        result["bucket"] = json!(bucket)
    }
    for r in rows {
        let p = &a["prices"][text(&r[4])];
        let c = cost(r, p);
        let t = num(&r[7]);
        if !detail && t < from {
            add(&mut result["prev"], r, c);
            continue;
        }
        add(&mut result["total"], r, c);
        if on(&r[5]) {
            add(&mut result["run"][text(&r[5])], r, c)
        }
        if detail {
            continue;
        }
        let bot = text(&r[6]);
        add(&mut result["bot"][bot], r, c);
        let model = &mut result["model"][format!("{}\n{}", text(&r[8]), text(&r[4]))];
        model["model"] = r[4].clone();
        model["provider"] = r[8].clone();
        add(model, r, c);
        add(&mut result["kind"][text(&r[9])], r, c);
        if on(&r[10]) {
            let ticket = &mut result["ticket"][text(&r[10])];
            if ticket["bot"].is_null() {
                ticket["bot"] = json!(bot)
            }
            add(ticket, r, c)
        }
        let stamp = key(t);
        let point = &mut result["series"][stamp.to_string()];
        if point.is_null() {
            *point = json!({"t":stamp,"cost":{},"byBot":{}})
        }
        inc(point, "tokens", tokens(r));
        inc(&mut point["byBot"], bot, tokens(r));
        charge(point, c);
    }
    result
}

fn compact(a: &Value) -> Value {
    let mut prices = json!({});
    let mut bare = HashMap::new();
    let vendors = [
        "openai",
        "anthropic",
        "deepseek",
        "gemini",
        "xai",
        "mistral",
        "moonshot",
        "dashscope",
        "zai",
        "minimax",
        "vertex_ai-language-models",
    ];
    for r in list(a) {
        let name = text(&r[0]);
        if name == "sample_spec"
            || (on(&r[1]) && !matches!(text(&r[1]), "chat" | "completion" | "responses"))
            || !r[3].is_number()
            || !r[4].is_number()
            || num(&r[3]) + num(&r[4]) == 0.
        {
            continue;
        }
        let mut p = json!({"input":r[3],"output":r[4],"currency":"USD"});
        if r[5].is_number() {
            p["cacheRead"] = r[5].clone()
        }
        if r[6].is_number() {
            p["cacheWrite"] = r[6].clone()
        }
        prices[name] = p.clone();
        if let Some((_, short)) = name.rsplit_once('/') {
            let rank = vendors
                .iter()
                .position(|v| *v == text(&r[2]))
                .unwrap_or(usize::MAX);
            let entry = bare.entry(short).or_insert((rank, p.clone()));
            if rank < entry.0 {
                *entry = (rank, p)
            }
        }
    }
    for (k, (_, p)) in bare {
        if prices[k].is_null() {
            prices[k] = p
        }
    }
    json!({"prices":prices})
}

fn paths(id: &str) -> Value {
    let mut names = vec![id];
    for (i, _) in id.match_indices('/') {
        names.push(&id[i + 1..])
    }
    let last = names.last().unwrap();
    let partial = last
        .rmatch_indices('-')
        .filter_map(|(i, _)| (i > 0).then_some(&last[..i]))
        .collect::<Vec<_>>();
    json!([
        ["user", names, false],
        ["catalog", names, false],
        ["catalog", partial, true]
    ])
}

fn summary(a: &Value) -> Value {
    let mut counts = json!({});
    let mut runs = json!({});
    let mut schedules = json!({});
    for (i, t) in list(&a["tasks"]).iter().enumerate() {
        inc(&mut counts, text(&t[0]), 1.);
        if on(&t[1]) {
            inc(&mut runs, text(&t[1]), 1.)
        }
        if !on(&t[2]) {
            continue;
        }
        let s = &mut schedules[text(&t[2])];
        if s.is_null() {
            *s = json!({"id":t[2],"bot":t[0],"first":i,"cost":{}})
        }
        inc(s, "runs", 1.);
        inc(s, "tokens", num(&t[3]));
        if let Some(cost) = t[4].as_object() {
            for (c, v) in cost {
                inc(&mut s["cost"], c, num(v))
            }
        }
    }
    for id in list(&a["live"]) {
        if on(id) {
            inc(&mut runs, text(id), 1.)
        }
    }
    let t = &a["totals"];
    let base = num(&t["input"]) + num(&t["cacheRead"]);
    let rate = if base > 0. {
        num(&t["cacheRead"]) / (base + num(&t["cacheWrite"]))
    } else {
        0.
    };
    json!({"tasks":counts,"runs":runs,"schedules":schedules,"rate":rate})
}

pub(super) fn call(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "summary" => summary(a),

        "paths" => paths(text(a)),
        "compact" => compact(a),
        "cost" => cost(&a["row"], &a["price"]).map_or(
            Value::Null,
            |(currency, amount)| json!({"currency":currency,"amount":amount}),
        ),
        "window" => window(a),
        "bill" => bill(a, false),
        "ticket" => bill(a, true),
        "today" => {
            let mut out = json!({});
            for row in list(a) {
                inc(&mut out, text(&row[4]), tokens(row))
            }
            out
        }
        "prompt" => json!(num(&a[0]) + num(&a[1]) + num(&a[2])),
        _ => return Err(format!("unknown billing operation {op}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pricing() {
        let p = json!({"input":2,"output":3,"cacheRead":0,"cacheWrite":1});
        assert_eq!(
            cost(&json!([100, 20, 30, 40]), &p),
            Some(("USD", 300. / 1e6))
        );
        assert_eq!(
            paths("provider/test-long-0101")[2][1],
            json!(["test-long", "test"])
        );
        assert_eq!(
            window(&json!({"tz":480,"range":"today","now":0}))["from"],
            -28_800_000.
        );
    }
}
