import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { weixinAnswerText } from './reply-text.mjs';
import { summaryReports, visibleSummary } from './summary.mjs';

const MAX_LOG_DELAY_MS = 30_000;
const BOTS_LOG_TEXT_LIMIT = 8_000;

const isId = (value) => typeof value === 'string' && value.length > 0;
const isTime = (value) => Number.isSafeInteger(value) && value > 0;
const escapePart = (value) => value.replace(/%/g, '%25').replace(/:/g, '%3A');

function belongsToPanel(thread, sessionId) {
  if (!isId(thread)) return false;
  const parts = thread.split(':');
  return parts[0] === 'panel' && parts[1] === escapePart(sessionId)
    && (parts.length === 2 || (parts.length === 3 && parts[2] !== ''));
}

function visibleReport(message) {
  return message?.kind === 'reply' && ['done', 'question', 'blocked'].includes(message.status) && message.to === 'user'
    && !message.via && !message.patch && !message.hidden && !message.notSent && !message.error && !message.movedTo
    && isId(message.id) && isId(message.ticket) && isId(message.thread) && isTime(message.at)
    && typeof message.text === 'string';
}

function originalRoot(ticket, binding) {
  return ticket && binding && !ticket.parentId && !ticket.requester?.ticketId && !ticket.origin?.via
    && ticket.createdAt === binding.boundAt
    && ticket.requester?.kind === 'session' && ticket.requester.sessionId === binding.sessionId
    && isId(ticket.requester.botId) && isId(ticket.botId)
    && belongsToPanel(ticket.origin?.threadKey, binding.sessionId)
    && (!ticket.showIn || ticket.showIn === ticket.origin.threadKey);
}

function finalReport(ticket) {
  const end = ticket.ended;
  if (end?.by !== 'worker' || end.outcome !== 'done' || !isTime(end.at) || !Array.isArray(ticket.reports)) return null;

  const closingReports = ticket.reports.filter((entry) => entry?.status === 'done' && entry.at === end.at);
  const entry = closingReports.at(-1);
  if (typeof entry?.text !== 'string') return null;
  return {
    text: entry.text.trim(),
    at: entry.at,
    key: isId(entry.id) ? `id:${entry.id}` : `at:${entry.at}:${closingReports.length - 1}`,
  };
}

// Use the same unanswered rule as Bots' stageOf. Once another input, report or
// terminal outcome supersedes this question, a delayed scan must not send it.
function unansweredReport(ticket, status) {
  const latest = ticket.reports?.at(-1);
  if (ticket.ended || ticket.archivedAt || latest?.status !== status || !isTime(latest.at) ||
      Math.max(ticket.lastHumanAt ?? 0, ticket.lastRequesterAt ?? 0) > latest.at || typeof latest.text !== 'string') return null;
  return { text: latest.text.trim(), at: latest.at, key: `action:${status}:${ticket.reports.length - 1}:${latest.at}` };
}

function matchesStoredMessage(existing, message) {
  return existing?.ticketId === message.ticket && existing.reportedAt === message.at;
}

function candidateReports(messages, tickets, bindings, ledger) {
  const ticketsById = new Map(tickets.map((ticket) => [ticket?.id, ticket]));
  const bindingsById = new Map(bindings.map((binding) => [binding.ticketId, binding]));
  const candidates = new Map();
  for (const message of messages.filter(visibleReport).sort((a, b) => a.at - b.at)) {
    const ticket = ticketsById.get(message.ticket);
    const binding = bindingsById.get(message.ticket);
    if (!originalRoot(ticket, binding) || ticket.relay || ticket.requester.botId !== message.chat || ticket.botId !== message.from ||
        ticket.origin.threadKey !== message.thread || message.at < binding.boundAt) continue;
    const final = message.status === 'done' ? finalReport(ticket)
      : ledger.dispatchAssignee(ticket.id) && unansweredReport(ticket, message.status);
    if (!final || final.at < binding.boundAt || final.at > message.at || message.at - final.at > MAX_LOG_DELAY_MS
        || final.text.slice(0, BOTS_LOG_TEXT_LIMIT) !== message.text) continue;

    let text = weixinAnswerText(final.text);
    if (!text) {
      const name = ledger.dispatchAssignee(ticket.id);
      if (message.status !== 'done' || !name) continue;
      text = `${name}已结束处理，但没有返回可交付的最终结果。`;
    }
    const existing = ledger.getDelivery(message.id);
    if (existing && (!matchesStoredMessage(existing, message) || (existing.reportKey && existing.reportKey !== final.key))) continue;

    // Preserve a row matched earlier. Otherwise the last visible row belongs to the
    // closing report when an intermediate report with the same body was also shown.
    const matched = existing?.reportKey === final.key;
    if (candidates.get(ticket.id)?.matched && !matched) continue;
    candidates.set(ticket.id, { binding, message, reportKey: final.key, text, matched });
  }
  // A system failure or explicit closure may produce only an internal notice.
  // Use the committed terminal state and fixed wording. Raw model errors and
  // internal messages aren't appropriate for a WeChat conversation.
  for (const ticket of tickets) {
    const binding = bindingsById.get(ticket?.id);
    const end = ticket?.ended;
    if (!end || !originalRoot(ticket, binding) || !isTime(end.at) || end.at < binding.boundAt) continue;
    if (!['system','user','requester'].includes(end.by) || !['failed','stopped','done'].includes(end.outcome)) continue;
    const name = ledger.dispatchAssignee(ticket.id);
    if (!name) continue;
    const reportKey = `terminal:${end.outcome}:${end.at}`;
    const message = { id: `${reportKey}:${ticket.id}`, ticket: ticket.id, at: end.at };
    const verb = { failed:'处理失败', stopped:'已停止处理', done:'已结束任务' }[end.outcome];
    candidates.set(ticket.id, { binding, message, reportKey,
      text: `${name}${verb}，这项任务没有可交付的最终结果。` });
  }
  return [...candidates.values()].sort((a, b) => a.message.at - b.message.at);
}

export function createDelivery({ ledger, readMessages, readTickets, currentOwner, send, signal }) {
  let inFlight;

  async function reconcileOnce() {
    const result = { discovered: 0, sent: 0, uncertain: 0 };
    if (signal?.aborted) return result;
    const bindings = ledger.listBindings();
    if (bindings.length === 0) return result;
    async function sendPending(binding, messageId, text, summaryTickets) {
      let owner;
      try {
        owner = await currentOwner(binding.botId);
      } catch {
        return;
      }
      if (signal?.aborted || owner !== binding.toUserId) return;
      const claim = ledger.claim(messageId, summaryTickets);
      if (!claim) return;
      const state = await deliverClaim(claim, text);
      if (state) result[state] += 1;
    }
    for (const ack of ledger.pendingDispatches()) {
      if (signal?.aborted) return result;
      await sendPending(ack, ack.messageId, `已交给${ack.assignee}处理。结果会回复到这条微信。`);
    }
    const ticketIds = new Set(bindings.map((binding) => binding.ticketId));
    const messages = await readMessages(ticketIds);
    if (signal?.aborted) return result;
    const tickets = await readTickets(ticketIds);
    if (signal?.aborted) return result;
    const candidates = [
      ...candidateReports(messages, tickets, bindings, ledger),
      ...summaryReports(messages, tickets, bindings, ledger),
    ];

    for (const { message, reportKey } of candidates) {
      if (ledger.recordDone({ ticketId: message.ticket, messageId: message.id, reportedAt: message.at, reportKey })) result.discovered += 1;
    }
    for (const { binding, message, reportKey, text } of candidates) {
      if (signal?.aborted) break;
      const pending = ledger.getDelivery(message.id);
      if (pending?.state !== 'pending' || pending.reportKey !== reportKey || !matchesStoredMessage(pending, message)) continue;
      const summaryTickets = reportKey.startsWith('summary:')
        ? message.weixinSummary.reports.map(report => report.ticketId) : undefined;
      await sendPending(binding, message.id, text, summaryTickets);
    }
    return result;
  }

  async function deliverClaim(claim, text) {
    let sent = false;
    try {
      const reply = await send(claim.botId, claim.toUserId, text);
      sent = reply?.sent === true;
    } catch (error) {
      if (error?.code === 'ticket-route-unavailable') {
        // The controller guarantees that this refusal happened before any provider call.
        ledger.releaseUnsent(claim.messageId, claim.claimToken);
        return null;
      }
      // An exception cannot prove whether Weixin accepted the message.
    }
    if (sent) return ledger.markSent(claim.messageId, claim.claimToken) ? 'sent' : null;
    return ledger.markUncertain(claim.messageId, claim.claimToken) ? 'uncertain' : null;
  }

  return {
    reconcile() {
      if (!inFlight) inFlight = reconcileOnce().finally(() => { inFlight = undefined; });
      return inFlight;
    },
  };
}

async function optionalFile(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export function readBotReports(directory) {
  return {
    async readMessages(ticketIds) {
      const raw = await optionalFile(join(directory, 'messages.jsonl'));
      const messages = new Map();
      const publicRows = new Map();
      const seen = new Set();
      const invalid = new Set();
      // A writer can still be appending the last line. Only a newline completes it.
      for (const line of raw.split('\n').slice(0, -1)) {
        if (!line) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!isId(row?.id) || invalid.has(row.id)) continue;
        if (row.patch || seen.has(row.id)) {
          // The manager identifies the one published reply at turn/end. Accept
          // this single metadata-only update; arbitrary edits invalidate a row.
          const original = publicRows.get(row.id);
          const exactCommit = row.patch === true && original && Object.keys(row).length === 3 && row.weixinSummary;
          const finalized = exactCommit && { ...original, weixinSummary: row.weixinSummary };
          if (finalized && visibleSummary(finalized)) row = finalized;
          else {
            invalid.add(row.id);
            messages.delete(row.id);
            publicRows.delete(row.id);
            continue;
          }
        }
        seen.add(row.id);
        publicRows.delete(row.id);
        const ticketId = visibleSummary(row) ? row.weixinSummary.reports[0].ticketId
          : visibleReport(row) ? row.ticket : null;
        if (ticketId && (!ticketIds || ticketIds.has(ticketId))) messages.set(row.id, row);
        else if (row.weixinSummaryPending && !row.weixinSummary && !row.ticket && row.kind === 'reply' && row.to === 'user' && row.from === row.chat) {
          publicRows.set(row.id, row);
        }
      }
      return [...messages.values()];
    },
    async readTickets(ticketIds) {
      const raw = await optionalFile(join(directory, 'tickets.json'));
      let tickets;
      try { ({ tickets } = JSON.parse(raw)); } catch { return []; }
      return Array.isArray(tickets) ? tickets.filter((ticket) => !ticketIds || ticketIds.has(ticket?.id)) : [];
    },
  };
}
