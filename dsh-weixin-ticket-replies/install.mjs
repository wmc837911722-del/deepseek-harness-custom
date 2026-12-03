import { homedir } from 'node:os';
import { join } from 'node:path';
import { captureTickets, createMediaOrigins } from './capture.mjs';
import { openLedger } from './ledger.mjs';
import { createDelivery, readBotReports } from './delivery.mjs';
import { weixinAnswerText } from './reply-text.mjs';

export function installTicketReplies(ctx, { dshHome, currentOwner, send }) {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh');
  const logger = typeof ctx.logger === 'function' ? ctx.logger('weixin-ticket-replies') : (ctx.logger ?? console);
  ctx.effect(() => {
    const ledger = openLedger(join(home, 'integrations', 'weixin-ticket-replies'));
    const recovered = ledger.recoverInterrupted();
    if (recovered) logger.warn?.(`Weixin ticket replies: ${recovered} interrupted deliveries require verification`);
    const lifecycle = new AbortController();
    const delivery = createDelivery({ ledger, signal: lifecycle.signal, ...readBotReports(join(home, 'cache', 'bots')), currentOwner, send });
    const origins = createMediaOrigins(ledger.peekOrigin, ledger.getBinding);
    ctx.provide?.('botMediaOrigins', Object.freeze({ forMessage: origins.forMessage, forTicket: origins.forTicket }));
    ctx.provide?.('botWeixinTicketDelivery', Object.freeze({
      hasDispatch: ledger.hasDispatch,
      dispatchRecipients: ledger.dispatchRecipients,
      hasReplyText: text => Boolean(weixinAnswerText(text)),
      state(ticketId, sessionId, messageId, reportedAt) {
        if (ledger.getBinding(ticketId)?.sessionId !== sessionId) return null;
        const row = ledger.getDelivery(messageId);
        return row?.ticketId === ticketId && row.reportedAt === reportedAt && row.reportKey ? row.state : null;
      },
    }));
    const capture = captureTickets({
      rememberMediaOrigin: origins.remember,
      describeInputOrigin: (id, rpc) => ctx.dshIm.describeInputOrigin(id, rpc),
      admitInput: ledger.admitInput,
      admittedOrigin: ledger.admittedOrigin,
      bindTicket: ledger.bindTicket,
    });
    let dirty = false;
    let stopped = false;
    let running;
    function schedule() {
      if (stopped) return;
      dirty = true;
      if (running) return;
      running = Promise.resolve().then(async () => {
        while (dirty && !stopped) {
          dirty = false;
          if (ledger.listBindings().length === 0) continue;
          const { uncertain, sent } = await delivery.reconcile();
          if (uncertain) logger.warn?.(`Weixin ticket replies: ${uncertain} deliveries require verification`);
          if (sent) logger.info?.(`Weixin ticket replies: ${sent} reports accepted`);
          if (sent || uncertain) ctx.emit?.('dsh-im/weixin-ticket-deliveries-updated');
        }
      }).catch(() => logger.warn?.('Weixin ticket replies: reconciliation failed, will recheck'))
        .finally(() => {
          running = undefined;
          if (dirty && !stopped) schedule();
        });
    }
    const unsubscribe = ctx.on('session/event', (session, event) => {
      if (stopped) return;
      try {
        const bound = capture(session, event);
        const ticketSession = session?.id?.startsWith('ticket-');
        if (bound || (ticketSession && (event?.type === 'turn/end' || (event?.type === 'tool/result' && event.data?.meta?.ticket)))) schedule();
      } catch {
        logger.warn?.('Weixin ticket replies: could not process a session event');
      }
    }, { global: true });
    const unsubscribeSummary = ctx.on('bots/weixin-summary-ready', schedule, { global: true });
    const timer = setInterval(schedule, 60_000);
    timer.unref?.();
    logger.info?.('Weixin ticket replies ready');
    schedule();
    return () => {
      stopped = true;
      lifecycle.abort();
      clearInterval(timer);
      if (typeof unsubscribe === 'function') unsubscribe();
      if (typeof unsubscribeSummary === 'function') unsubscribeSummary();
      if (running) return running.finally(() => ledger.close());
      ledger.close();
    };
  }, 'weixin-ticket-replies');
}
