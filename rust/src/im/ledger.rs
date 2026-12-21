use super::*;

// All transition predicates run inside SQLite, so separate workers and
// restarts observe the same claim barrier as the original ledger.
pub(super) fn schema() -> V {
    json!({
      "create": r#"
  CREATE TABLE IF NOT EXISTS admitted_inputs (
    session_id TEXT NOT NULL, rpc_id TEXT NOT NULL, message_id TEXT NOT NULL,
    bot_id TEXT NOT NULL, sender TEXT NOT NULL, content_hash TEXT NOT NULL,
    admitted_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, rpc_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS dispatch_preparations (
    ticket_id TEXT PRIMARY KEY,
    dispatch_key TEXT NOT NULL UNIQUE,
    route TEXT NOT NULL,
    prepared_at INTEGER NOT NULL,
    review INTEGER NOT NULL DEFAULT 0 CHECK (review IN (0, 1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS ticket_bindings (
    ticket_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    to_user_id TEXT NOT NULL,
    bound_at INTEGER NOT NULL CHECK (bound_at >= 0)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS deliveries (
    message_id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES ticket_bindings (ticket_id),
    reported_at INTEGER NOT NULL CHECK (reported_at >= 0),
    report_key TEXT,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'uncertain')),
    claim_token TEXT,
    CHECK ((state = 'pending') = (claim_token IS NULL))
  ) STRICT;

  CREATE INDEX IF NOT EXISTS deliveries_by_state ON deliveries (state, reported_at, message_id);

  CREATE TABLE IF NOT EXISTS dispatch_receipts (
    ticket_id TEXT PRIMARY KEY REFERENCES ticket_bindings(ticket_id),
    message_id TEXT NOT NULL UNIQUE REFERENCES deliveries(message_id),
    assignee TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dispatch_inputs (
    ticket_id TEXT NOT NULL REFERENCES dispatch_receipts(ticket_id),
    rpc_id TEXT NOT NULL,
    PRIMARY KEY(ticket_id, rpc_id)
  ) STRICT;
"#,
      "addReportKey": "ALTER TABLE deliveries ADD COLUMN report_key TEXT",
      "uniqueReport": "CREATE UNIQUE INDEX IF NOT EXISTS deliveries_by_report ON deliveries (ticket_id, report_key)",
      "queries": {
        "admit": r#"INSERT INTO admitted_inputs VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, rpc_id) DO NOTHING"#,
        "consumeOrigin": r#"DELETE FROM admitted_inputs
    WHERE session_id = ? AND rpc_id = ? AND message_id = ? AND content_hash = ? AND admitted_at >= ?
    RETURNING bot_id AS botId, sender"#,
        "peekOrigin": r#"SELECT bot_id AS botId, sender FROM admitted_inputs
    WHERE session_id = ? AND rpc_id = ? AND message_id = ? AND content_hash = ? AND admitted_at >= ?"#,
        "prune": r#"DELETE FROM admitted_inputs WHERE admitted_at < ?"#,
        "prepare": r#"INSERT INTO dispatch_preparations
    (ticket_id, dispatch_key, route, prepared_at) VALUES (?, ?, ?, ?)"#,
        "preparation": r#"SELECT * FROM dispatch_preparations WHERE ticket_id = ?"#,
        "awaiting": r#"SELECT p.ticket_id FROM dispatch_preparations p
    LEFT JOIN ticket_bindings b ON b.ticket_id = p.ticket_id
    WHERE b.ticket_id IS NULL AND p.review = 0"#,
        "review": r#"UPDATE dispatch_preparations SET review = 1 WHERE ticket_id = ?"#,
        "insertBinding": r#"INSERT INTO ticket_bindings (ticket_id, session_id, bot_id, to_user_id, bound_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (ticket_id) DO NOTHING"#,
        "readBinding": r#"SELECT ticket_id AS ticketId, session_id AS sessionId, bot_id AS botId, to_user_id AS toUserId, bound_at AS boundAt FROM ticket_bindings WHERE ticket_id = ?"#,
        "readBindings": r#"SELECT ticket_id AS ticketId, session_id AS sessionId, bot_id AS botId, to_user_id AS toUserId, bound_at AS boundAt FROM ticket_bindings ORDER BY bound_at, ticket_id"#,
        "insertReceipt": r#"INSERT INTO dispatch_receipts (ticket_id, message_id, assignee) VALUES (?, ?, ?)"#,
        "insertInput": r#"INSERT INTO dispatch_inputs (ticket_id, rpc_id) VALUES (?, ?)"#,
        "dispatchNames": r#"SELECT DISTINCT r.assignee FROM ticket_bindings b
    JOIN dispatch_inputs i USING (ticket_id) JOIN dispatch_receipts r USING (ticket_id)
    WHERE session_id = ? AND rpc_id = ? AND bot_id = ? AND to_user_id = ? ORDER BY r.assignee"#,
        "dispatchForTicket": r#"SELECT assignee FROM dispatch_receipts WHERE ticket_id = ?"#,
        "rpcIdsForTicket": r#"SELECT rpc_id FROM dispatch_inputs WHERE ticket_id = ? ORDER BY rpc_id"#,
        "pendingDispatches": r#"SELECT r.ticket_id AS ticketId, r.message_id AS messageId, r.assignee, b.bot_id AS botId, b.to_user_id AS toUserId
    FROM dispatch_receipts r JOIN deliveries d ON r.message_id = d.message_id JOIN ticket_bindings b ON b.ticket_id = r.ticket_id
    WHERE d.state = 'pending' ORDER BY d.reported_at, d.message_id"#,
        "insertDone": r#"INSERT INTO deliveries (message_id, ticket_id, reported_at, report_key)
    SELECT ?, ticket_id, ?, ? FROM ticket_bindings WHERE ticket_id = ? AND bound_at <= ?
    ON CONFLICT DO NOTHING"#,
        "attachReportKey": r#"UPDATE OR IGNORE deliveries SET report_key = ?
    WHERE message_id = ? AND ticket_id = ? AND reported_at = ? AND report_key IS NULL"#,
        "pending": r#"SELECT deliveries.ticket_id AS ticketId, message_id AS messageId, reported_at AS reportedAt,
           state, session_id AS sessionId, bot_id AS botId, to_user_id AS toUserId
    FROM deliveries JOIN ticket_bindings USING (ticket_id)
    WHERE state = 'pending' ORDER BY reported_at, message_id LIMIT ?"#,
        "claimPending": r#"UPDATE deliveries SET state = 'sending', claim_token = ?
    WHERE message_id = ? AND state = 'pending'
    AND NOT EXISTS (SELECT 1 FROM dispatch_receipts r JOIN deliveries ack ON ack.message_id = r.message_id
      WHERE (r.ticket_id = deliveries.ticket_id OR r.ticket_id IN (SELECT value FROM json_each(?)))
      AND r.message_id <> deliveries.message_id
      AND ack.state IN ('pending','sending'))
    RETURNING message_id AS messageId, ticket_id AS ticketId, reported_at AS reportedAt, report_key AS reportKey, state, claim_token AS claimToken"#,
        "complete": r#"UPDATE deliveries SET state = 'sent'
    WHERE message_id = ? AND claim_token = ? AND state IN ('sending', 'uncertain')"#,
        "quarantine": r#"UPDATE deliveries SET state = 'uncertain'
    WHERE message_id = ? AND claim_token = ? AND state = 'sending'"#,
        "release": r#"UPDATE deliveries SET state = 'pending', claim_token = NULL
    WHERE message_id = ? AND claim_token = ? AND state IN ('sending', 'uncertain')"#,
        "recover": r#"UPDATE deliveries SET state = 'uncertain' WHERE state = 'sending'"#,
        "readDelivery": r#"SELECT message_id AS messageId, ticket_id AS ticketId, reported_at AS reportedAt, report_key AS reportKey, state, claim_token AS claimToken FROM deliveries WHERE message_id = ?"#
      }
    })
}

// The caller holds BEGIN IMMEDIATE during the check and subsequent writes.
pub(super) fn binding(a: &V) -> Option<V> {
    let (r, staged, existing) = (&a["route"], &a["staged"], &a["existing"]);
    if !["ticketId", "sessionId", "botId", "toUserId"]
        .iter()
        .all(|k| present(&r[k]))
        || int(&r["boundAt"])? < 0
        || truth(&staged["review"])
        || staged.get("dispatch_key") != r.get("dispatchKey")
    {
        return None;
    }
    if !existing.is_null() {
        return ["sessionId", "botId", "toUserId"]
            .iter()
            .all(|k| existing[k] == r[k])
            .then(|| json!({}));
    }
    let mut seen = HashSet::new();
    let rpcs: Vec<_> = rows(&r["rpcIds"])
        .iter()
        .filter(|v| present(v) && seen.insert(s(v)))
        .collect();
    if rpcs.is_empty() || !present(&r["assignee"]) {
        return Some(json!({}));
    }
    let clean = re!(r"[\s\p{Cc}\p{Cf}]+").replace_all(s(&r["assignee"]), " ");
    let mut units = 0;
    let name: String = trim(&clean)
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 100
        })
        .collect();
    Some(
        json!({"receipt":{"assignee":name,"rpcIds":rpcs,"messageId":format!("dispatch:{}",s(&r["ticketId"]))}}),
    )
}

pub(super) fn report(a: &V) -> bool {
    present(&a["ticketId"])
        && present(&a["messageId"])
        && int(&a["reportedAt"]).is_some_and(|at| at >= 0)
        && (a["reportKey"].is_null() || present(&a["reportKey"]))
}
pub(super) fn delivery_state(a: &V) -> Option<V> {
    let (b, row) = (&a["binding"], &a["row"]);
    (present(&a["ticketId"])
        && present(&a["sessionId"])
        && b["sessionId"] == a["sessionId"]
        && b["ticketId"] == a["ticketId"]
        && row["ticketId"] == a["ticketId"]
        && time(&row["reportedAt"]).is_some()
        && row["reportedAt"] == a["reportedAt"]
        && present(&row["reportKey"]))
    .then(|| row["state"].clone())
}
pub(super) fn pending(a: &V) -> bool {
    let (p, m) = (&a["pending"], &a["message"]);
    p["state"] == "pending"
        && p["reportKey"] == a["reportKey"]
        && p["ticketId"] == m["ticket"]
        && p["reportedAt"] == m["at"]
}

#[test]
fn staged_keys_and_replays() {
    let mut a = json!({"route":{"ticketId":"t","sessionId":"s","botId":"b","toUserId":"u","boundAt":0,
        "rpcIds":["r","r","s"],"assignee":" 助理\t甲 "},"staged":{"dispatch_key":"k"}});
    assert!(binding(&a).is_none());
    a["route"]["dispatchKey"] = json!("k");
    let receipt = &binding(&a).unwrap()["receipt"];
    assert_eq!(receipt["rpcIds"], json!(["r", "s"]));
    assert_eq!(receipt["assignee"], "助理 甲");
    a["existing"] = a["route"].clone();
    assert_eq!(binding(&a), Some(json!({})));
    a["staged"]["review"] = json!(1);
    assert!(binding(&a).is_none());
}
