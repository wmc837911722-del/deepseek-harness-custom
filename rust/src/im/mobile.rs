//! Weixin transport policies. Decisions use descriptors and stable indices.
//! Do not deserialize tokens, media, or the local message history into WASM.
use super::*;
use std::cmp::Ordering;

pub(super) fn plan(a: &V) -> V {
    let items = rows(&a["items"]);
    let mut plan = media::sources(items);
    let has_media = plan["hasFiles"] == true || !rows(&plan["images"]).is_empty();
    let mut captions = Vec::new();
    let mut native = !items.is_empty();
    for (index, item) in items.iter().enumerate() {
        let plain = item["kind"] == 1 && item["hasText"] == true;
        native &= plain;
        if (plain && item["text"] == true) || (item["kind"] == 3 && item["transcript"] == true) {
            captions.push(json!({"index":index,"key":if plain {"text_item"}else{"voice_item"}}));
        }
    }
    if !has_media {
        captions.truncate(1);
    }
    plan["captions"] = json!(captions);
    plan["native"] = json!(native && !captions.is_empty());
    plan["media"] = json!(has_media);
    plan
}

pub(super) fn visible(a: &V) -> V {
    let text = text::answer(s(&a["answer"]));
    let recipients = rows(&a["recipients"]);
    let kind = if !text.is_empty() && !text::receipt(text, recipients) {
        return json!({"kind":"answer","text":text});
    } else if a["hasArtifacts"] == true {
        "artifact"
    } else if !recipients.is_empty() {
        "deferred"
    } else if !text.is_empty() {
        "missing"
    } else {
        "empty"
    };
    json!({"kind":kind})
}

pub(super) fn retry(a: &V) -> V {
    let code = s(&a["code"]);
    let status = a["status"].as_f64().unwrap_or_default();
    match s(&a["operation"]) {
        "start" => json!(
            matches!(code, "network-error" | "timeout")
                || (code == "http-error"
                    && (matches!(int(&a["status"]), Some(408 | 425 | 429)) || status >= 500.0))
        ),
        "poll" if code != "stale-token" => match int(&a["failures"]) {
            Some(1) => json!(2_000),
            Some(2) => json!(4_000),
            _ => V::Null,
        },
        // A timeout or HTTP failure can occur after delivery. iLink does
        // not deduplicate sends. Retry only on a connection level failure.
        "send" if clear(a, &["singleAttempt", "aborted"]) && code == "network-error" => {
            match int(&a["attempt"]) {
                Some(0) => json!(400),
                Some(1) => json!(1200),
                _ => V::Null,
            }
        }
        _ => V::Null,
    }
}

pub(super) fn artifact(a: &V) -> V {
    let status = int(&a["status"]);
    let code = s(&a["code"]);
    let provider = s(&a["provider"]);
    let kind = if a["final"] == true
        && (matches!(code, "network-error" | "timeout" | "invalid-response")
            || matches!(status, Some(500..=599)))
    {
        "artifact-delivery-uncertain"
    } else if matches!(status, Some(401 | 403))
        || matches!(provider, "401" | "403")
        || re!(r"(?i)permission|forbidden|unauthor|access.?denied").is_match(provider)
    {
        "artifact-permission-required"
    } else if status == Some(413)
        || provider == "413"
        || re!(r"(?i)too.?large|size.?limit").is_match(provider)
    {
        "artifact-too-large"
    } else if status == Some(429)
        || provider == "429"
        || re!(r"(?i)rate.?limit|too.?many").is_match(provider)
    {
        "artifact-rate-limited"
    } else if code == "upload-timeout" {
        "artifact-upload-timeout"
    } else {
        s(&a["fallback"])
    };
    json!(kind)
}

pub(super) fn timestamp(id: &V, now: &V) -> Option<i64> {
    let value = trim(s(id));
    if !(16..=20).contains(&value.len()) || !value.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let ms = (value.parse::<u128>().ok()? >> 22) as i64;
    (ms >= 1_577_836_800_000 && ms <= int(now)? + 86_400_000).then_some(ms)
}

// Preserve sequence numbers beyond Number.MAX_SAFE_INTEGER without a BigInt
// conversion; leading zeroes do not change the value.
fn decimal(value: &V) -> Option<&str> {
    let d = trim(value.as_str()?);
    if d.is_empty() || !d.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(d.trim_start_matches('0'))
}

fn cmp_decimal(left: &str, right: &str) -> Ordering {
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

pub(super) fn order(a: &V) -> V {
    let entries = rows(&a["entries"]);
    let mut indices: Vec<_> = (0..entries.len()).collect();
    for field in ["seq", "time"] {
        if let Some(values) = entries
            .iter()
            .map(|v| decimal(&v[field]))
            .collect::<Option<Vec<_>>>()
        {
            indices.sort_by(|&x, &y| cmp_decimal(values[x], values[y]));
            return json!(indices);
        }
        if let Some(values) = entries
            .iter()
            .map(|v| {
                trim(s(&v[field]))
                    .parse::<f64>()
                    .ok()
                    .filter(|n| n.is_finite())
            })
            .collect::<Option<Vec<_>>>()
        {
            indices.sort_by(|&x, &y| values[x].partial_cmp(&values[y]).unwrap_or(Ordering::Equal));
            return json!(indices);
        }
    }
    V::Null
}

pub(super) fn newer(a: &V) -> bool {
    if let (Some(previous), Some(next)) = (decimal(&a["previous"]), decimal(&a["next"])) {
        if cmp_decimal(next, previous) != Ordering::Greater {
            return false;
        }
    }
    !matches!((int(&a["previousTime"]),int(&a["time"])),(Some(p),Some(n)) if n<p)
}

pub(super) fn session(a: &V) -> V {
    json!(
        if a.get("expected").is_some() && a["expected"] != a["current"] {
            "stale"
        } else if !truth(&a["botId"]) {
            "unbind"
        } else if a["home"] == a["botId"]
            && a["current"] == a["sessionId"]
            && a["entry"].is_number()
            && a["entry"] == a["visit"]
            && a["dirty"] == false
        {
            "keep"
        } else {
            "bind"
        }
    )
}

fn active(a: &V) -> Vec<usize> {
    let now = int(&a["now"]).unwrap_or_default();
    let cutoff = now - int(&a["ttl"]).unwrap_or_default();
    let limit = int(&a["limit"]).unwrap_or_default().max(0) as usize;
    let mut indices = rows(&a["entries"])
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, v)| int(&v["completedAt"]).is_some_and(|ms| ms >= cutoff))
        .take(limit)
        .map(|(idx, _)| idx)
        .collect::<Vec<_>>();
    indices.reverse();
    indices
}

pub(super) fn recent(a: &V) -> V {
    let indices = active(a);
    if a["retain"] == true {
        return json!(indices);
    }
    let entries = rows(&a["entries"]);
    let quoted = &a["messageId"];
    let times = [
        int(&a["createTime"]),
        int(&a["updateTime"]),
        timestamp(quoted, &a["now"]),
    ];
    let tolerance = int(&a["tolerance"]).unwrap_or_default();
    let mut exact = None;
    let mut candidate = None;
    let mut ambiguous = false;
    for index in indices {
        let e = &entries[index];
        if e["recipient"] != true {
            continue;
        }
        if present(quoted) && rows(&e["ids"]).contains(quoted) {
            if exact.is_some() {
                return V::Null;
            }
            exact = Some(index);
        }
        if let (Some(start), Some(end)) = (int(&e["sentAt"]), int(&e["completedAt"])) {
            if times
                .iter()
                .flatten()
                .any(|&t| t >= start - tolerance && t <= end + tolerance)
            {
                ambiguous |= candidate.is_some();
                candidate = Some(index);
            }
        }
    }
    json!(exact.or(if ambiguous { None } else { candidate }))
}

// Use the host's UTF-16 limit and prefer a late newline. Never split an
// astral character into two lone surrogates, even with a one-unit limit.
pub(super) fn split(a: &V) -> Result<V, String> {
    let max = int(&a["max"])
        .and_then(|n| usize::try_from(n).ok())
        .filter(|n| *n > 0)
        .ok_or("Invalid Weixin text chunk size")?;
    let mut remaining = s(&a["text"]);
    let mut chunks = Vec::new();
    while !remaining.is_empty() {
        let mut units = 0;
        let mut newline = None;
        let mut end = remaining.len();
        for (i, ch) in remaining.char_indices() {
            if ch == '\n' && i > 0 && units >= max / 5 * 3 + (max % 5) * 3 / 5 {
                newline = Some(i);
            }
            if units + ch.len_utf16() > max && i > 0 {
                end = if units <= max {
                    newline.unwrap_or(i)
                } else {
                    i
                };
                break;
            }
            units += ch.len_utf16();
        }
        chunks.push(&remaining[..end]);
        remaining = remaining[end..].trim_start_matches('\n');
    }
    Ok(json!(chunks))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_sequence_and_time() {
        let sequence = json!({"entries":[{"seq":"9007199254740993"},{"seq":"9007199254740992"},{"seq":"09007199254740992"}]});
        assert_eq!(order(&sequence), json!([1, 2, 0]));
        assert_eq!(
            order(&json!({"entries":[{"seq":"A","time":"23"},{"seq":"1","time":"1"}]})),
            json!([1, 0])
        );
        assert!(!newer(&json!({"previous":"123","next":"0123"})));
        assert!(!newer(
            &json!({"previous":"1","next":"2","time":4,"previousTime":5})
        ));
    }
    #[test]
    fn quoted_history_respects_scope_and_expiration() {
        let mut a = json!({"entries":[{"completedAt":18,"sentAt":18,"ids":["a"],"recipient":false},{"completedAt":19,"sentAt":18,"ids":["a"],"recipient":true},{"completedAt":20,"sentAt":20,"ids":["b"],"recipient":true}],"ttl":3,"limit":200,"now":20,"tolerance":2,"messageId":"a","createTime":19});
        assert_eq!(recent(&a), 1);
        a["messageId"] = json!("c");
        assert_eq!(recent(&a), V::Null);
        a["now"] = json!(23);
        assert_eq!(recent(&a), 2);
    }
    #[test]
    fn split_astral() {
        assert_eq!(
            split(&json!({"text":"xyz😊a","max":4})).unwrap(),
            json!(["xyz", "😊a"])
        );
        assert_eq!(
            split(&json!({"text":"xyz\nabcde","max":5})).unwrap(),
            json!(["xyz", "abcde"])
        );
    }
}
