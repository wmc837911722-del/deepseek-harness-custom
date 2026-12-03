import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const schema = `
  CREATE TABLE IF NOT EXISTS admitted_inputs (
    session_id TEXT NOT NULL, rpc_id TEXT NOT NULL, message_id TEXT NOT NULL,
    bot_id TEXT NOT NULL, sender TEXT NOT NULL, content_hash TEXT NOT NULL,
    admitted_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, rpc_id)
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
`;

const bindingColumns = 'ticket_id AS ticketId, session_id AS sessionId, bot_id AS botId, to_user_id AS toUserId, bound_at AS boundAt';
const deliveryColumns = 'message_id AS messageId, ticket_id AS ticketId, reported_at AS reportedAt, report_key AS reportKey, state, claim_token AS claimToken';

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function plain(row) {
  return row ? { ...row } : null;
}

function privateDatabaseFile(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid ticket reply ledger directory');
  chmodSync(directory, 0o700);

  const path = join(directory, 'deliveries.sqlite3');
  const file = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid ticket reply ledger file');
    fchmodSync(file, 0o600);
  } finally {
    closeSync(file);
  }
  return path;
}

export function openLedger(directory) {
  const db = new DatabaseSync(privateDatabaseFile(directory), { timeout: 3_000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    if (!db.prepare('PRAGMA table_info(deliveries)').all().some((column) => column.name === 'report_key')) {
      db.exec('ALTER TABLE deliveries ADD COLUMN report_key TEXT');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS deliveries_by_report ON deliveries (ticket_id, report_key)');
    db.exec('COMMIT');
    return ledgerMethods(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function ledgerMethods(db) {
  const admit = db.prepare(`INSERT INTO admitted_inputs VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, rpc_id) DO NOTHING`);
  const consumeOrigin = db.prepare(`DELETE FROM admitted_inputs
    WHERE session_id = ? AND rpc_id = ? AND message_id = ? AND content_hash = ? AND admitted_at >= ?
    RETURNING bot_id AS botId, sender`);
  const peekOrigin = db.prepare(`SELECT bot_id AS botId, sender FROM admitted_inputs
    WHERE session_id = ? AND rpc_id = ? AND message_id = ? AND content_hash = ? AND admitted_at >= ?`);
  const prune = db.prepare('DELETE FROM admitted_inputs WHERE admitted_at < ?');
  const oldestInput = () => Date.now() - 7 * 24 * 60 * 60 * 1000;
  prune.run(oldestInput());
  const insertBinding = db.prepare(`
    INSERT INTO ticket_bindings (ticket_id, session_id, bot_id, to_user_id, bound_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (ticket_id) DO NOTHING
  `);
  const readBinding = db.prepare(`SELECT ${bindingColumns} FROM ticket_bindings WHERE ticket_id = ?`);
  const readBindings = db.prepare(`SELECT ${bindingColumns} FROM ticket_bindings ORDER BY bound_at, ticket_id`);
  const insertReceipt = db.prepare('INSERT INTO dispatch_receipts (ticket_id, message_id, assignee) VALUES (?, ?, ?)');
  const insertInput = db.prepare('INSERT INTO dispatch_inputs (ticket_id, rpc_id) VALUES (?, ?)');
  const dispatchNames = db.prepare(`SELECT DISTINCT r.assignee FROM ticket_bindings b
    JOIN dispatch_inputs i USING (ticket_id) JOIN dispatch_receipts r USING (ticket_id)
    WHERE session_id = ? AND rpc_id = ? AND bot_id = ? AND to_user_id = ? ORDER BY r.assignee`);
  const dispatchForTicket = db.prepare('SELECT assignee FROM dispatch_receipts WHERE ticket_id = ?');
  const rpcIdsForTicket = db.prepare('SELECT rpc_id FROM dispatch_inputs WHERE ticket_id = ? ORDER BY rpc_id');
  const pendingDispatches = db.prepare(`SELECT r.message_id AS messageId, r.assignee, b.bot_id AS botId, b.to_user_id AS toUserId
    FROM dispatch_receipts r JOIN deliveries d ON r.message_id = d.message_id JOIN ticket_bindings b ON b.ticket_id = r.ticket_id
    WHERE d.state = 'pending' ORDER BY d.reported_at, d.message_id`);
  const insertDone = db.prepare(`
    INSERT INTO deliveries (message_id, ticket_id, reported_at, report_key)
    SELECT ?, ticket_id, ?, ? FROM ticket_bindings WHERE ticket_id = ? AND bound_at <= ?
    ON CONFLICT DO NOTHING
  `);
  const attachReportKey = db.prepare(`
    UPDATE OR IGNORE deliveries SET report_key = ?
    WHERE message_id = ? AND ticket_id = ? AND reported_at = ? AND report_key IS NULL
  `);
  const pending = db.prepare(`
    SELECT deliveries.ticket_id AS ticketId, message_id AS messageId, reported_at AS reportedAt,
           state, session_id AS sessionId, bot_id AS botId, to_user_id AS toUserId
    FROM deliveries JOIN ticket_bindings USING (ticket_id)
    WHERE state = 'pending' ORDER BY reported_at, message_id LIMIT ?
  `);
  const claimPending = db.prepare(`
    UPDATE deliveries SET state = 'sending', claim_token = ?
    WHERE message_id = ? AND state = 'pending'
    AND NOT EXISTS (SELECT 1 FROM dispatch_receipts r JOIN deliveries ack ON ack.message_id = r.message_id
      WHERE (r.ticket_id = deliveries.ticket_id OR r.ticket_id IN (SELECT value FROM json_each(?)))
      AND r.message_id <> deliveries.message_id
      AND ack.state IN ('pending','sending'))
    RETURNING ${deliveryColumns}
  `);
  const complete = db.prepare(`
    UPDATE deliveries SET state = 'sent'
    WHERE message_id = ? AND claim_token = ? AND state IN ('sending', 'uncertain')
  `);
  const quarantine = db.prepare(`
    UPDATE deliveries SET state = 'uncertain'
    WHERE message_id = ? AND claim_token = ? AND state = 'sending'
  `);
  const release = db.prepare(`
    UPDATE deliveries SET state = 'pending', claim_token = NULL
    WHERE message_id = ? AND claim_token = ? AND state IN ('sending', 'uncertain')
  `);
  const recover = db.prepare(`UPDATE deliveries SET state = 'uncertain' WHERE state = 'sending'`);
  const readDelivery = db.prepare(`SELECT ${deliveryColumns} FROM deliveries WHERE message_id = ?`);

  return {
    admitInput({ sessionId, rpcId, botId, sender }, messageId, hash) {
      // Only keep transient proofs for messages still awaiting a turn. No input text is stored.
      prune.run(oldestInput());
      admit.run(sessionId, rpcId, messageId, botId, sender, hash, Date.now());
    },
    peekOrigin(sessionId, rpcId, messageId, hash) {
      return plain(peekOrigin.get(sessionId, rpcId, messageId, hash, oldestInput()));
    },
    admittedOrigin(sessionId, rpcId, messageId, hash) {
      return plain(consumeOrigin.get(sessionId, rpcId, messageId, hash, oldestInput()));
    },
    bindTicket({ ticketId, sessionId, botId, toUserId, boundAt, rpcIds, assignee }) {
      if (![ticketId, sessionId, botId, toUserId].every(nonempty) || !validTime(boundAt)) return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        const created = insertBinding.run(ticketId, sessionId, botId, toUserId, boundAt).changes === 1;
        // Only a fresh, attested dispatch creates a receipt. Reopening a historical
        // binding must never produce a late, spurious "just assigned" message.
        if (created && Array.isArray(rpcIds) && rpcIds.some(nonempty) && nonempty(assignee)) {
          const messageId = 'dispatch:' + ticketId;
          const name = assignee.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 100);
          insertDone.run(messageId, boundAt, 'dispatch', ticketId, boundAt);
          insertReceipt.run(ticketId, messageId, name);
          for (const rpc of new Set(rpcIds.filter(nonempty))) insertInput.run(ticketId, rpc);
        }
        const existing = readBinding.get(ticketId);
        db.exec('COMMIT');
        return existing.sessionId === sessionId && existing.botId === botId && existing.toUserId === toUserId;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    hasDispatch(sessionId, rpcId, botId, toUserId) {
      return [sessionId, rpcId, botId, toUserId].every(nonempty) && !!dispatchNames.get(sessionId, rpcId, botId, toUserId);
    },
    dispatchRecipients(sessionId, rpcId, botId, toUserId) {
      return [sessionId, rpcId, botId, toUserId].every(nonempty)
        ? dispatchNames.all(sessionId, rpcId, botId, toUserId).map(row => row.assignee) : [];
    },
    dispatchAssignee(ticketId) {
      return dispatchForTicket.get(ticketId)?.assignee;
    },
    dispatchRpcs(ticketId) {
      return rpcIdsForTicket.all(ticketId).map(row => row.rpc_id);
    },
    pendingDispatches() {
      return pendingDispatches.all().map(plain);
    },
    getBinding(ticketId) {
      return plain(readBinding.get(ticketId));
    },
    listBindings() {
      return readBindings.all().map(plain);
    },
    recordDone({ ticketId, messageId, reportedAt, reportKey = null }) {
      if (![ticketId, messageId].every(nonempty) || !validTime(reportedAt) || (reportKey !== null && !nonempty(reportKey))) return false;
      if (insertDone.run(messageId, reportedAt, reportKey, ticketId, reportedAt).changes === 1) return true;
      if (reportKey !== null) attachReportKey.run(reportKey, messageId, ticketId, reportedAt);
      return false;
    },
    listPending(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit <= 0) return [];
      return pending.all(limit).map(plain);
    },
    claim(messageId, summaryTickets = []) {
      const row = claimPending.get(randomUUID(), messageId, JSON.stringify(summaryTickets));
      if (!row) return null;
      const { sessionId, botId, toUserId } = readBinding.get(row.ticketId);
      return { ...row, sessionId, botId, toUserId };
    },
    markSent(messageId, claimToken) {
      return complete.run(messageId, claimToken).changes === 1;
    },
    markUncertain(messageId, claimToken) {
      return quarantine.run(messageId, claimToken).changes === 1;
    },
    releaseUnsent(messageId, claimToken) {
      return release.run(messageId, claimToken).changes === 1;
    },
    recoverInterrupted() {
      return recover.run().changes;
    },
    getDelivery(messageId) {
      return plain(readDelivery.get(messageId));
    },
    close() {
      db.close();
    },
  };
}
