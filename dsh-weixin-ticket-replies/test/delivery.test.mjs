import { imHostModule } from './candidate.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const { createDelivery, readBotReports } = await import(imHostModule('delivery.mjs'));
const { openLedger } = await import(imHostModule('ledger.mjs'));

const binding = { ticketId: 'root-a', sessionId: 'main:%', botId: 'weixin-a', toUserId: 'owner-a', boundAt: 1_000 };
const ticket = {
  id: 'root-a', botId: 'worker-a', createdAt: 1_000, requester: { kind: 'session', botId: 'main-bot', sessionId: 'main:%' },
  origin: { threadKey: 'panel:main%3A%25' }, reports: [{ status: 'done', text: 'Confirmed result', at: 2_000 }],
  ended: { by: 'worker', outcome: 'done', at: 2_000 },
};
const message = {
  id: 'reply-a', ticket: 'root-a', kind: 'reply', status: 'done', chat: 'main-bot', from: 'worker-a', to: 'user',
  thread: 'panel:main%3A%25', text: 'Confirmed result', at: 2_001,
};

function setup(t, overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), 'weixin-delivery-'));
  const ledger = openLedger(join(base, 'ledger'));
  t.after(() => { ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const calls = [];
  const delivery = createDelivery({
    ledger,
    readMessages: () => [message],
    readTickets: () => [ticket],
    currentOwner: () => 'owner-a',
    send: async (...args) => { calls.push(args); return { sent: true }; },
    ...overrides,
  });
  return { base, ledger, delivery, calls };
}

test('a committed root result is sent once to its originally bound Weixin recipient', async (t) => {
  const { ledger, delivery, calls } = setup(t);
  ledger.bindTicket(binding);
  await Promise.all([delivery.reconcile(), delivery.reconcile()]);
  await delivery.reconcile();
  assert.deepEqual(calls, [['weixin-a', 'owner-a', 'Confirmed result']]);
  assert.equal(ledger.getDelivery('reply-a').state, 'sent');
});

test('an existing unbound root result is ineligible at first startup', async (t) => {
  const { ledger, delivery, calls } = setup(t);
  await delivery.reconcile();
  assert.deepEqual(calls, []);
  assert.equal(ledger.getDelivery('reply-a'), null);
});

test('an offline or changed owner never claims a pending entry or reroutes it', async (t) => {
  let owner = null;
  const { ledger, delivery, calls } = setup(t, { currentOwner: () => owner });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a').state, 'pending');
  owner = 'unrelated-user';
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a').state, 'pending');
  assert.deepEqual(calls, []);
  owner = 'owner-a';
  await delivery.reconcile();
  assert.deepEqual(calls, [['weixin-a', 'owner-a', 'Confirmed result']]);
});

test('a provider failure after claim is uncertain and scans never send again', async (t) => {
  let externalCalls = 0;
  const { ledger, delivery } = setup(t, { send: () => { externalCalls += 1; throw new Error('provider reply unknown'); } });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a').state, 'uncertain');
  assert.equal(externalCalls, 1);
});

test('a definite preflight refusal returns the claim to pending for a later scan', async (t) => {
  let calls = 0;
  const { ledger, delivery } = setup(t, { send: () => {
    if (++calls === 1) throw Object.assign(new Error('Weixin stopped before dispatch'), { code: 'ticket-route-unavailable' });
    return { sent: true };
  } });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a').state, 'pending');
  assert.equal(calls, 1);
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a').state, 'sent');
  assert.equal(calls, 2);
});

test('a reused log ID cannot send another ticket’s report to the pending entry’s recipient', async (t) => {
  const otherTicket = { ...ticket, id: 'root-b' };
  const otherMessage = { ...message, ticket: 'root-b' };
  const { ledger, delivery, calls } = setup(t, {
    readTickets: () => [otherTicket], readMessages: () => [otherMessage], currentOwner: () => 'owner-b',
  });
  ledger.bindTicket(binding);
  ledger.bindTicket({ ...binding, ticketId: 'root-b', botId: 'weixin-b', toUserId: 'owner-b' });
  ledger.recordDone({ ticketId: 'root-a', messageId: message.id, reportedAt: message.at });
  await delivery.reconcile();
  assert.deepEqual(calls, []);
  assert.equal(ledger.getDelivery('reply-a').state, 'pending');
  assert.equal(ledger.getDelivery('reply-a').ticketId, 'root-a');
});

test('only the exact report visible to the bound main bot can be queued', async (t) => {
  const invalidMessages = [
    { ...message, via: 'weixin' }, { ...message, patch: true }, { ...message, hidden: true },
    { ...message, movedTo: 'another-topic' }, { ...message, notSent: true }, { ...message, chat: 'another-bot' },
    { ...message, from: 'another-worker' }, { ...message, kind: 'dm' }, { ...message, to: 'another-user' },
    { ...message, status: 'question' }, { ...message, thread: 'panel:another-session' }, { ...message, text: 'Altered result' },
    { ...message, at: 1_999 },
  ];
  const invalidTickets = [
    { ...ticket, parentId: 'other' }, { ...ticket, requester: { ...ticket.requester, ticketId: 'other' } },
    { ...ticket, requester: { ...ticket.requester, sessionId: 'other-session' } }, { ...ticket, relay: true },
    { ...ticket, showIn: 'panel:other-session' }, { ...ticket, origin: { ...ticket.origin, via: 'weixin' } },
    { ...ticket, reports: [] }, { ...ticket, reports: [{ at: 2_000, text: message.text, status: 'question' }] },
    { ...ticket, ended: undefined }, { ...ticket, ended: { ...ticket.ended, by: 'user' } },
    { ...ticket, ended: { ...ticket.ended, outcome: 'stopped' } }, { ...ticket, ended: { ...ticket.ended, at: 2_001 } },
  ];
  let messages = invalidMessages;
  let tickets = [ticket];
  const { ledger, delivery, calls } = setup(t, { readMessages: () => messages, readTickets: () => tickets });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  messages = [message];
  for (const invalid of invalidTickets) {
    tickets = [invalid];
    await delivery.reconcile();
  }
  assert.equal(ledger.getDelivery('reply-a'), null);
  assert.deepEqual(calls, []);
});

test('a displayed intermediate done is never sent while a root remains open or after the final done', async (t) => {
  let shown = [message];
  let stored = [{ ...ticket, ended: undefined }];
  const messages = [message, { ...message, id: 'alias-a', at: 2_002 }, { ...message, id: 'reply-b', text: 'Second result', at: 3_000 }];
  const closed = { ...ticket, ended: { ...ticket.ended, at: 2_995 }, reports: [...ticket.reports, { at: 2_995, status: 'done', text: 'Second result' }] };
  const { ledger, delivery, calls } = setup(t, { readMessages: () => shown, readTickets: () => stored });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  assert.deepEqual(calls, []);
  assert.equal(ledger.getDelivery('reply-a'), null);
  shown = messages;
  stored = [closed];
  await delivery.reconcile();
  await delivery.reconcile();
  assert.deepEqual(calls.map((call) => call[2]), ['Second result']);
  assert.equal(ledger.getDelivery('reply-a'), null);
  assert.equal(ledger.getDelivery('alias-a'), null);
});

test('a report already sent stays deduplicated after its first visible row is hidden', async (t) => {
  let messages = [message];
  const { ledger, delivery, calls } = setup(t, { readMessages: () => messages });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  messages = [{ ...message, hidden: true }, { ...message, id: 'alias-a', at: 2_002 }];
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a').state, 'sent');
  assert.equal(ledger.getDelivery('alias-a'), null);
  assert.equal(calls.length, 1);
});

test('only the last done report is chosen when two reports share the worker closing timestamp', async (t) => {
  const second = 'Latest report';
  const messages = [message, { ...message, id: 'reply-b', at: 2_002, text: second }];
  const tickets = [{ ...ticket, reports: [...ticket.reports, { ...ticket.reports[0], text: second }] }];
  const { ledger, delivery, calls } = setup(t, { readMessages: () => messages, readTickets: () => tickets });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a'), null);
  assert.equal(ledger.getDelivery('reply-b').state, 'sent');
  assert.deepEqual(calls.map((call) => call[2]), [second]);
});

test('the literal NO_REPLY is never an external report body', async (t) => {
  const { ledger, delivery, calls } = setup(t, {
    readMessages: () => [{ ...message, text: 'NO_REPLY' }],
    readTickets: () => [{ ...ticket, reports: [{ ...ticket.reports[0], text: 'NO_REPLY' }] }],
  });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a'), null);
  assert.deepEqual(calls, []);
});

test('the exact Bots preview confirms a long report while Weixin receives its full authoritative text', async (t) => {
  const body = `${'a'.repeat(7_999)}😀剩余内容\n第二行`;
  const preview = body.slice(0, 8_000);
  let shown = [{ ...message, text: preview.slice(0, -1) }];
  const { ledger, delivery, calls } = setup(t, {
    readMessages: () => shown,
    readTickets: () => [{ ...ticket, reports: [{ ...ticket.reports[0], text: ` ${body} \n` }] }],
  });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  assert.deepEqual(calls, []);
  shown = [{ ...message, text: preview }];
  await delivery.reconcile();
  assert.equal(ledger.getDelivery('reply-a').state, 'sent');
  assert.deepEqual(calls, [['weixin-a', 'owner-a', body]]);
});

test('deactivation settles the current provider send and starts no later send', async (t) => {
  const abort = new AbortController();
  const enteredSend = Promise.withResolvers();
  const completeSend = Promise.withResolvers();
  const calls = [];
  const second = { ...message, id: 'reply-b', ticket: 'root-b', text: 'Second result', at: 3_000 };
  const ticketB = { ...ticket, id: 'root-b', ended: { ...ticket.ended, at: 2_999 }, reports: [{ at: 2_999, status: 'done', text: second.text }] };
  const { ledger, delivery } = setup(t, {
    signal: abort.signal,
    readMessages: () => [message, second],
    readTickets: () => [ticket, ticketB],
    send: async (_botId, _toUserId, body) => {
      calls.push(body);
      enteredSend.resolve();
      return completeSend.promise;
    },
  });
  ledger.bindTicket(binding);
  ledger.bindTicket({ ...binding, ticketId: 'root-b' });
  const pending = delivery.reconcile();
  await enteredSend.promise;
  abort.abort();
  completeSend.resolve({ sent: true });
  await pending;
  await delivery.reconcile();
  assert.deepEqual(calls, ['Confirmed result']);
  assert.equal(ledger.getDelivery('reply-a').state, 'sent');
  assert.equal(ledger.getDelivery('reply-b').state, 'pending');
});

test('deactivation while owner verification is running leaves the report unclaimed', async (t) => {
  const abort = new AbortController();
  const enteredOwnerCheck = Promise.withResolvers();
  const verifiedOwner = Promise.withResolvers();
  const { ledger, delivery, calls } = setup(t, {
    signal: abort.signal,
    currentOwner: () => {
      enteredOwnerCheck.resolve();
      return verifiedOwner.promise;
    },
  });
  ledger.bindTicket(binding);
  const running = delivery.reconcile();
  await enteredOwnerCheck.promise;
  abort.abort();
  verifiedOwner.resolve('owner-a');
  await running;
  assert.deepEqual(calls, []);
  assert.equal(ledger.getDelivery('reply-a').state, 'pending');
});

test('log reader excludes subsequent patches and uncommitted trailing JSON', async (t) => {
  const { base } = setup(t);
  const shown = { ...message, id: 'shown-a' };
  writeFileSync(join(base, 'messages.jsonl'), [
    JSON.stringify(message), JSON.stringify({ id: 'reply-a', patch: true, hidden: true }), JSON.stringify(shown),
    JSON.stringify({ ...message, id: 'incomplete-a' }),
  ].join('\n'));
  writeFileSync(join(base, 'tickets.json'), JSON.stringify({ version: 1, tickets: [ticket], threads: [] }));
  const readers = readBotReports(base);
  assert.deepEqual(await readers.readMessages(), [shown]);
  assert.deepEqual(await readers.readTickets(), [ticket]);
});

const dispatched = { ...binding, rpcIds: ['rpc-a', 'rpc-b'], assignee: '办公室主任' };

test('the dispatch receipt names the verified recipient and precedes a fast final result once', async t => {
  const { ledger, delivery, calls } = setup(t);
  ledger.bindTicket(dispatched);
  assert.equal(ledger.hasDispatch('main:%', 'rpc-a', 'weixin-a', 'owner-a'), true);
  assert.deepEqual(ledger.dispatchRecipients('main:%', 'rpc-b', 'weixin-a', 'owner-a'), ['办公室主任']);
  for (const args of [
    ['wrong', 'rpc-a', 'weixin-a', 'owner-a'], ['main:%', 'rpc-c', 'weixin-a', 'owner-a'],
    ['main:%', 'rpc-a', 'other', 'owner-a'], ['main:%', 'rpc-a', 'weixin-a', 'other'],
  ]) {
    assert.equal(ledger.hasDispatch(...args), false);
    assert.deepEqual(ledger.dispatchRecipients(...args), []);
  }
  await Promise.all([delivery.reconcile(), delivery.reconcile()]);
  await delivery.reconcile();
  assert.equal(calls.length, 2);
  assert.match(calls[0][2], /^已交给办公室主任/);
  assert.equal(calls[1][2], 'Confirmed result');
});

test('a pending receipt retries before the result and an uncertain receipt never swallows that result', async t => {
  const calls = [];
  const { ledger, delivery } = setup(t, {
    send(_bot, _user, body) {
      calls.push(body);
      if (calls.length === 1) throw Object.assign(new Error('offline'), {code: 'ticket-route-unavailable'});
      if (calls.length === 2) throw Error('unknown outcome');
      return {sent: true};
    },
  });
  ledger.bindTicket(dispatched);
  await delivery.reconcile();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /办公室主任/);
  await delivery.reconcile();
  await delivery.reconcile();
  assert.deepEqual(calls, [calls[0], calls[0], 'Confirmed result']);
});

test('historical bindings are never retroactively acknowledged', async t => {
  const { ledger, delivery, calls } = setup(t);
  ledger.bindTicket(binding);
  ledger.bindTicket({ ...binding, rpcIds: ['new-rpc'], assignee: 'new official' });
  assert.equal(ledger.hasDispatch(binding.sessionId, 'new-rpc', binding.botId, binding.toUserId), false);
  await delivery.reconcile();
  assert.deepEqual(calls.map(c => c[2]), ['Confirmed result']);
});

for (const status of ['question', 'blocked']) {
  test('a pending ' + status + ' reaches its owner once, followed by the final result', async t => {
    const text = '请确认选择哪一项？';
    let active = { ...ticket, reports: [{ status, at: 1650, text }], ended: undefined };
    const question = { ...message, id: 'question-a', at: 1650, status, text };
    const { ledger, delivery, calls } = setup(t, {
      readTickets: () => [active], readMessages: () => [question, message],
    });
    ledger.bindTicket(dispatched);
    await delivery.reconcile();
    await delivery.reconcile();
    active = ticket;
    await delivery.reconcile();
    assert.deepEqual(calls.map(c => c[2]), [calls[0][2], text, message.text]);
  });
}

test('a newer human answer supersedes a question before reconnect', async t => {
  const { ledger, delivery, calls } = setup(t, {
    readTickets: () => [{ ...ticket, lastHumanAt: 2100, reports: [{ status: 'question', at: 2000, text: 'Question' }], ended: undefined }],
    readMessages: () => [{ ...message, status: 'question', text: 'Question' }],
  });
  ledger.bindTicket(dispatched);
  await delivery.reconcile();
  assert.equal(calls.length, 1);
});

for (const relay of [false, true]) {
  test('committed terminal failure is reported once without private data (relay ' + relay + ')', async t => {
    const { ledger, delivery, calls } = setup(t, {
      readTickets: () => [{ ...ticket, relay, reports: [], ended: { at: 2000, by: 'system', outcome: 'failed', error: 'private test marker' } }],
      readMessages: () => [],
    });
    ledger.bindTicket(dispatched);
    await delivery.reconcile();
    await delivery.reconcile();
    assert.equal(calls.length, 2);
    assert.match(calls[1][2], /办公室主任处理失败/);
    assert.doesNotMatch(calls[1][2], /private test marker/);
  });
}

test('a verified worker done containing only a control marker closes with a human-readable outcome', async t => {
  const { ledger, delivery, calls } = setup(t, {
    readTickets: () => [{ ...ticket, reports: [{...ticket.reports[0], text: 'NO_REPLY'}] }],
    readMessages: () => [{ ...message, text: 'NO_REPLY' }],
  });
  ledger.bindTicket(dispatched);
  await delivery.reconcile();
  await delivery.reconcile();
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1][2], /NO_REPLY/);
  assert.match(calls[1][2], /最终结果/);
});

test('two departments assigned from the same RPC retain their own receipts', async t => {
  const { ledger, delivery, calls } = setup(t);
  ledger.bindTicket(dispatched);
  ledger.bindTicket({ ...dispatched, assignee: '研发经理', ticketId: 'root-b' });
  await delivery.reconcile();
  assert.deepEqual(new Set(ledger.dispatchRecipients('main:%', 'rpc-a', 'weixin-a', 'owner-a')), new Set(['办公室主任', '研发经理']));
  assert.equal(calls.length, 3);
  assert.match(calls[0][2], /办公室主任/);
  assert.match(calls[1][2], /研发经理/);
  assert.equal(calls[2][2], message.text);
});

for (const change of ['answered', 'hidden', 'withdrawn', 'edited']) {
  test('a report ' + change + ' during the owner lookup is not claimed', async t => {
    let row = { ...message }, task = { ...ticket };
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    let owners = 0;
    if (change === 'answered') {
      row.status = 'question';
      task = { ...task, ended: undefined, reports: [{ ...ticket.reports[0], status: 'question' }] };
    }
    const { ledger, delivery, calls } = setup(t, {
      readMessages: () => row ? [row] : [], readTickets: () => [task],
      async currentOwner() {
        if (++owners === 2) { waiting.resolve(); await release.promise; }
        return binding.toUserId;
      },
    });
    ledger.bindTicket(dispatched);
    const run = delivery.reconcile();
    await waiting.promise;
    if (change === 'answered') task = { ...task, lastHumanAt: row.at + 1 };
    if (change === 'hidden') row = { ...row, hidden: true };
    if (change === 'withdrawn') row = null;
    if (change === 'edited') {
      row = { ...row, text: 'replacement' };
      task = { ...task, reports: [{ ...ticket.reports[0], text: row.text }] };
    }
    release.resolve();
    await run;
    assert.equal(calls.length, 1);
    assert.equal(ledger.getDelivery(message.id).state, 'pending');
  });
}

test('a manager summary is rechecked against every source after a delayed owner lookup', async t => {
  let tasks = [ticket, { ...ticket, id: 'root-b' }].map(task => ({ ...task, relay: true }));
  const evidence = { sessionId: binding.sessionId, reports: tasks.map(task =>
    ({ ticketId: task.id, index: 0, at: task.reports[0].at })) };
  const summary = { ...message, ticket: undefined, from: message.chat, text: 'manager summary',
    weixinSummary: evidence, weixinSummaryPending: { ...evidence, start: 8 } };
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  let owners = 0;
  const { ledger, delivery, calls } = setup(t, {
    readMessages: () => [summary], readTickets: ids => tasks.filter(t => ids.has(t.id)),
    async currentOwner() {
      if (++owners === 3) { waiting.resolve(); await release.promise; }
      return binding.toUserId;
    },
  });
  for (const task of tasks) ledger.bindTicket({ ...dispatched, ticketId: task.id });
  const run = delivery.reconcile();
  await waiting.promise;
  tasks = [tasks[0], { ...tasks[1], reports: [{ ...ticket.reports[0], text: 'changed source' }] }];
  release.resolve();
  await run;
  assert.equal(calls.length, 2);
  assert.equal(ledger.getDelivery(summary.id).state, 'pending');
});

for (const status of ['question', 'blocked']) {
  for (const change of ['owner reply', 'new report', 'stage change']) {
    test('a summarized ' + status + ' stays ineligible after ' + change + ' on later reconciliations', async t => {
      const report = { status, text: 'need input', at: 2000 };
      let task = { ...ticket, relay: true, ended: undefined, reports: [report] };
      const evidence = { sessionId: binding.sessionId, reports: [{ ticketId: ticket.id, index: 0, at: report.at }] };
      const summary = { ...message, ticket: undefined, from: message.chat, text: 'manager summary',
        weixinSummary: evidence, weixinSummaryPending: { ...evidence, start: 8 } };
      let owners = 0;
      const { ledger, delivery, calls } = setup(t, {
        readMessages: () => [summary], readTickets: () => [task],
        async currentOwner() {
          if (++owners === 2) {
            if (change === 'owner reply') task = { ...task, lastHumanAt: 2100 };
            if (change === 'new report') task = { ...task, reports: [report, { ...report, at: 2100 }] };
            if (change === 'stage change') task = { ...task, deliveryStage: 'working' };
          }
          return binding.toUserId;
        },
      });
      ledger.bindTicket(dispatched);
      await delivery.reconcile();
      assert.equal(ledger.getDelivery(summary.id).state, 'pending');
      await delivery.reconcile();
      assert.equal(calls.length, 1); // Only the dispatch receipt.
      assert.equal(owners, 2);
    });
  }
}

test('the file reader preserves a split surrogate and the verifier rejects a substituted preview', async t => {
  const text = 'a'.repeat(7999) + '😀正文';
  const preview = text.slice(0, 8000);
  let current = { ...message, text: preview.toWellFormed() };
  const { ledger, delivery, calls, base } = setup(t, {
    readMessages: () => [current],
    readTickets: () => [{ ...ticket, reports: [{ ...ticket.reports[0], text }] }],
  });
  ledger.bindTicket(binding);
  await delivery.reconcile();
  assert.equal(calls.length, 0);
  const row = { ...message, text: preview };
  writeFileSync(join(base, 'messages.jsonl'), JSON.stringify(row) + '\n');
  [current] = await readBotReports(base).readMessages();
  assert.deepEqual(current, row);
  await delivery.reconcile();
  assert.deepEqual(calls, [['weixin-a', 'owner-a', text]]);
});
