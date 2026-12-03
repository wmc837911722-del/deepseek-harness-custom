import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const decisionPattern = /^(批准|拒绝)[ \t]+(#A[0-9a-f]{16})$/u;
const scopePattern = /^weixin:[0-9a-f]{64}$/u;
const unavailable = '这条审批已处理、已过期，或不属于当前微信账号。';

export function ticketApprovalCommand(text) {
  const match = typeof text === 'string' && decisionPattern.exec(text.trim());
  return match ? { code: match[2], outcome: match[1] === '批准' ? 'allowed-once' : 'rejected' } : null;
}

const desktopBundle = /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/iu;
const privateChatBundle = /(?:wechat|weixin|com\.tencent\.mm)/iu;
const coordinate = value => Number.isInteger(value) && value >= 0 && value <= 20_000;

function desktopTarget({ index, x, y }) {
  if (coordinate(index) && x === undefined && y === undefined) return `界面元素 ${index}`;
  if (index === undefined && coordinate(x) && coordinate(y)) return `坐标 (${x}, ${y})`;
  return null;
}

// Render only the fields that identify the operation. Keep contents, typed
// text, shell commands, and unrecognized operations in the desktop UI.
export function ticketApprovalText(payload, toolCall) {
  if (!payload?.callId || toolCall?.callId !== payload.callId || toolCall?.name !== payload.toolName) return null;
  let args;
  try {
    args = typeof toolCall.arguments === 'string' ? JSON.parse(toolCall.arguments) : toolCall.arguments;
  } catch {
    return null;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const heading = '这项微信任务需要你确认。';
  if (payload.toolName === 'write' || payload.toolName === 'edit') {
    const path = args.file_path;
    if (typeof path !== 'string' || !path.trim() || path.length > 500 || /[\p{Cc}\p{Cf}]|#A[0-9a-f]{16}/u.test(path)) return null;
    const verb = payload.toolName === 'write' ? '写入文件' : '编辑文件';
    return `${heading}\n操作：${verb}\n路径：${path}`;
  }
  if (payload.toolName !== 'codex_desktop_use' && payload.toolName !== 'codex_desktop_screenshot') return null;
  const { app, action } = args;
  if (typeof app !== 'string' || app.length > 180 || !desktopBundle.test(app) || privateChatBundle.test(app)) return null;
  const operation = text => `${heading}\n应用：${app}\n操作：${text}`;
  if (payload.toolName === 'codex_desktop_screenshot') return operation('截取当前窗口，并把画面交给本任务的模型');
  const target = desktopTarget(args);
  switch (action) {
    case 'observe': return operation('查看当前窗口及截图');
    case 'click': return target ? operation(`点按${target}`) : null;
    case 'scroll': {
      const direction = { up:'上', down:'下', left:'左', right:'右' }[args.direction];
      return target && typeof direction === 'string' ? operation(`在${target}向${direction}滚动`) : null;
    }
    case 'drag': return [args.x, args.y, args.toX, args.toY].every(coordinate)
      ? operation(`从 (${args.x}, ${args.y}) 拖到 (${args.toX}, ${args.toY})`) : null;
    case 'key': return typeof args.key === 'string' && args.key.length <= 48 && /^[a-zA-Z0-9_]+(?:\+[a-zA-Z0-9_]+){0,4}$/.test(args.key)
      ? operation(`按键 ${args.key}`) : null;
    default: return null;
  }
}

function ownerScope(binding) {
  return 'weixin:' + createHash('sha256').update(JSON.stringify([binding.botId, binding.toUserId])).digest('hex');
}

function matchesBinding(binding, request) {
  return binding?.ticketId === request.ticketId && binding.sessionId === request.sessionId
    && binding.boundAt === request.boundAt && ownerScope(binding) === request.scope;
}

export function ticketApprovalSource(tickets, sessionId) {
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
  let ticket = byId.get(sessionId.slice('ticket-'.length));
  if (!sessionId.startsWith('ticket-') || ticket?.sessionId !== sessionId || !scopePattern.test(ticket.mediaScope ?? '')) return null;
  const current = ticket;
  const seen = new Set();
  while (ticket) {
    if (ticket.ended || ticket.archivedAt || ticket.mediaScope !== current.mediaScope || seen.has(ticket.id)) return null;
    seen.add(ticket.id);
    const requester = ticket.requester;
    if (requester?.kind !== 'session') return null;
    if (!requester.ticketId) {
      const panel = 'panel:' + requester.sessionId?.replace(/%/g, '%25').replace(/:/g, '%3A');
      const origin = ticket.origin?.threadKey;
      if (!requester.sessionId || !Number.isSafeInteger(ticket.createdAt) || ticket.parentId || ticket.origin?.via
          || (ticket.showIn && ticket.showIn !== origin)
          || !(origin === panel || origin?.startsWith(panel + ':'))) return null;
      return { ticketId: ticket.id, sessionId: requester.sessionId, boundAt: ticket.createdAt, scope: current.mediaScope };
    }
    const parent = byId.get(requester.ticketId);
    if (ticket.parentId !== requester.ticketId || !parent?.sessionId
        || parent.sessionId !== requester.sessionId || parent.botId !== requester.botId) return null;
    ticket = parent;
  }
  return null;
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
      if (binding) return matchesBinding(binding, request) ? binding : null;
      if (performance.now() >= deadline) return null;
      await delay(100, undefined, { signal: lifetime });
    } while (true);
  }

  async function offer(request) {
    const { text, validate, settle, withdraw } = request;
    if (!scopePattern.test(request.scope ?? '') || !text?.trim() || text.length > 1_800
        || typeof settle !== 'function') return false;
    const lifetime = AbortSignal.any([signal, request.signal].filter(Boolean));
    let entry;
    try {
      const binding = await waitForBinding(request, lifetime);
      if (!binding || lifetime.aborted) return false;
      const owner = currentOwner(binding.botId);
      if ((typeof owner?.then === 'function' ? await owner : owner) !== binding.toUserId) return false;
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
    if (!entry?.presented || entry.binding.botId !== botId || entry.binding.toUserId !== sender
        || entry.signal.aborted || now() >= entry.expiresAt) return unavailable;
    try {
      const owner = currentOwner(botId);
      if ((typeof owner?.then === 'function' ? await owner : owner) !== sender) return unavailable;
      const currentTask = entry.request.validate ? entry.request.validate() : true;
      if (!(typeof currentTask?.then === 'function' ? await currentTask : currentTask) || pending.get(entry.code) !== entry
          || entry.signal.aborted || now() >= entry.expiresAt
          || !matchesBinding(getBinding(entry.request.ticketId), entry.request)) return unavailable;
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
