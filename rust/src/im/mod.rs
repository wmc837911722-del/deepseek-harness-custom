//! Shared IM and Weixin channel policies. All external effects are owned by the
//! synchronous SQLite driver or the async Harness channel in the host.
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

macro_rules! re {
    ($pattern:literal) => {{
        static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        PATTERN.get_or_init(|| regex::Regex::new($pattern).expect("static expression"))
    }};
}

mod approval;
mod channel;
mod conversation;
mod interaction;
mod ledger;
mod media;
mod mobile;
mod reports;
mod routing;
mod text;
mod workspace;

pub fn dispatch(op: &str, args: V) -> Result<V, String> {
    let a = &args;
    Ok(match op {
        "modelCommand" => workspace::command(a),
        "modelRoute" => json!(workspace::route(a)),
        "modelTarget" => workspace::target(a),
        "modelMatches" => json!(workspace::selection(a)),
        "workspaceMutation" => workspace::mutation(a),
        "approvalFailure" => interaction::failure(a),
        "replyTransition" => interaction::reply(a),
        "localCommand" => json!(conversation::command(a)),
        "questionAnswer" => conversation::answer(a),
        "navigate" => conversation::navigate(a),
        "restoreRing" => conversation::restore(a),
        "access" => json!(interaction::access(a)),
        "harnessDecision" => json!(interaction::decision(s(&a["text"]))),
        "validApproval" => json!(interaction::valid(a)),
        "claimApproval" => interaction::claim(a),
        "submitApproval" => json!(interaction::submit(a)),
        "ticketRoute" => json!(interaction::route(a)),
        "batch" => channel::batch(a),
        "pendingApproval" => channel::pending(a).unwrap_or_default(),
        "approvalResponse" => channel::response(a),
        "approvalCurrent" => json!(approval::source(a).is_some_and(|active| active == a["source"])),
        "reconcile" => json!(channel::reconcile(a)),
        "answer" => json!(text::answer(s(&a["answer"]))),
        "receipt" => json!(text::receipt(s(&a["text"]), rows(&a["recipients"]))),
        "approvalCommand" => approval::command(s(&a["text"])).unwrap_or_default(),
        "approvalText" => json!(approval::text(&a["payload"], &a["toolCall"])),
        "approvalSource" => approval::source(a).unwrap_or_default(),
        "owner" => json!(present(&a["expected"]) && a["expected"] == a["owner"]),
        "approvalOffer" => json!(approval::offer(a)),
        "approvalBinding" => json!(approval::bound(a)),
        "approvalLive" => json!(approval::live(a)),
        "approvalCommit" => json!(a["valid"] == true && approval::live(a) && approval::bound(a)),
        "atlasOwner" => {
            json!(present(&a["owner"]) && a["key"] == format!("p2p:{}", s(&a["owner"])))
        }
        "mobilePlan" => mobile::plan(a),
        "visibleAnswer" => mobile::visible(a),
        "mobileRetry" => mobile::retry(a),
        "artifactError" => mobile::artifact(a),
        "messageTime" => json!(mobile::timestamp(&a["id"], &a["now"])),
        "mobileOrder" => mobile::order(a),
        "newerContext" => json!(mobile::newer(a)),
        "mobileSession" => mobile::session(a),
        "mobileHistory" => mobile::recent(a),
        "mobileSplit" => mobile::split(a)?,
        "media" => media::sources(rows(&a["items"])),
        "inbound" => media::inbound(a),
        "atlas" => routing::atlas(a).unwrap_or_default(),
        "mediaScope" => json!(scope(&a["botId"], &a["sender"])),
        "source" => routing::source(a),
        "admit" => json!(routing::admit(a)),
        "capture" => routing::capture(args),
        "prepare" => routing::prepare(a)?,
        "handoff" => json!(routing::handoff(a)),
        "confirm" => json!(routing::confirm(a)),
        "originProof" => json!(routing::proof(a)),
        "recover" => json!(routing::recover(a)),
        "schema" => ledger::schema(),
        "oldestInput" => json!(int(&a["now"]).unwrap_or_default() - WEEK),
        "binding" => ledger::binding(a).unwrap_or_default(),
        "report" => json!(ledger::report(a)),
        "deliveryState" => ledger::delivery_state(a).unwrap_or_default(),
        "fresh" => json!(reports::fresh(a)),
        "pending" => json!(ledger::pending(a)),
        "lookup" => json!(["sessionId", "rpcId", "botId", "toUserId"]
            .iter()
            .all(|k| present(&a[k]))),
        "matchingSummary" => json!(reports::matching(&a["row"], &a["evidence"])),
        "visibleSummary" => json!(reports::visible_summary(a)),
        "candidates" => reports::candidates(a),
        "messages" => reports::messages(a),
        "tickets" => reports::tickets(a),
        "ack" => json!(format!(
            "已交给{}处理。结果会回复到这条微信。",
            s(&a["assignee"])
        )),
        "settle" => json!(match (&a["sent"], s(&a["error"])) {
            (V::Bool(true), _) => "markSent",
            (_, "ticket-route-unavailable") => "releaseUnsent",
            _ => "markUncertain",
        }),
        _ => return Err(format!("Unknown IM operation {op}")),
    })
}

const WEEK: i64 = 7 * 24 * 3_600_000;
fn rows(v: &V) -> &[V] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn s(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}
fn trim(v: &str) -> &str {
    v.trim_matches(space)
}
fn present(v: &V) -> bool {
    !trim(s(v)).is_empty()
}
fn truth(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(x) => *x,
        V::Number(n) => n.as_f64() != Some(0.0),
        V::String(x) => !x.is_empty(),
        _ => true,
    }
}
fn clear(v: &V, keys: &[&str]) -> bool {
    keys.iter().all(|k| !truth(&v[k]))
}
fn int(v: &V) -> Option<i64> {
    v.as_i64()
        .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
}
fn time(v: &V) -> Option<i64> {
    int(v).filter(|t| *t > 0)
}
fn index(v: &V) -> Option<usize> {
    usize::try_from(int(v)?).ok()
}
fn panel(session: &V) -> String {
    format!(
        "panel:{}",
        s(session).replace('%', "%25").replace(':', "%3A")
    )
}
fn scope(bot: &V, sender: &V) -> Option<String> {
    if !present(bot) || !present(sender) {
        return None;
    }
    let input = serde_json::to_vec(&(bot, sender)).ok()?;
    Some(format!("weixin:{:x}", Sha256::digest(input)))
}
fn arguments(raw: &V) -> Option<V> {
    match raw {
        V::String(value) => serde_json::from_str(value).ok(),
        V::Object(_) => Some(raw.clone()),
        _ => None,
    }
}
fn by<'a>(list: &'a V, field: &str) -> HashMap<&'a str, &'a V> {
    rows(list)
        .iter()
        .filter_map(|v| Some((v[field].as_str()?, v)))
        .collect()
}
