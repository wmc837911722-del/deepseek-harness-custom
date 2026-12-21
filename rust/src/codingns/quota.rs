//! Reduce provider quota windows to indices. Identity and localization of
//! the original window objects stay with the adapter.
use super::*;
use std::collections::HashMap;
fn rank(family: Option<&str>) -> u8 {
    match family {
        Some("Gemini") => 0,
        Some("Claude") => 1,
        _ => 2,
    }
}
fn pool_window(v: &Value) -> bool {
    v["pool"].is_string() && v["family"].is_null()
}
fn versioned(s: &str) -> bool {
    s.bytes().any(|b| b.is_ascii_digit())
}
fn duration(pool: &str, name: &str) -> f64 {
    let rest = name
        .strip_prefix(&format!("{pool} · "))
        .or_else(|| name.strip_prefix(&format!("{pool}·")))
        .unwrap_or(name);
    let normalized = trim(rest).to_ascii_lowercase();
    let n = normalized.bytes().take_while(u8::is_ascii_digit).count();
    if n > 0 {
        let number = normalized[..n].parse::<f64>().unwrap_or(f64::INFINITY);
        let unit = trim(&normalized[n..]);
        let unit = unit.strip_suffix('s').unwrap_or(unit);
        match unit {
            "minute" => return number / 60.,
            "hour" => return number,
            "day" => return number * 24.,
            "week" => return number * 168.,
            "month" => return number * 720.,
            _ => (),
        }
    }
    if matches!(normalized.as_str(), "5h" | "5hr")
        || normalized.contains("five hour")
        || normalized.contains("5 hour")
    {
        5.
    } else if normalized == "7d" || normalized.contains("week") {
        168.
    } else {
        f64::INFINITY
    }
}
fn used(v: &Value) -> f64 {
    v["usedPercent"]
        .as_f64()
        .or_else(|| v["remainingPercent"].as_f64().map(|n| 100. - n))
        .unwrap_or(f64::NEG_INFINITY)
}
fn reset(v: &Value) -> f64 {
    v["reset"].as_f64().unwrap_or(f64::INFINITY)
}

pub(super) fn collapse(a: &Value) -> Value {
    let input = rows(a);
    let mut pools: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut order = Vec::new();
    for (i, v) in input.iter().enumerate().filter(|(_, v)| pool_window(v)) {
        let pool = v["pool"].as_str().unwrap_or_default();
        let ids = pools.entry(pool).or_default();
        if ids.is_empty() {
            order.push(pool)
        }
        ids.push(i);
    }
    let mut indices: HashMap<&str, usize> = HashMap::new();
    let mut remaining: Vec<(usize, Option<&str>)> = vec![];
    let mut grouped = false;
    for (i, v) in input.iter().enumerate() {
        if v["pool"].as_str().is_some_and(|p| pools.contains_key(p)) {
            continue;
        }
        let Some(family) = v["family"].as_str() else {
            remaining.push((i, None));
            continue;
        };
        if let Some(&pos) = indices.get(family) {
            grouped = true;
            let old = &input[remaining[pos].0];
            if used(v) > used(old) || (used(v) == used(old) && reset(v) < reset(old)) {
                remaining[pos].0 = i
            }
        } else {
            indices.insert(family, remaining.len());
            remaining.push((i, Some(family)));
        }
    }
    if grouped {
        remaining.sort_by_key(|(_, f)| rank(*f))
    }
    order.sort_by_key(|p| {
        if versioned(p) {
            3
        } else {
            rank(p.split([' ', '&']).next())
        }
    });
    let mut result = vec![];
    let family_row = |(index, family): (usize, Option<&str>)| {
        json!([index, if grouped { family } else { None }])
    };
    for pool in order {
        let ids = pools.get_mut(pool).expect("indexed pool");
        let hours = |i: &usize| duration(pool, input[*i]["name"].as_str().unwrap_or_default());
        ids.sort_by(|i, j| hours(i).total_cmp(&hours(j)));
        if !versioned(pool) && !ids.iter().any(|i| hours(i) == 5.) {
            let lower = pool.to_lowercase();
            remaining.retain(|r| {
                if r.1.is_some_and(|f| lower.contains(&f.to_lowercase())) {
                    result.push(family_row(*r));
                    false
                } else {
                    true
                }
            });
        }
        for &i in ids.iter() {
            let name = input[i]["name"].as_str().unwrap_or_default();
            let rename = if name == pool
                || name.starts_with(&format!("{pool} · "))
                || name.starts_with(&format!("{pool}·"))
            {
                None
            } else {
                Some(format!("{pool} · {name}"))
            };
            result.push(json!([i, rename]));
        }
    }
    result.extend(remaining.into_iter().map(family_row));
    Value::Array(result)
}
