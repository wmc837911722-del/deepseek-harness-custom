import { createHash } from 'node:crypto';

function digest(content) {
  const keysInOrder = (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
  return createHash('sha256').update(JSON.stringify(content, keysInOrder)).digest('hex');
}

const contextKinds = new Set(['runtime-context', 'skill-catalog', 'time-context']);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function isContext(message) {
  const source = message.source;
  // Harness serializes these native notices and resolved skill instructions as
  // user/message. Their structured origin distinguishes them from a new input.
  return contextKinds.has(source?.kind) ||
    (source?.kind === 'model-selection' && source.form === 'notice') ||
    (source?.kind === 'skill-invocation' && source.form === 'instructions') || (
    source?.kind === 'agent-message' && source.form === 'relay' &&
    /^bots:shown:/.test(message.id)
  );
}

function dispatchArgs(raw, sessionId) {
  try {
    const args = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const thread = String(args?.thread ?? '').trim().replace(/^thread\//, '');
    const ownPanel = 'panel:' + sessionId.replace(/%/g, '%25').replace(/:/g, '%3A');
    return nonempty(args?.to) && !args.status && !args.ticket &&
      (!thread || thread.toLowerCase() === 'panel' || thread === ownPanel);
  } catch {
    return false;
  }
}

// The existing return route consumes its proof once. Allow both listeners to use
// that verified message in either order without exposing channel identities.
export function createMediaOrigins(peekOrigin, getBinding) {
  const verified = new WeakMap();
  function scope(origin) {
    return nonempty(origin?.botId) && nonempty(origin?.sender)
      ? 'weixin:' + digest([origin.botId, origin.sender]) : undefined;
  }
  return {
    remember(sessionId, message, hash, origin) {
      verified.set(message, { sessionId, rpcId: message.source.rpcId, messageId: message.id, hash, scope: scope(origin) });
    },
    forTicket(id) {
      const bound = getBinding?.(id);
      return scope(bound && { botId: bound.botId, sender: bound.toUserId });
    },
    forMessage(sessionId, message) {
      const rpc = message?.source?.kind === 'user' && !message.source.principal && message.source.rpcId;
      if (!nonempty(sessionId) || !nonempty(rpc) || !nonempty(message.id) || !Array.isArray(message.content)) return;
      const hash = digest(message.content);
      const record = verified.get(message);
      if (record?.sessionId === sessionId && record.rpcId === rpc && record.messageId === message.id && record.hash === hash) return record.scope;
      return scope(peekOrigin(sessionId, rpc, message.id, hash));
    },
  };
}

export function captureTickets({ describeInputOrigin, admitInput, admittedOrigin, bindTicket, rememberMediaOrigin }) {
  const turns = new Map();
  return (session, event) => {
    const id = session?.id;
    if (!nonempty(id) || id.startsWith('ticket-') || !event) return false;
    const d = event.data ?? {};
    // The desktop queue editor preserves source.rpcId and message.id when changing content.
    // Attest the initially enqueued message before a turn can pick it up or anybody can edit it.
    if (event.type === 'agent/inbox/spliced' && !d.removedCount) {
      for (const message of d.inserted ?? []) {
        const rpc = message.source?.kind === 'user' && !message.source.principal && message.source.rpcId;
        if (!nonempty(rpc) || !nonempty(message.id) || !Array.isArray(message.content)) continue;
        const origin = describeInputOrigin(id, rpc);
        if (origin?.channel === 'weixin' && origin.isOwner === true && origin.sessionId === id &&
            origin.rpcId === rpc && nonempty(origin.botId) && nonempty(origin.sender)) {
          admitInput(origin, message.id, digest(message.content));
        }
      }
      return false;
    }
    if (event.type === 'turn/start') {
      turns.set(id, { turn: d.turn, origin: null, rpcIds: new Set(), mixed: false, calls: new Map() });
      return false;
    }
    if (event.type === 'turn/end') {
      if (turns.get(id)?.turn === d.turn) turns.delete(id);
      return false;
    }
    const state = turns.get(id);
    if (!state || state.mixed) return false;
    if (event.type === 'user/message') {
      if (isContext(d)) return false;
      const rpc = d.source?.kind === 'user' && !d.source.principal && d.source.rpcId;
      const hash = nonempty(rpc) && nonempty(d.id) && Array.isArray(d.content) && digest(d.content);
      const origin = hash && admittedOrigin(id, rpc, d.id, hash);
      if (origin) rememberMediaOrigin?.(id, d, hash, origin);
      if (!origin ||
          (state.origin && (state.origin.botId !== origin.botId || state.origin.sender !== origin.sender))) {
        state.mixed = true;
        state.calls.clear();
      } else {
        state.origin = origin;
        state.rpcIds.add(rpc);
      }
      return false;
    }
    if (!state.origin || d.turn !== state.turn || !Number.isSafeInteger(event.time)) return false;
    if (event.type === 'tool/call' && d.name === 'bot_send_message' && nonempty(d.callId) && dispatchArgs(d.arguments, id)) {
      state.calls.set(d.callId, { started: event.time, rpcIds: [...state.rpcIds] });
    }
    if (event.type !== 'tool/result') return false;
    const message = d.message;
    const call = state.calls.get(message?.toolCallId);
    if (!call) return false;
    state.calls.delete(message.toolCallId);
    const ticket = d.meta?.ticket;
    // Bots' tool presentation summarizes the requester as a bot. The durable ticket
    // stores its full requester Session and is checked again before delivery.
    if (message.isError !== false || !nonempty(ticket?.id) || ticket.requester?.kind !== 'bot' ||
        !nonempty(ticket.requester.botId) || ticket.requester.botId !== d.meta?.from?.id ||
        ticket.botId !== d.meta?.to?.id || !nonempty(ticket.botId) || ticket.via || ticket.board ||
        !Number.isSafeInteger(ticket.createdAt) || ticket.createdAt < call.started || ticket.createdAt > event.time) return false;
    return bindTicket({
      ticketId: ticket.id, sessionId: id, botId: state.origin.botId,
      toUserId: state.origin.sender, boundAt: ticket.createdAt,
      rpcIds: call.rpcIds, assignee: d.meta.to.name || d.meta.to.handle,
    });
  };
}
