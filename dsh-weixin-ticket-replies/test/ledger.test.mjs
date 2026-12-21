import { imHostModule } from './candidate.mjs';
import assert from 'node:assert/strict';
import { linkSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
const { openLedger } = await import(imHostModule('ledger.mjs'));

const binding = { ticketId: 'ticket-a', sessionId: 'session-a', botId: 'bot-a', toUserId: 'user-a', boundAt: 1_000 };
const report = { ticketId: 'ticket-a', messageId: 'report-a', reportedAt: 2_000 };

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'weixin-ledger-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, 'delivery');
  return { directory, open: () => openLedger(directory) };
}

test('a scan cannot backfill an unbound ticket or an old report after it is bound', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  t.after(() => ledger.close());

  assert.equal(ledger.recordDone(report), false);
  assert.equal(ledger.getBinding('ticket-a'), null);
  assert.deepEqual(ledger.listPending(), []);
  assert.equal(ledger.bindTicket(binding), true);
  assert.equal(ledger.recordDone({ ...report, reportedAt: 999 }), false);
  assert.equal(ledger.getDelivery('report-a'), null);
});

test('different scans cannot rebind a verified ticket to another conversation', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  t.after(() => ledger.close());

  assert.equal(ledger.bindTicket(binding), true);
  assert.equal(ledger.bindTicket({ ...binding, boundAt: 1_500 }), true);
  for (const field of ['sessionId', 'botId', 'toUserId']) {
    assert.equal(ledger.bindTicket({ ...binding, [field]: 'other' }), false);
  }
  assert.deepEqual(ledger.getBinding(binding.ticketId), binding);
  assert.deepEqual(ledger.listBindings(), [binding]);
  assert.equal(ledger.recordDone(report), true);
  assert.deepEqual(ledger.listPending().map(({ ticketId, sessionId, botId, toUserId, messageId }) =>
    ({ ticketId, sessionId, botId, toUserId, messageId })), [
    { ticketId: 'ticket-a', sessionId: 'session-a', botId: 'bot-a', toUserId: 'user-a', messageId: 'report-a' },
  ]);
});

test('different done reports persist while duplicate identifiers never recreate work', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  t.after(() => ledger.close());
  ledger.bindTicket(binding);
  ledger.bindTicket({ ...binding, ticketId: 'ticket-b' });

  assert.equal(ledger.recordDone(report), true);
  assert.equal(ledger.recordDone(report), false);
  assert.equal(ledger.recordDone({ ...report, ticketId: 'ticket-b' }), false);
  assert.equal(ledger.recordDone({ ...report, messageId: 'report-b', reportedAt: 2_030 }), true);
  const first = ledger.claim('report-a');
  assert.equal(ledger.markSent('report-a', first.claimToken), true);
  assert.equal(ledger.recordDone(report), false);
  assert.equal(ledger.getDelivery('report-a').state, 'sent');
  assert.deepEqual(ledger.listPending().map((row) => row.messageId), ['report-b']);
});

test('restart retains pending work and quarantines an interrupted external call', (t) => {
  const { open } = fixture(t);
  const first = open();
  first.bindTicket(binding);
  first.recordDone(report);
  first.recordDone({ ...report, messageId: 'report-b' });
  const started = first.claim('report-a');
  assert.equal(started.state, 'sending');
  assert.equal(first.markSent('report-a', 'bad-token'), false);
  assert.equal(first.getDelivery('report-a').state, 'sending');
  first.close();

  const restarted = open();
  t.after(() => restarted.close());
  assert.equal(restarted.recoverInterrupted(), 1);
  assert.equal(restarted.recoverInterrupted(), 0);
  assert.equal(restarted.getDelivery('report-a').state, 'uncertain');
  assert.equal(restarted.recordDone(report), false);
  assert.equal(restarted.claim('report-a'), null);
  assert.deepEqual(restarted.listPending().map((row) => row.messageId), ['report-b']);
  const stillUnsent = restarted.claim('report-b');
  assert.equal(restarted.markUncertain('report-b', stillUnsent.claimToken), true);
  assert.equal(restarted.claim('report-b'), null);
});

test('concurrent SQLite connections claim one report once', { timeout: 5_000 }, async (t) => {
  const { directory, open } = fixture(t);
  const ledger = open();
  t.after(() => ledger.close());
  ledger.bindTicket(binding);
  ledger.recordDone(report);

  const moduleUrl = imHostModule('ledger.mjs');
  const barrier = new SharedArrayBuffer(4);
  const signal = new Int32Array(barrier);
  let ready = 0;
  const claim = () => new Promise((resolve, reject) => {
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       import(workerData.moduleUrl).then(({ openLedger }) => {
         const ledger = openLedger(workerData.directory);
         parentPort.postMessage('ready');
         Atomics.wait(new Int32Array(workerData.barrier), 0, 0);
         parentPort.postMessage(ledger.claim('report-a'));
         ledger.close();
       }).catch((error) => { throw error; });`,
      { eval: true, workerData: { moduleUrl, directory, barrier } },
    );
    t.after(() => worker.terminate());
    worker.on('error', reject);
    worker.on('message', (message) => {
      if (message !== 'ready') {
        resolve(message);
        return;
      }
      if (++ready === 2) {
        Atomics.store(signal, 0, 1);
        Atomics.notify(signal, 0, 2);
      }
    });
  });
  const claims = (await Promise.all([claim(), claim()])).filter(Boolean);
  assert.equal(claims.length, 1);
  assert.equal(ledger.getDelivery('report-a').state, 'sending');
  assert.equal(ledger.markSent('report-a', claims[0].claimToken), true);
});

test('the database and its parent restrict permissions and exclude report contents', (t) => {
  const { directory, open } = fixture(t);
  mkdirSync(directory, { mode: 0o755 });
  const ledger = open();
  t.after(() => ledger.close());
  ledger.bindTicket(binding);
  ledger.recordDone({ ...report, text: 'never persist this fixture' });
  if (process.platform !== 'win32') assert.equal(statSync(directory).mode & 0o777, 0o700);
  const [file] = readdirSync(directory);
  const path = join(directory, file);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(Object.values(db.prepare('SELECT * FROM deliveries').get()).includes('never persist this fixture'), false);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a queued owner proof survives a restart and is consumed only with the unchanged admitted input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'weixin-queue-origin-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const origin = {sessionId:'a', rpcId:'b', botId:'wx', sender:'owner'};
  let ledger = openLedger(dir);
  ledger.admitInput(origin, 'msg', 'content-hash');
  ledger.close();
  ledger = openLedger(dir);
  assert.equal(ledger.admittedOrigin('a','b','msg','edited-hash'), null);
  assert.deepEqual(ledger.admittedOrigin('a','b','msg','content-hash'), {botId:'wx', sender:'owner'});
  assert.equal(ledger.admittedOrigin('a','b','msg','content-hash'), null);
  ledger.close();
});

test('receipt claims across restart cannot reorder or duplicate a combined result', t => {
  const { open } = fixture(t);
  const first = open();
  first.bindTicket({ ...binding, rpcIds: ['same-request'], assignee: '办公室主任' });
  first.bindTicket({ ...binding, ticketId: 'ticket-b', rpcIds: ['same-request'], assignee: '研发经理' });
  first.recordDone({ ...report, reportKey: 'summary:fixture' });
  const ackA = first.claim('dispatch:ticket-a');
  first.markSent(ackA.messageId, ackA.claimToken);
  assert.equal(first.claim(report.messageId, ['ticket-a', 'ticket-b']), null);
  const ackB = first.claim('dispatch:ticket-b');
  const other = open();
  assert.equal(other.claim(report.messageId, ['ticket-a', 'ticket-b']), null);
  other.close();
  first.close();

  const restarted = open();
  t.after(() => restarted.close());
  assert.equal(restarted.recoverInterrupted(), 1);
  assert.equal(restarted.getDelivery(ackB.messageId).state, 'uncertain');
  assert.deepEqual(restarted.pendingDispatches(), []);
  const final = restarted.claim(report.messageId, ['ticket-a', 'ticket-b']);
  assert.equal(restarted.markSent(report.messageId, final.claimToken), true);
  assert.equal(restarted.claim(report.messageId, ['ticket-a', 'ticket-b']), null);
});


test('ledger refuses an alias of an unrelated file before opening SQLite', t => {
  const { directory, open } = fixture(t);
  mkdirSync(directory, { mode: 0o700 });
  const other = join(directory, 'other');
  writeFileSync(other, 'fixture', {mode: 0o600});
  linkSync(other, join(directory, 'deliveries.sqlite3'));
  assert.throws(open, /Invalid ticket reply ledger file/);
  assert.equal(statSync(other).size, 7);
});
