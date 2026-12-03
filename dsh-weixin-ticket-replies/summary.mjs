import { weixinAnswerText } from './reply-text.mjs';

const present = value => typeof value === 'string' && value.trim().length > 0;
const time = value => Number.isSafeInteger(value) && value > 0;
const escape = value => value.replace(/%/g, '%25').replace(/:/g, '%3A');

export function matchingSummary(row, evidence) {
  const pending = row?.weixinSummaryPending;
  return pending && Number.isSafeInteger(pending.start) && pending.start >= 0 && pending.sessionId === evidence?.sessionId &&
    pending.fullText === evidence.fullText && Array.isArray(pending.reports) && Array.isArray(evidence.reports) &&
    pending.reports.length === evidence.reports.length && pending.reports.every((r,i) =>
      r?.ticketId === evidence.reports[i]?.ticketId && r?.index === evidence.reports[i]?.index && r?.at === evidence.reports[i]?.at);
}

export function visibleSummary(row) {
  const evidence = row?.weixinSummary;
  return matchingSummary(row, evidence) && row?.kind === 'reply' && row.to === 'user' && row.from === row.chat && present(row.from) &&
    !row.via && !row.topic && !row.patch && !row.hidden && !row.notSent && !row.error && !row.movedTo &&
    !row.ticket && present(row.id) && time(row.at) && present(row.text) && row.text.trim() !== 'NO_REPLY' &&
    present(evidence?.sessionId) && row.thread === 'panel:' + escape(evidence.sessionId) &&
    Array.isArray(evidence.reports) && evidence.reports.length > 0 &&
    evidence.reports.every(r => present(r?.ticketId) && Number.isSafeInteger(r.index) && r.index >= 0 && time(r.at));
}

/** A public manager reply can combine reports from several tickets. Every
 * report must resolve back to the same set of attested Weixin submissions. */
export function summaryReports(messages, tickets, bindings, ledger) {
  const tasks = new Map(tickets.map(t => [t.id, t]));
  const routes = new Map(bindings.map(b => [b.ticketId, b]));
  const candidates = [];
  for (const message of messages.filter(visibleSummary)) {
    const { sessionId, reports, fullText } = message.weixinSummary;
    const sorted = [...reports].sort((a,b) => a.ticketId.localeCompare(b.ticketId) || a.index - b.index);
    const binding = routes.get(sorted[0].ticketId);
    if (!binding || binding.sessionId !== sessionId) continue;
    const rpcIds = new Set(ledger.dispatchRpcs(binding.ticketId));
    if (!rpcIds.size || ![...rpcIds].every(present)) continue;
    const sameRequest = sorted.every(({ticketId, index, at}) => {
      const task = tasks.get(ticketId), route = routes.get(ticketId);
      if (!task || !route || at < route.boundAt || at > message.at) return false;
      const report = task.reports?.[index];
      const rpcs = ledger.dispatchRpcs(ticketId);
      return task.relay === true && !task.parentId && task.requester?.kind === 'session' && !task.requester.ticketId &&
        task.requester.sessionId === sessionId && task.requester.botId === message.from && !task.origin?.via &&
        task.origin?.threadKey === message.thread && (!task.showIn || task.showIn === message.thread) &&
        task.createdAt === route.boundAt && route.sessionId === sessionId &&
        route.botId === binding.botId && route.toUserId === binding.toUserId &&
        rpcs.length === rpcIds.size && rpcs.every(id => rpcIds.has(id)) && report?.at === at &&
        ['done','blocked','question'].includes(report.status);
    });
    if (!sameRequest) continue;
    if (fullText !== undefined && (!present(fullText) || fullText.length <= 8000 || fullText.slice(0,8000) !== message.text)) continue;
    const text = weixinAnswerText(fullText ?? message.text);
    if (!text) continue;
    const reportKey = 'summary:' + JSON.stringify(sorted.map(r => [r.ticketId, r.index, r.at]));
    candidates.push({ binding, message: { ...message, ticket: binding.ticketId }, reportKey, text });
  }
  return candidates;
}
