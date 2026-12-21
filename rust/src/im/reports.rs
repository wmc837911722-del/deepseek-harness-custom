use super::*;

const MAX_DELAY: i64 = 30_000;
const LOG_LIMIT: usize = 8000;

fn public(m: &V) -> bool {
    m["kind"] == "reply"
        && m["to"] == "user"
        && clear(
            m,
            &["via", "patch", "hidden", "notSent", "error", "movedTo"],
        )
        && time(&m["at"]).is_some()
        && m["text"].is_string()
}

fn visible_report(m: &V) -> bool {
    public(m)
        && matches!(s(&m["status"]), "done" | "question" | "blocked")
        && ["id", "ticket", "thread"]
            .iter()
            .all(|k| !s(&m[k]).is_empty())
}

// A worker report or a multi-ticket summary may change while the host
// awaits an owner lookup. Compare only its exact projected send evidence.
pub(super) fn fresh(a: &V) -> bool {
    let (expected, current) = (&a["expected"], &a["current"]);
    let m = &expected["message"];
    present(&m["id"])
        && present(&m["ticket"])
        && time(&m["at"]).is_some()
        && present(&expected["reportKey"])
        && present(&expected["text"])
        && ["id", "ticket", "at", "text", "__imHighSurrogate"]
            .iter()
            .all(|k| m.get(k) == current["message"].get(k))
        && ["reportKey", "text", "evidence", "summaryTickets", "binding"]
            .iter()
            .all(|k| expected.get(k) == current.get(k))
}
pub(super) fn matching(row: &V, evidence: &V) -> bool {
    let p = &row["weixinSummaryPending"];
    let refs = rows(&p["reports"]);
    index(&p["start"]).is_some()
        && p["sessionId"] == evidence["sessionId"]
        && p.get("fullText") == evidence.get("fullText")
        && p["reports"].is_array()
        && evidence["reports"].is_array()
        && refs.len() == rows(&evidence["reports"]).len()
        && refs
            .iter()
            .zip(rows(&evidence["reports"]))
            .all(|(r, e)| ["ticketId", "index", "at"].iter().all(|k| r[k] == e[k]))
}
pub(super) fn visible_summary(m: &V) -> bool {
    let e = &m["weixinSummary"];
    public(m)
        && matching(m, e)
        && m["from"] == m["chat"]
        && present(&m["from"])
        && clear(m, &["topic", "ticket"])
        && present(&m["id"])
        && present(&m["text"])
        && trim(s(&m["text"])) != "NO_REPLY"
        && present(&e["sessionId"])
        && m["thread"] == panel(&e["sessionId"])
        && !rows(&e["reports"]).is_empty()
        && rows(&e["reports"]).iter().all(|r| {
            present(&r["ticketId"]) && index(&r["index"]).is_some() && time(&r["at"]).is_some()
        })
}

fn root(t: &V, b: &V) -> bool {
    let r = &t["requester"];
    let orig = &t["origin"];
    let key = panel(&b["sessionId"]);
    let thread = s(&orig["threadKey"]);
    !truth(&t["parentId"])
        && !truth(&r["ticketId"])
        && !truth(&orig["via"])
        && t["createdAt"] == b["boundAt"]
        && r["kind"] == "session"
        && r["sessionId"] == b["sessionId"]
        && !s(&r["botId"]).is_empty()
        && !s(&t["botId"]).is_empty()
        && (!truth(&t["showIn"]) || t["showIn"] == thread)
        && (thread == key
            || thread
                .strip_prefix(&key)
                .and_then(|tail| tail.strip_prefix(':'))
                .is_some_and(|topic| !topic.is_empty() && !topic.contains(':')))
}

struct Report<'a> {
    at: i64,
    text: &'a str,
    key: String,
}

fn closing(t: &V) -> Option<Report<'_>> {
    let end = &t["ended"];
    if end["by"] != "worker" || end["outcome"] != "done" {
        return None;
    }
    let at = time(&end["at"])?;
    let (offset, last) = rows(&t["reports"])
        .iter()
        .filter(|r| r["status"] == "done" && r["at"] == at)
        .enumerate()
        .last()?;
    let key = match s(&last["id"]) {
        "" => format!("at:{at}:{offset}"),
        id => format!("id:{id}"),
    };
    Some(Report {
        at,
        text: trim(last["text"].as_str()?),
        key,
    })
}

fn unanswered<'a>(t: &'a V, status: &str) -> Option<Report<'a>> {
    let reports = rows(&t["reports"]);
    let last = reports.last()?;
    let at = time(&last["at"])?;
    if !clear(t, &["ended", "archivedAt"]) || last["status"] != status {
        return None;
    }
    if truth(&t["deliveryStage"]) {
        let expected = if status == "blocked" {
            "failed"
        } else {
            "question"
        };
        if t["deliveryStage"] != expected {
            return None;
        }
    } else if ["lastHumanAt", "lastRequesterAt"]
        .iter()
        .any(|k| int(&t[k]).unwrap_or(0) > at)
    {
        return None;
    }
    Some(Report {
        at,
        text: trim(last["text"].as_str()?),
        key: format!("action:{status}:{}:{at}", reports.len() - 1),
    })
}

fn preview(text: &str, m: &V) -> bool {
    let last = int(&m["__imHighSurrogate"]).filter(|u| (0xd800..=0xdbff).contains(u));
    text.encode_utf16()
        .take(LOG_LIMIT)
        .eq(s(&m["text"]).encode_utf16().chain(last.map(|u| u as u16)))
}

struct Snapshot<'a> {
    tickets: HashMap<&'a str, &'a V>,
    routes: HashMap<&'a str, &'a V>,
    assignees: &'a V,
    rpcs: &'a V,
    deliveries: &'a V,
    order: &'a V,
}

impl Snapshot<'_> {
    fn worker(&self, m: &V) -> Option<V> {
        let id = s(&m["ticket"]);
        let t = *self.tickets.get(id)?;
        let b = *self.routes.get(id)?;
        let at = time(&m["at"])?;
        let bound = int(&b["boundAt"])?;
        if !root(t, b)
            || truth(&t["relay"])
            || t["requester"]["botId"] != m["chat"]
            || t["botId"] != m["from"]
            || t["origin"]["threadKey"] != m["thread"]
            || at < bound
        {
            return None;
        }
        let name = s(&self.assignees[id]);
        let status = s(&m["status"]);
        let report = if status == "done" {
            closing(t)?
        } else if name.is_empty() {
            return None;
        } else {
            unanswered(t, status)?
        };
        if report.at < bound
            || report.at > at
            || at - report.at > MAX_DELAY
            || !preview(report.text, m)
        {
            return None;
        }
        let text = match text::answer(report.text) {
            "" if status == "done" && !name.is_empty() => {
                format!("{name}已结束处理，但没有返回可交付的最终结果。")
            }
            "" => return None,
            body => body.to_owned(),
        };
        let existing = &self.deliveries[s(&m["id"])];
        let matched = existing["reportKey"] == report.key;
        if truth(existing)
            && (existing["ticketId"] != id
                || existing["reportedAt"] != at
                || (truth(&existing["reportKey"]) && !matched))
        {
            return None;
        }
        Some(json!({"binding":b,"message":m,"reportKey":report.key,"text":text,"matched":matched}))
    }
    fn terminal(&self, t: &V) -> Option<V> {
        let id = s(&t["id"]);
        let b = *self.routes.get(id)?;
        let end = &t["ended"];
        let name = s(&self.assignees[id]);
        let at = time(&end["at"])?;
        if !root(t, b)
            || at < int(&b["boundAt"])?
            || name.is_empty()
            || !matches!(s(&end["by"]), "system" | "user" | "requester")
        {
            return None;
        }
        let outcome = s(&end["outcome"]);
        let verb = match outcome {
            "failed" => "处理失败",
            "stopped" => "已停止处理",
            "done" => "已结束任务",
            _ => return None,
        };
        let key = format!("terminal:{outcome}:{at}");
        Some(
            json!({"binding":b,"message":{"id":format!("{key}:{id}"),"ticket":id,"at":at},
            "reportKey":key,"text":format!("{name}{verb}，这项任务没有可交付的最终结果。")}),
        )
    }

    // Each source must still belong to the identical set of authenticated
    // submissions. Snapshot evidence is compared again after awaiting the owner.
    fn summary(&self, m: &V, current: bool) -> Option<V> {
        if !visible_summary(m)
            || (m.get("__imHighSurrogate").is_some() && !present(&m["weixinSummary"]["fullText"]))
        {
            return None;
        }
        let e = &m["weixinSummary"];
        let refs = rows(&e["reports"]);
        let mut sorted: Vec<_> = refs.iter().collect();
        sorted.sort_by_key(|r| (int(&self.order[s(&r["ticketId"])]), int(&r["index"])));
        let id = s(&sorted.first()?["ticketId"]);
        let binding = *self.routes.get(id)?;
        let rpcs: HashSet<_> = rows(&self.rpcs[id]).iter().map(s).collect();
        if binding["sessionId"] != e["sessionId"]
            || rpcs.is_empty()
            || rpcs.iter().any(|r| trim(r).is_empty())
        {
            return None;
        }
        let mut evidence = Vec::new();
        for r in refs {
            let tid = s(&r["ticketId"]);
            let at = time(&r["at"])?;
            let b = *self.routes.get(tid)?;
            let task = *self.tickets.get(tid)?;
            let i = index(&r["index"])?;
            let reports = rows(&task["reports"]);
            let report = reports.get(i)?;
            let status = s(&report["status"]);
            let inputs = rows(&self.rpcs[tid]);
            if at < int(&b["boundAt"])?
                || at > time(&m["at"])?
                || task["relay"] != true
                || !root(task, b)
                || task["requester"]["botId"] != m["from"]
                || task["origin"]["threadKey"] != m["thread"]
                || b["sessionId"] != e["sessionId"]
                || b["botId"] != binding["botId"]
                || b["toUserId"] != binding["toUserId"]
                || inputs.len() != rpcs.len()
                || !inputs.iter().all(|rpc| rpcs.contains(s(rpc)))
                || report["at"] != at
                || !matches!(status, "done" | "blocked" | "question")
            {
                return None;
            }
            if current {
                if status != "done"
                    && (i != reports.len() - 1 || unanswered(task, status).is_none())
                {
                    return None;
                }
                evidence.push(json!([
                    tid,
                    i,
                    task["botId"],
                    report,
                    reports.len(),
                    task["ended"],
                    task["deliveryStage"],
                    task["lastHumanAt"],
                    task["lastRequesterAt"]
                ]));
            }
        }
        let body = if let Some(full) = e.get("fullText") {
            if !present(full) || s(full).encode_utf16().count() <= LOG_LIMIT || !preview(s(full), m)
            {
                return None;
            }
            s(full)
        } else {
            s(&m["text"])
        };
        let answer = text::answer(body);
        if answer.is_empty() {
            return None;
        }
        let keys: Vec<_> = sorted
            .iter()
            .map(|r| json!([r["ticketId"], r["index"], r["at"]]))
            .collect();
        let mut candidate = json!({"binding":binding,"message":m,"reportKey":format!("summary:{}",V::Array(keys)),"text":answer});
        candidate["message"]["ticket"] = json!(id);
        if current {
            candidate["evidence"] = json!(V::Array(evidence).to_string());
            candidate["summaryTickets"] =
                json!(refs.iter().map(|r| &r["ticketId"]).collect::<Vec<_>>());
        }
        Some(candidate)
    }
}

pub(super) fn candidates(a: &V) -> V {
    let snapshot = Snapshot {
        tickets: by(&a["tickets"], "id"),
        routes: by(&a["bindings"], "ticketId"),
        assignees: &a["assignees"],
        rpcs: &a["rpcs"],
        deliveries: &a["deliveries"],
        order: &a["order"],
    };
    let messages = rows(&a["messages"]);
    let mut out = Vec::new();
    if a["mode"] != "summary" {
        let mut visible: Vec<_> = messages.iter().filter(|m| visible_report(m)).collect();
        visible.sort_by_key(|m| time(&m["at"]));
        // Preserve the earliest insertion order on ties and an already
        // associated row, even if its body was shown more than once.
        let mut slots = HashMap::<&str, usize>::new();
        for m in visible {
            if let Some(row) = snapshot.worker(m) {
                let slot = *slots.entry(s(&m["ticket"])).or_insert(out.len());
                if slot == out.len() {
                    out.push(row);
                } else if out[slot]["matched"] != true || row["matched"] == true {
                    out[slot] = row;
                }
            }
        }
        for t in rows(&a["tickets"]) {
            if let Some(row) = snapshot.terminal(t) {
                let slot = *slots.entry(s(&t["id"])).or_insert(out.len());
                if slot == out.len() {
                    out.push(row);
                } else {
                    out[slot] = row;
                }
            }
        }
        out.sort_by_key(|r| time(&r["message"]["at"]));
    }
    if a["mode"] != "worker" {
        out.extend(
            messages
                .iter()
                .filter_map(|m| snapshot.summary(m, a["current"] == true)),
        );
    }
    V::Array(out)
}

fn included(a: &V, id: &V) -> bool {
    !a["ids"].is_array() || rows(&a["ids"]).contains(id)
}

pub(super) fn tickets(a: &V) -> V {
    let parsed: V = serde_json::from_str(s(&a["raw"])).unwrap_or_default();
    let out = rows(&parsed["tickets"])
        .iter()
        .filter(|t| included(a, &t["id"]))
        .cloned()
        .map(|mut t| {
            if let Some(obj) = t.as_object_mut() {
                obj.remove("deliveryStage");
            }
            t
        })
        .collect();
    V::Array(out)
}

pub(super) fn messages(a: &V) -> V {
    let mut accepted = serde_json::Map::new();
    let mut pending = HashMap::<String, V>::new();
    let mut seen = HashSet::new();
    // A non-newline-terminated record may still be under construction.
    for line in s(&a["raw"])
        .split_inclusive('\n')
        .filter(|l| l.ends_with('\n'))
    {
        let Ok(mut row) = serde_json::from_str::<V>(line) else {
            continue;
        };
        let id = s(&row["id"]).to_owned();
        if id.is_empty() {
            continue;
        }
        if !seen.insert(id.clone()) || truth(&row["patch"]) {
            accepted.shift_remove(&id);
            let Some(mut original) = pending.remove(&id) else {
                continue;
            };
            // Only one exact commit of pending summary metadata is allowed.
            if row["patch"] != true
                || row.as_object().map(|v| v.len()) != Some(3)
                || !truth(&row["weixinSummary"])
            {
                continue;
            }
            original["weixinSummary"] = row["weixinSummary"].take();
            if !visible_summary(&original) {
                continue;
            }
            row = original;
        }
        let tid = if visible_summary(&row) {
            &row["weixinSummary"]["reports"][0]["ticketId"]
        } else if visible_report(&row) {
            &row["ticket"]
        } else {
            &V::Null
        };
        if truth(tid) && included(a, tid) {
            accepted.insert(id, row);
        } else if truth(&row["weixinSummaryPending"])
            && clear(&row, &["weixinSummary", "ticket"])
            && row["kind"] == "reply"
            && row["to"] == "user"
            && row["from"] == row["chat"]
        {
            pending.insert(id, row);
        }
    }
    V::Array(accepted.into_iter().map(|(_, m)| m).collect())
}

#[test]
fn suppress_uncommitted_and_edited_rows() {
    let row = json!({"kind":"reply","to":"user","status":"done","id":"a","thread":"p","text":"body","at":1,"ticket":"t"});
    let scan = |raw: String| messages(&json!({"raw":raw}));
    assert_eq!(scan(row.to_string()), json!([]));
    assert_eq!(scan(format!("{row}\n{row}\n")), json!([]));
    assert_eq!(scan(format!("{row}\n")), json!([row]));
}
