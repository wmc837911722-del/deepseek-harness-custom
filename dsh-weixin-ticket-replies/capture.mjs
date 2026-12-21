import { createHash } from 'node:crypto';
import { rustCall } from './rust-core.mjs';

function digest(content) {
  const keysInOrder = (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
  return createHash('sha256').update(JSON.stringify(content, keysInOrder)).digest('hex');
}

// Hash the exact canonical JS wire representation, including integer-like
// keys, without copying image or file bytes through the policy engine.
function source(sessionId, message) {
  return rustCall('im.source', {
    sessionId, source: message?.source, messageId: message?.id, hasContent: Array.isArray(message?.content),
  });
}
function scope(origin) {
  return rustCall('im.mediaScope', { botId: origin?.botId, sender: origin?.sender }) ?? undefined;
}

// The existing return route consumes its proof once. Allow both listeners to use
// that verified message in either order without exposing channel identities.
export function createMediaOrigins(peekOrigin, getBinding) {
  const verified = new WeakMap();
  return {
    remember(sessionId, message, hash, origin) {
      verified.set(message, { sessionId, rpcId: message.source.rpcId, messageId: message.id, hash, scope: scope(origin) });
    },
    forTicket(id) {
      const bound = getBinding?.(id);
      return scope(bound && { botId: bound.botId, sender: bound.toUserId });
    },
    forMessage(sessionId, message) {
      const rpc = source(sessionId, message)?.rpc;
      if (!rpc) return;
      const hash = digest(message.content);
      const record = verified.get(message);
      if (record && rustCall('im.originProof', { record, sessionId, rpcId: rpc, messageId: message.id, hash })) return record.scope;
      return scope(peekOrigin(sessionId, rpc, message.id, hash));
    },
  };
}

export function captureTickets({ describeInputOrigin, admitInput, admittedOrigin, bindTicket, rememberMediaOrigin, handoff }) {
  const turns = new Map();
  function capture(session, event) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.startsWith('ticket-') || !event) return false;
    const { type, time, data } = event;
    const d = data ?? {};
    if (type === 'agent/inbox/spliced' && !d.removedCount) {
      for (const message of d.inserted ?? []) {
        const rpc = source(sessionId, message)?.rpc;
        if (!rpc) continue;
        const origin = describeInputOrigin(sessionId, rpc);
        if (rustCall('im.admit', { origin, sessionId, rpc })) admitInput(origin, message.id, digest(message.content));
      }
      return false;
    }
    const state = turns.get(sessionId);
    if (type !== 'turn/start' && (!state || (state.mixed && type !== 'turn/end'))) return false;
    const frame = { sessionId, state, type, time, turn: d.turn };
    if (type === 'user/message') {
      const input = source(sessionId, d);
      if (input?.context) return false;
      if (input?.rpc) {
        const hash = digest(d.content);
        frame.rpc = input.rpc;
        frame.origin = admittedOrigin(sessionId, input.rpc, d.id, hash);
        if (frame.origin) rememberMediaOrigin?.(sessionId, d, hash, frame.origin);
      }
    } else if (type === 'tool/call') {
      Object.assign(frame, { callId: d.callId, name: d.name, arguments: d.arguments });
    } else if (type === 'tool/result') {
      Object.assign(frame, { callId: d.message?.toolCallId, isError: d.message?.isError,
        ticket: d.meta?.ticket, from: d.meta?.from, to: d.meta?.to });
    } else if (type !== 'turn/start' && type !== 'turn/end') return false;
    const next = rustCall('im.capture', frame);
    if (next?.state) turns.set(sessionId, next.state);
    else turns.delete(sessionId);
    for (const id of next?.review ?? []) handoff.review(id);
    if (next?.confirm) return handoff.confirm(next.confirm);
    return next?.bind ? bindTicket(next.bind) : false;
  }
  capture.prepareDispatch = ({ callId, ticket, assignee }) => {
    const state = turns.get(ticket.requester?.sessionId);
    if (!handoff || !state) return;
    const route = rustCall('im.prepare', { state, callId, ticket, assignee });
    if (!route) return;
    const key = handoff.prepare(ticket, route);
    state.calls[callId].prepared = route;
    return key;
  };
  return capture;
}
