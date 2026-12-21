import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { rustCall } from './rust-core.mjs';

const unavailable = '这条审批已处理、已过期，或不属于当前微信账号。';

export const ticketApprovalCommand = text => rustCall('im.approvalCommand', { text });
export const ticketApprovalText = (payload, toolCall) => rustCall('im.approvalText', { payload, toolCall });
export const ticketApprovalSource = (tickets, sessionId) => rustCall('im.approvalSource', { tickets, sessionId });

function bindingRequest({ ticketId, sessionId, boundAt, scope }) {
  return { ticketId, sessionId, boundAt, scope };
}

export function createTicketApprovals({
  getBinding, currentOwner, send, signal, now = Date.now,
  bindingWaitMs = 8_000, decisionTtlMs = 15 * 60_000,
}) {
  const pending = new Map();

  function retire(entry) {
    if (pending.get(entry.code) !== entry) return;
    pending.delete(entry.code);
    clearTimeout(entry.timer);
    entry.signal.removeEventListener('abort', entry.cancel);
  }

  async function waitForBinding(request, lifetime) {
    const deadline = performance.now() + bindingWaitMs;
    do {
      lifetime.throwIfAborted();
      const binding = getBinding(request.ticketId);
      if (binding) return rustCall('im.approvalBinding', { binding, request: bindingRequest(request) }) ? binding : null;
      if (performance.now() >= deadline) return null;
      await delay(100, undefined, { signal: lifetime });
    } while (true);
  }

  async function offer(request) {
    const { text, validate, settle, withdraw } = request;
    if (typeof settle !== 'function' || !rustCall('im.approvalOffer', { scope: request.scope, text })) return false;
    const lifetime = AbortSignal.any([signal, request.signal].filter(Boolean));
    let entry;
    try {
      const binding = await waitForBinding(request, lifetime);
      if (!binding || lifetime.aborted) return false;
      const owner = currentOwner(binding.botId);
      if (!rustCall('im.owner', { owner: typeof owner?.then === 'function' ? await owner : owner, expected: binding.toUserId })) return false;
      const currentTask = validate ? validate() : true;
      if (!(typeof currentTask?.then === 'function' ? await currentTask : currentTask) || lifetime.aborted) return false;
      let code;
      do code = '#A' + randomBytes(8).toString('hex'); while (pending.has(code));
      entry = { code, binding, request, signal: lifetime, presented: false, expiresAt: Infinity, cancel: null, timer: null };
      entry.cancel = () => retire(entry);
      pending.set(code, entry);
      lifetime.addEventListener('abort', entry.cancel, { once: true });
      const result = await send(binding.botId, binding.toUserId,
        `${text}\n\n请直接回复「批准 ${code}」或「拒绝 ${code}」。此编号仅对本次操作有效。`);
      if (lifetime.aborted || result?.sent !== true) {
        retire(entry);
        return false;
      }
      entry.presented = true;
      entry.expiresAt = now() + decisionTtlMs;
      entry.timer = setTimeout(() => {
        retire(entry);
        void Promise.resolve().then(() => withdraw?.()).catch(() => {});
      }, decisionTtlMs);
      entry.timer.unref?.();
      return true;
    } catch {
      if (entry) retire(entry);
      return false;
    }
  }

  async function answer({ botId, sender, text }) {
    const decision = ticketApprovalCommand(text);
    if (!decision) return null;
    const entry = pending.get(decision.code);
    if (!entry) return unavailable;
    const snapshot = binding => ({
      botId, sender, binding, presented: entry.presented,
      aborted: entry.signal.aborted, now: now(), expiresAt: entry.expiresAt,
    });
    if (!rustCall('im.approvalLive', snapshot(entry.binding))) return unavailable;
    try {
      const owner = currentOwner(botId);
      if (!rustCall('im.owner', { owner: typeof owner?.then === 'function' ? await owner : owner, expected: sender })) return unavailable;
      const currentTask = entry.request.validate ? entry.request.validate() : true;
      const valid = typeof currentTask?.then === 'function' ? await currentTask : currentTask;
      if (pending.get(entry.code) !== entry || !rustCall('im.approvalCommit', {
        ...snapshot(getBinding(entry.request.ticketId)), valid: Boolean(valid), request: bindingRequest(entry.request),
      })) return unavailable;
      // Reserve the one decision before invoking the native approval owner.
      retire(entry);
      if (!await entry.request.settle(decision.outcome)) return unavailable;
      return decision.outcome === 'allowed-once' ? '已批准，仅对本次操作有效。' : '已拒绝此次操作。';
    } catch {
      return unavailable;
    }
  }

  return { offer, answer };
}
