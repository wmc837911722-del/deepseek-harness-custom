import { rustCall } from './rust-core.mjs';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { stageOf } from './tickets.mjs';

// Read only committed snapshots. In-memory ticket objects and timeline rows can
// be ahead of disk after an interrupted write. Never expose those for delivery.
function committed(file, index) {
  let revision, value;
  return () => {
    const s = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!s) {
      revision = undefined;
      return new Map();
    }
    const next = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
    if (next !== revision) {
      value = index(readFileSync(file, 'utf8'));
      revision = next;
    }
    return value;
  };
}

function ticketsById(raw) {
  const { tickets } = JSON.parse(raw);
  if (!Array.isArray(tickets)) throw new Error('Invalid ticket snapshot');
  const result = new Map();
  for (const t of tickets) {
    if (!t?.id || result.has(t.id)) throw new Error('Ambiguous ticket snapshot');
    result.set(t.id, t);
  }
  return result;
}

// An edited or duplicated public row cannot be delivered. The only permitted
// amendment is the manager's one metadata-only summary commit at turn/end.
// The channel still checks the evidence and the exact set of bound requests.
function messagesByTicket(raw) {
  const rows = [];
  for (const line of raw.split('\n').slice(0, -1)) {
    try { rows.push(JSON.parse(line)); } catch { continue; }
  }
  const flags = rows.map(row => !row ? {} : ({
    id: row.id, kind: row.kind, to: row.to, patch: row.patch, fields: Object.keys(row).length,
    summary: !!row.weixinSummary, pending: !!row.weixinSummaryPending, ticket: !!row.ticket,
    hidden: !!row.hidden, via: !!row.via, error: !!row.error, notSent: !!row.notSent, movedTo: !!row.movedTo,
  }));
  const index = new Map();
  for (const [i, commit] of rustCall('bots.delivery.messages', flags)) {
    const row = rows[i];
    if (commit !== null) row.weixinSummary = rows[commit].weixinSummary;
    const id = row.ticket || row.weixinSummary?.reports?.[0]?.ticketId;
    if (!id) continue;
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(row);
  }
  return index;
}

function projection(t, reports = false) {
  const { id, sessionId, createdAt, botId, mediaScope, dispatchKey, parentId, requester,
    showIn, ended, archivedAt, board, relay } = t;
  const origin = { threadKey: t.origin?.threadKey, via: t.origin?.via };
  return structuredClone({ id, sessionId, createdAt, botId, mediaScope, dispatchKey, parentId,
    requester, origin, showIn, ended, archivedAt, board, relay,
    ...(reports ? { reports: t.reports, deliveryStage: stageOf(t) } : {}) });
}

export function installDeliveryBridge(ctx, tickets, store) {
  const committedTickets = committed(tickets.file, ticketsById);
  const committedMessages = committed(join(store.dir, 'messages.jsonl'), messagesByTicket);
  const api = Object.freeze({
    version: 1,
    tickets(ids, reports = false) {
      const index = committedTickets();
      return [...ids].filter(id => index.has(id)).map(id => projection(index.get(id), reports));
    },
    approvalChain(sessionId) {
      if (!sessionId?.startsWith('ticket-')) return [];
      const index = committedTickets();
      const links = Object.fromEntries(Array.from(index, ([id,t]) => [id, t.requester?.ticketId ?? null]));
      return rustCall('bots.delivery.approvalChain', { sessionId, links }).map(id => projection(index.get(id)));
    },
    messages(ids) {
      const index = committedMessages();
      return structuredClone([...ids].flatMap(id => index.get(id) ?? []));
    },
  });
  ctx.provide?.('botDeliveryReports', api);
  ctx.effect(() => {
    let sequence = 0;
    const emit = ticketId => ctx.emit?.('bots/delivery-changed', { version: 1, sequence: ++sequence, ticketId });
    const offTicket = tickets.onChange(ticket => emit(ticket?.id));
    const offReply = store.onReplySaved(emit);
    emit();
    return () => { offTicket(); offReply(); };
  }, 'bots: publish committed delivery changes');
}

// The channel keeps recipient information in its own private ledger. Only the
// opaque dispatch key becomes part of the ticket's first atomic replacement.
export function prepareDelivery(service, callId, worker) {
  if (!callId || typeof service?.prepareDispatch !== 'function') return undefined;
  return ticket => {
    if (!rustCall('bots.delivery.prepare', { parentId: ticket.parentId, scope: ticket.mediaScope })) return;
    return service.prepareDispatch({ callId, ticket: projection(ticket), assignee: worker.name || worker.handle });
  };
}

// Compare the live route and IM's committed route without sharing the recipient.
export function verifyDispatch(service, ticket) {
  return service?.verifyDispatch?.(projection(ticket)) === true;
}

export function currentDirectNotice(ticket, { report, rowId }) {
  const index = ticket.reports.length - 1;
  return rustCall('bots.delivery.direct', {
    index, latest: ticket.reports[index], report, rowId, id: ticket.id, ended: ticket.ended, stage: stageOf(ticket),
  });
}
