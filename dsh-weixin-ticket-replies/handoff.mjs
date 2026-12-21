import { rustCall } from './rust-core.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBotReports } from './delivery.mjs';

function matches(ticket, route, mode, bound) {
  return rustCall('im.handoff', { ticket, route, mode, bound });
}

// Only previous process lifetimes are eligible for recovery. In the current
// process the exact tool/result remains authoritative, including a refusal.
export function channelHandoff(ctx, ledger, directory, warn) {
  const pending = new Set(ledger.awaitingDispatches());
  const legacy = readBotReports(directory);
  function provider() {
    let service;
    try { service = ctx.get?.('botDeliveryReports'); } catch { return undefined; }
    if (service && service.version !== 1) throw new Error('Unsupported Bot delivery protocol');
    return service;
  }
  function committedTickets(ids) {
    const service = provider();
    if (service) return service.tickets(ids);
    const { tickets } = JSON.parse(readFileSync(join(directory, 'tickets.json'), 'utf8'));
    if (!Array.isArray(tickets)) throw new Error('Invalid ticket snapshot');
    return ids ? tickets.filter(t => ids.has(t.id)) : tickets;
  }
  function review(ticketId) {
    ledger.reviewDispatch(ticketId);
    pending.delete(ticketId);
    warn('A ticket handoff requires verification. No automatic rebinding was attempted.');
  }
  function confirm(ticketId) {
    const route = ledger.getPreparation(ticketId);
    pending.add(ticketId);
    if (!rustCall('im.recover', { route, now: Date.now() })) {
      review(ticketId);
      return false;
    }
    const rows = committedTickets(new Set([ticketId]));
    const decision = rustCall('im.confirm', { route, tickets: rows, now: Date.now() });
    if (decision === 'retry') return false;
    if (decision !== 'bind') {
      review(ticketId);
      return false;
    }
    const confirmed = ledger.bindTicket(route);
    if (confirmed) {
      pending.delete(ticketId);
      // A fast worker may already have committed a report awaiting publication.
      ctx.emit?.('dsh-im/weixin-ticket-deliveries-updated');
    }
    else review(ticketId);
    return confirmed;
  }
  return {
    prepare(ticket, route) {
      if (!matches(ticket, route, 'prepare')) {
        throw new Error('Invalid root ticket handoff.');
      }
      return ledger.prepareDispatch(route);
    },
    confirm, review,
    recover() {
      for (const ticketId of pending) {
        try { confirm(ticketId); }
        catch { warn('A ticket handoff is unavailable. Retrying at the next reconciliation.'); }
      }
    },
    verifyDispatch(ticket) {
      const route = ledger.getPreparation(ticket.id);
      const bound = ledger.getBinding(ticket.id);
      if (!matches(ticket, route, 'verify', bound)) return false;
      const rows = committedTickets(new Set([ticket.id]));
      return rustCall('im.handoff', { tickets: rows, route, mode: 'publication' });
    },
    allowed(ticketId) {
      const route = ledger.getPreparation(ticketId);
      if (!route) return true;
      const rows = committedTickets(new Set([ticketId]));
      return rustCall('im.handoff', { tickets: rows, route });
    },
    approvalChain(sessionId) {
      const service = provider();
      return service ? service.approvalChain(sessionId) : committedTickets();
    },
    readMessages(ids) {
      const service = provider();
      return service ? service.messages(ids) : legacy.readMessages(ids);
    },
    readTickets(ids) {
      const service = provider();
      return service ? service.tickets(ids, true) : legacy.readTickets(ids);
    },
  };
}
