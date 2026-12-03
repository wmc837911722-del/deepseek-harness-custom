import assert from 'node:assert/strict';

export async function checkManagerSummary({ api, freshApi, services, tools, ledger, agent, boss, worker, emit, sends, until }) {
  const sid = boss.sessionId;
  const home = { id: sid };
  let seq = 0;
  const journal = [];
  const event = async (type, data) => {
    const entry = { type, data, seq: seq++, time: Date.now() };
    journal.push(entry);
    await emit('session/event', home, entry);
  };
  const summary = async (reports, text, other, explicit = false, priorText = '') => {
    await event('turn/start', { turn: seq + 1 });
    for (const row of reports) await event('user/message', row);
    if (other) await event('user/message', other);
    await event('user/message', { source: { kind: 'model-selection', form: 'notice' }, content: [] });
    if (priorText) await event('assistant/message', { message: { content: [{ type: 'text', text: priorText }] } });
    if (explicit) {
      const id = reports[0].id.split(':')[2];
      await tools.get('bot_reply').execute({ ticket: id, text }, { agent: agent(sid) });
    } else {
      await event('assistant/message', { message: { content: [{ type: 'text', text }] } });
    }
    if (explicit) await event('assistant/message', { message: { content: [{ type: 'text', text: 'Tools finished' }] } });
    await event('turn/end', { reason: { kind: 'completed' } });
  };
  const delegate = async (rpc, title) => {
    const task = api.tickets.create({ botId: worker.id, text: title, relay: true,
      requester: { kind: 'session', sessionId: sid, botId: boss.id }, origin: { threadKey: 'panel:' + sid } });
    assert.ok(ledger.bindTicket({ ticketId: task.id, sessionId: sid, botId: 'fixture-bot',
      toUserId: 'fixture-owner', boundAt: task.createdAt, rpcIds: Array.isArray(rpc) ? rpc : [rpc], assignee: 'Worker' }));
    api.tickets.patch(task.id, { mediaScope: services.botMediaOrigins.forTicket(task.id), wakeRequesterOnEnd: true });
    api.tickets.start(task.id);
    await tools.get('bot_send_message').execute({ status: 'done', text: title }, { agent: agent(task.sessionId) });
    const relay = agent(sid).session.snapshotEvents().find(e => e.data.id.startsWith('bots:report:' + task.id + ':'));
    assert.ok(relay);
    assert.ok(api.tickets.flush());
    return relay.data;
  };
  const a = await delegate('same', 'private A');
  const b = await delegate('same', 'private B');
  const c = await delegate('foreign', 'private C');
  const visible = 'Manager combined A and B';
  await summary([a,b], visible, null, false, 'Intermediate reasoning');
  await until(() => sends.some(args => args[2] === visible));
  await summary([b,a], 'Duplicate after recovery');
  await summary([a,c], 'Mixed RPCs');
  await summary([a], 'Desktop joined', { id: 'user', source: { kind:'user' }, content:[{ type:'text', text:'desktop' }] });
  await summary([b], 'Spoofed notice', { ...a, source: { ...a.source, senderSessionId: 'wrong' } });
  await summary([c], 'Explicit published summary', null, true);
  await until(() => sends.some(args => args[2] === 'Explicit published summary'));
  assert.equal(sends.filter(args => args[2] === visible).length, 1);
  for (const privateText of ['private A','private B','private C','Mixed RPCs','Desktop joined','Spoofed notice','Duplicate after recovery','Intermediate reasoning','Tools finished']) {
    assert.ok(!sends.some(args => args[2] === privateText), privateText);
  }
  const g = await delegate(['r1','r2'], 'secret G');
  const h = await delegate(['r2','r1'], 'secret H');
  const subset = await delegate('r1','subset');
  await summary([g,subset], 'Partial RPC intersection');
  await summary([g,h], 'Verified RPC batch');
  await until(() => sends.some(args => args[2] === 'Verified RPC batch'));
  assert.ok(!sends.some(args => args[2] === 'Partial RPC intersection'));

  const last = await delegate('restart', 'restart private');
  const patch = api.store.patchMessage;
  try {
    api.store.patchMessage = (id, update, ...rest) => {
      if (update.weixinSummary) throw new Error('synthetic completion write interruption');
      return patch(id, update, ...rest);
    };
    await summary([last], 'Recovered final result', null, false, 'Old intermediate text');
  } finally { api.store.patchMessage = patch; }
  assert.ok(!sends.some(args => args[2] === 'Recovered final result'));
  services.sessionPersistence = { open: async () => ({ close() {}, read: (offset, limit) => ({ events: journal.slice(offset, offset + limit) }) }) };
  const cold = freshApi();
  await cold.startup();
  await until(() => sends.some(args => args[2] === 'Recovered final result'));
  await cold.ticketUpkeep();
  assert.equal(sends.filter(args => args[2] === 'Recovered final result').length, 1);
  assert.ok(!sends.some(args => args[2] === 'Old intermediate text'));
  delete services.sessionPersistence;
}
