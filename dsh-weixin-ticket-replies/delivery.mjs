import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { candidates as reports, logMessages, sameCandidate } from './summary.mjs';
import { rustCall } from './rust-core.mjs';

export function createDelivery({ ledger, readMessages, readTickets, currentOwner, send, signal, allowed = () => true }) {
  let inFlight;

  async function reconcileOnce() {
    const result = { discovered: 0, sent: 0, uncertain: 0 };
    if (signal?.aborted) return result;
    const bindings = ledger.listBindings();
    if (bindings.length === 0) return result;
    async function sendPending(binding, messageId, text, summaryTickets, expected) {
      let owner;
      try {
        owner = await currentOwner(binding.botId);
      } catch {
        return;
      }
      if (signal?.aborted || !rustCall('im.owner', { owner, expected: binding.toUserId })) return;
      // A previous send or owner lookup may have yielded while the operator
      // answered a question, hid a row, or superseded a worker report. Read
      // only this candidate's source tickets and re-run all visibility rules.
      if (expected) {
        const ids = new Set(summaryTickets ?? [binding.ticketId]);
        let messages = readMessages(ids), tickets = readTickets(ids);
        if (messages?.then || tickets?.then) [messages, tickets] = await Promise.all([messages, tickets]);
        if (signal?.aborted) return;
        const fresh = reports(messages, tickets, bindings, ledger, summaryTickets ? 'summary' : 'worker').find(row => row.message.id === messageId);
        if (!sameCandidate(expected, fresh)) return;
      }
      if (!allowed(binding.ticketId) || (summaryTickets && !summaryTickets.every(allowed))) return;
      const claim = ledger.claim(messageId, summaryTickets);
      if (!claim) return;
      const state = await deliverClaim(claim, text);
      if (state) result[state] += 1;
    }
    for (const ack of ledger.pendingDispatches()) {
      if (signal?.aborted) return result;
      await sendPending(ack, ack.messageId, rustCall('im.ack', ack));
    }
    const ticketIds = new Set(bindings.map((binding) => binding.ticketId));
    const messages = await readMessages(ticketIds);
    if (signal?.aborted) return result;
    const tickets = await readTickets(ticketIds);
    if (signal?.aborted) return result;
    const candidates = reports(messages, tickets, bindings, ledger);
    for (const { message, reportKey } of candidates) {
      if (ledger.recordDone({ ticketId: message.ticket, messageId: message.id, reportedAt: message.at, reportKey })) result.discovered += 1;
    }
    for (const row of candidates) {
      if (signal?.aborted) break;
      const { binding, message, reportKey, text, summaryTickets } = row;
      const pending = ledger.getDelivery(message.id);
      if (!rustCall('im.pending', { pending, message: { ticket: message.ticket, at: message.at }, reportKey })) continue;
      await sendPending(binding, message.id, text, summaryTickets, row);
    }
    return result;
  }

  async function deliverClaim(claim, text) {
    let sent, error;
    try {
      sent = (await send(claim.botId, claim.toUserId, text))?.sent;
    } catch (cause) {
      error = cause?.code;
    }
    const settle = rustCall('im.settle', { sent, error });
    if (!ledger[settle](claim.messageId, claim.claimToken)) return null;
    return { markSent: 'sent', markUncertain: 'uncertain' }[settle] ?? null;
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
      return logMessages(raw, ticketIds && [...ticketIds]);
    },
    async readTickets(ticketIds) {
      const raw = await optionalFile(join(directory, 'tickets.json'));
      return rustCall('im.tickets', { raw, ids: ticketIds && [...ticketIds] });
    },
  };
}
