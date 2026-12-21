import { imHostModule } from './candidate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const { captureTickets } = await import(imHostModule('capture.mjs'));

const owner = { channel: 'weixin', sender: 'viewer', botId: 'wx', isOwner: true, sessionId: 'session-atlas', rpcId: 'wx-rpc' };
function harness(overrides = {}) {
  const bindings = [];
  const session = { id: overrides.session ?? owner.sessionId };
  const admitted = new Map();
  const capture = captureTickets({
    describeInputOrigin: (id, rpc) => rpc === owner.rpcId && id === session.id ? { ...owner, ...overrides.origin } : null,
    admitInput: (origin, messageId, hash) => {
      const key = [origin.sessionId,origin.rpcId,messageId].join('|');
      if (!admitted.has(key)) admitted.set(key, {hash, origin});
    },
    admittedOrigin: (id,rpc,messageId,hash) => {
      const entry = admitted.get([id,rpc,messageId].join('|'));
      return entry?.hash === hash ? entry.origin : null;
    },
    bindTicket: item => { bindings.push(item); return true; },
  });
  const event = (type, data, time = 100) => capture(session, { type, time, data });
  const start = () => event('turn/start', { turn: 7 });
  const input = (rpcId, text) => ({ id: 'msg', source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] });
  const enqueue = (text = 'example', removedCount = 0) => event('agent/inbox/spliced', {
    removedCount, inserted: [input(owner.rpcId, text)],
  });
  enqueue();
  const human = (rpcId = owner.rpcId, text = 'example') => event('user/message', input(rpcId, text));
  const call = (args = { to: '@office', text: 'example' }) => event('tool/call', { turn: 7, name: 'bot_send_message', callId: 'call', arguments: JSON.stringify(args) }, 110);
  function result(ticketChanges = {}) {
    return event('tool/result', { turn: 7, message: { isError: false, toolCallId: 'call' }, meta: {
      from: { id: 'fixture-dispatcher' }, to: { id: 'office', name: '办公室主任' }, ticket: {
        id: 't-root', botId: 'office', requester: { kind: 'bot', botId: 'fixture-dispatcher' }, createdAt: 111, ...ticketChanges,
      },
    } }, 112);
  }
  return { event, start, human, call, result, enqueue, bindings };
}

test('an authenticated owner input binds a new root when the matching creation returns', () => {
  const h = harness();
  h.start();
  h.event('user/message', { id: 'bots:shown:older:0:123', source: { kind: 'agent-message', form: 'relay' } });
  h.human();
  for (const kind of ['runtime-context','skill-catalog','time-context']) h.event('user/message', { source: { kind } });
  h.event('user/message', { source: { kind: 'model-selection', form: 'notice' } });
  h.event('user/message', { source: { kind: 'skill-invocation', form: 'instructions', name: 'role-skill' } });
  h.call();
  assert.equal(h.result(), true);
  assert.deepEqual(h.bindings, [{ ticketId:'t-root',sessionId:'session-atlas',botId:'wx',toUserId:'viewer',boundAt:111, rpcIds:['wx-rpc'], assignee:'办公室主任' }]);
  assert.equal(h.result(), false);
});

test('another source, another turn, unknown tool results and existing tickets cannot inherit the owner', () => {
  for (const change of [
    h => h.human('desktop'),
    h => h.event('user/message', { source: { kind: 'model-selection', form: 'unrecognized' } }),
    h => h.event('user/message', { source: { kind: 'skill-invocation', form: 'unrecognized' } }),
    h => h.event('user/message', { source: { kind: 'schedule' } }),
    h => h.event('user/message', { id: 'bots:followup:panel:other', source: { kind: 'agent-message', form: 'relay' } }),
    h => h.event('user/message', { id: 'unrelated', source: { kind: 'agent-message', form: 'relay' } }),
    h => h.event('turn/end', { turn: 7 }),
    h => h.event('turn/start', { turn: 8 }),
  ]) {
    const h = harness(); h.start(); h.human(); h.call(); change(h); assert.equal(h.result(),false);
  }
  for (const overrides of [{ session:'ticket-child' },{ origin:{ isOwner:false } },{ origin:{ channel:'other' } },{ origin:{ sessionId:'different' } }]) {
    const h=harness(overrides); h.start(); h.human(); h.call(); assert.equal(h.result(),false);
  }
  for (const args of [{ to:'@office',ticket:'old' },{ to:'@office',thread:'other' },{ status:'done' }]) {
    const h=harness(); h.start(); h.human(); h.call(args); assert.equal(h.result(),false);
  }
  for (const delta of [{ createdAt:104 },{ botId:'wrong' },{ requester:{kind:'user'} },{ via:'other' }]) {
    const h=harness(); h.start(); h.human(); h.call(); assert.equal(h.result(delta),false);
  }
});

test('desktop replacement preserves RPC and message IDs but loses the WeChat provenance', () => {
  const h = harness();
  h.enqueue('desktop replacement', 1);
  h.start();
  h.human(owner.rpcId, 'desktop replacement');
  h.call();
  assert.equal(h.result(), false);
});

test('an explicit dispatch to the current main panel retains its verified source', () => {
  for (const thread of ['panel', 'thread/panel:session-atlas']) {
    const h = harness();
    h.start(); h.human(); h.call({ to:'@office', thread });
    assert.equal(h.result(), true);
  }
});

test('attachment origins bind the authenticated sender to the admitted message, before or after capture', async () => {
  const {createMediaOrigins} = await import(imHostModule('capture.mjs'));
  const {openLedger} = await import(imHostModule('ledger.mjs'));
  const {mkdtempSync, rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(),'weixin-origin-'));
  const ledger = openLedger(dir);
  try {
    const origins = createMediaOrigins(ledger.peekOrigin);
    const capture = captureTickets({describeInputOrigin:() => owner, admitInput:ledger.admitInput,
      admittedOrigin:ledger.admittedOrigin, bindTicket:ledger.bindTicket, rememberMediaOrigin:origins.remember});
    const message = {id:'unique-id',source:{kind:'user',rpcId:owner.rpcId},content:[{type:'text',text:'fixture'}]};
    const id = owner.sessionId;
    capture({id},{type:'agent/inbox/spliced',data:{inserted:[message]}});
    const key = origins.forMessage(id,message);
    assert.match(key,/^weixin:[a-f0-9]{64}$/);
    assert.equal(origins.forMessage('different-session',message),undefined);
    assert.equal(origins.forMessage(id,{...message,id:'other'}),undefined);
    assert.equal(origins.forMessage(id,{...message,content:[{type:'text',text:'edit'}]}),undefined);
    capture({id},{type:'turn/start',data:{turn:1}});
    capture({id},{type:'user/message',data:message});
    assert.equal(origins.forMessage(id,message),key);
    assert.equal(origins.forMessage(id,{...message}),undefined);
    assert.equal(origins.forMessage(id,{...message,source:{...message.source,principal:'remote'}}),undefined);
  } finally { ledger.close(); rmSync(dir,{recursive:true,force:true}); }
});
