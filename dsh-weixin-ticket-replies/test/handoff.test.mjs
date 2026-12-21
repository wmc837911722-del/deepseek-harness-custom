import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { fixture } from './handoff-fixture.mjs';

test('an abrupt process exit between commit and tool/result recovers without session replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'abrupt-handoff-'));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { fixture } from ${JSON.stringify(new URL('./handoff-fixture.mjs', import.meta.url).href)};
    const h = await fixture({ after() {} }, { dir: process.env.DSH_HOME });
    await h.dispatch('exit');
    process.exit(77);
  `], { env: { ...process.env, DSH_HOME: dir, HOME: dir }, encoding: 'utf8', timeout: 10_000 });
  if (child.status !== 77) rmSync(dir, { recursive: true, force: true });
  assert.equal(child.status, 77, child.stderr);
  const { sent, ledger } = await fixture(t, { dir, restoreOnly: true });
  assert.equal(ledger.listBindings().length, 1);
  assert.equal(ledger.awaitingDispatches().length, 0);
  assert.deepEqual(sent, [['test-channel', 'synthetic-owner', '已交给worker处理。结果会回复到这条微信。']]);
});

for (const imFirst of [true, false]) {
  test('committed ticket survives loss of tool/result and delivers once, IM first = ' + imFirst, async t => {
    const h = await fixture(t, { imFirst });
    const { id, respond } = await h.dispatch('a');
    assert.equal(h.sent.length, 0);
    await h.restart();
    assert.equal(h.ledger.getBinding(id).sessionId, 'manager');
    assert.deepEqual(h.sent, [['test-channel', 'synthetic-owner', '已交给worker处理。结果会回复到这条微信。']]);
    respond(); respond();
    await h.restart();
    assert.equal(h.sent.length, 1);
    const task = h.api.tickets.get(id);
    h.api.tickets.addReport(id, { status: 'done', text: 'output' });
    // Flush the ticket event before publishing the delayed timeline record.
    await tick();
    assert.equal(h.sent.length, 1);
    h.api.store.log({ from: task.botId, to: 'user', chat: task.requester.botId, thread: task.origin.threadKey,
      ticket: id, status: 'done', kind: 'reply', text: 'output' });
    await tick();
    assert.equal(h.sent.at(-1)[2], 'output');
    await h.restart();
    assert.equal(h.sent.length, 2);
  });
}

test('two concurrent calls commit independently and do not duplicate on restart', async t => {
  const h = await fixture(t);
  const [a, b] = await Promise.all([h.dispatch('first'), h.dispatch('second')]);
  b.respond();
  b.respond();
  await tick();
  assert.ok(h.ledger.getBinding(b.id));
  assert.equal(h.ledger.getBinding(a.id), null);
  await h.restart();
  assert.equal(h.ledger.listBindings().length, 2);
  assert.equal(h.sent.length, 2);
});

test('rejected creation and changed root identity require review, without sending', async t => {
  const h = await fixture(t);
  const a = await h.dispatch('a');
  a.respond(true);
  const b = await h.dispatch('b');
  h.api.tickets.patch(b.id, { mediaScope: 'weixin:changed' });
  await h.restart();
  assert.equal(h.ledger.getPreparation(a.id).review, true);
  assert.equal(h.ledger.getPreparation(b.id).review, true);
  assert.deepEqual(h.ledger.listBindings(), []);
  assert.deepEqual(h.sent, []);
});

test('a different current account cannot receive the recovered receipt', async t => {
  const h = await fixture(t);
  const a = await h.dispatch('a');
  h.owner('other');
  await h.restart();
  assert.equal(h.ledger.getBinding(a.id).toUserId, 'synthetic-owner');
  assert.deepEqual(h.sent, []);
  h.owner('synthetic-owner');
  await h.check();
  assert.equal(h.sent.length, 1);
});

test('a temporarily unavailable committed snapshot can be retried without rebinding from historical tickets', async t => {
  const h = await fixture(t);
  const a = await h.dispatch('a');
  const file = h.api.tickets.file;
  renameSync(file, file + '.held');
  a.respond();
  assert.equal(h.ledger.getBinding(a.id), null);
  assert.equal(h.ledger.getPreparation(a.id).review, false);
  renameSync(file + '.held', file);
  await h.check();
  assert.ok(h.ledger.getBinding(a.id));
  assert.equal(h.sent.length, 1);
});

test('rejected writes never dispatch a worker or leave ghost subscriptions', async t => {
  const h = await fixture(t);
  const tickets = h.api.tickets;
  mkdirSync(tickets.file + '.tmp');
  assert.throws(() => tickets.create({ text: 'x', botId: 'worker', threads: ['panel:one', 'panel:two'] }, () => 'staged'),
    /persist the channel handoff/);
  assert.equal(tickets.list().length, 0);
  for (const key of ['panel:one', 'panel:two']) assert.deepEqual(tickets.thread(key).tickets, []);
});

test('versioned bridge omits patched rows, uncommitted lines and unrelated reports', async t => {
  const h = await fixture(t);
  const { id } = await h.dispatch('a');
  const snapshot = JSON.parse(readFileSync(h.api.tickets.file, 'utf8'));
  const sessionId = snapshot.tickets[0].sessionId;
  assert.equal(h.reports.approvalChain(sessionId)[0].id, id);
  const report = { id: 'm', kind: 'reply', to: 'user', text: 'fixture', ticket: id };
  const file = join(process.env.DSH_HOME, 'cache/bots/messages.jsonl');
  const rows = [report, { id: 'm', patch: true, hidden: true }, { ...report, id: 'other', ticket: 'elsewhere' },
    { ...report, id: 'visible' }, { ...report, id: 'torn' }];
  writeFileSync(file, rows.map(x => JSON.stringify(x)).join('\n'));
  assert.deepEqual(h.reports.messages(new Set([id])).map(r => r.id), ['visible']);
});

test('an unknown send outcome cannot cause an automatic resend after restart', async t => {
  const h = await fixture(t);
  const { id } = await h.dispatch('unknown');
  h.uncertain();
  await h.restart();
  assert.equal(h.sent.length, 1);
  assert.equal(h.ledger.pendingDispatches().length, 0);
  assert.ok(h.ledger.getBinding(id));
  await h.check();
  await h.restart();
  assert.equal(h.sent.length, 1);
});

test('recovery can start before service registration and without the service', async t => {
  const h = await fixture(t);
  const { id } = await h.dispatch('legacy');
  h.legacy();
  await h.restart();
  assert.ok(h.ledger.getBinding(id));
  assert.equal(h.sent.length, 1);
  await h.restart();
  assert.equal(h.sent.length, 1);
});

test('fast worker commits a recoverable panel notice before binding, independent of wake-up', async t => {
  const h = await fixture(t);
  const { id, respond } = await h.dispatch('fast');
  const task = h.api.tickets.get(id);
  assert.ok(!task.wakeRequesterOnEnd);
  await h.report(id);
  const { rowId } = task.requesterNotices[0].directPanel;
  assert.equal(h.reports.messages(new Set([id])).length, 0);
  assert.equal(h.sent.length, 0);
  respond();
  await tick();
  assert.deepEqual(h.reports.messages(new Set([id])).map(row => row.id), [rowId]);
  assert.equal(h.sent.at(-1)[2], 'worker result');
  await h.restart();
  await h.api.ticketUpkeep();
  await tick();
  assert.equal(h.sent.length, 2);
  assert.equal(h.api.tickets.get(id).requesterNotices?.length ?? 0, 0);
});

test('a changed dispatch cannot publish an unbound fast report', async t => {
  const h = await fixture(t);
  const { id } = await h.dispatch('switched');
  await h.report(id);
  h.api.tickets.patch(id, { dispatchKey: 'unrelated' });
  await h.restart();
  await h.api.ticketUpkeep();
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.reports.messages(new Set([id])), []);
  assert.ok(h.ledger.getPreparation(id).review);
});

test('failed timeline write replays a stable direct panel row once after restart', async t => {
  const h = await fixture(t);
  const { id, respond } = await h.dispatch('no-wake');
  respond();
  await tick();
  const file = join(process.env.DSH_HOME, 'cache/bots/messages.jsonl');
  renameSync(file, file + '.held');
  mkdirSync(file);
  await assert.rejects(h.report(id), /EISDIR/);
  const task = h.api.tickets.get(id);
  const { rowId } = task.requesterNotices[0].directPanel;
  assert.equal(task.ended.outcome, 'done');
  rmSync(file, { recursive: true });
  renameSync(file + '.held', file);
  await h.restart();
  await h.api.ticketUpkeep();
  await tick();
  await h.restart();
  await h.api.ticketUpkeep();
  await tick();
  assert.deepEqual(h.reports.messages(new Set([id])).map(r => r.id), [rowId]);
  assert.equal(h.sent.filter(r => r[2] === 'worker result').length, 1);
});

test('process exit after report commit but before publication restores the single public row', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'abrupt-report-'));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { fixture } from ${JSON.stringify(new URL('./handoff-fixture.mjs', import.meta.url).href)};
    const h = await fixture({ after() {} }, { dir: process.env.DSH_HOME });
    const { id } = await h.dispatch('fast-exit');
    h.api.tickets.onChange(ticket => {
      if (ticket?.id === id && ticket.ended?.outcome === 'done') process.exit(78);
    });
    await h.report(id);
  `], { env: { ...process.env, DSH_HOME: dir, HOME: dir }, encoding: 'utf8', timeout: 10_000 });
  if (child.status !== 78) rmSync(dir, { recursive: true, force: true });
  assert.equal(child.status, 78, child.stderr);
  const { sent, ledger, api } = await fixture(t, { dir, restoreOnly: true });
  await api.ticketUpkeep();
  await tick();
  const [{ ticketId }] = ledger.listBindings();
  assert.equal(sent.length, 2);
  assert.equal(sent[1][2], 'worker result');
  const rows = readFileSync(join(dir, 'cache/bots/messages.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row => row.ticket === ticketId && row.kind === 'reply').length, 1);
});
