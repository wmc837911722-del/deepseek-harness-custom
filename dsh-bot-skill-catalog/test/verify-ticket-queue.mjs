import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const load = name => import(pathToFileURL(resolve(process.argv[2], 'lib', name)));
const { createTicketQueue } = await load('ticket-queue.mjs');
const { createSlots, createTickets } = await load('tickets.mjs');

function fixture(overrides = {}) {
  const slots = createSlots(2);
  const jobs = new Map();
  const arrivals = [];
  const settings = {
    slots, store: { get: () => true },
    enabled: () => true,
    tickets: { open: () => [...jobs.values()].filter(t => !t.ended), get: id => jobs.get(id) },
    parkedOf: t => t.parked ?? [],
    launch: async t => {
      assert.ok(slots.holds(t.id));
      arrivals.push(t.id);
      t.startedAt = 1;
      return true;
    },
    deliverParked: async t => {
      assert.ok(slots.holds(t.id));
      arrivals.push(t.id);
      t.parked = [];
    },
    warn: error => assert.fail(error),
    ...overrides,
  };
  const api = createTicketQueue(settings);
  return { ...api, slots, jobs, arrivals, settings };
}

test('a blocked Session cannot prevent unrelated admission or duplicate a reentrant launch', async () => {
  const f = fixture();
  const resume = Promise.withResolvers();
  const calls = [];
  const queue = createTicketQueue({
    ...f.settings,
    launch: async t => {
      calls.push(t.id);
      if (t.id === 'A') {
        void queue.pump();
        await resume.promise;
      }
      return f.settings.launch(t);
    },
  });
  f.jobs.set('A', { id:'A' });
  const first = queue.pump();
  await Promise.resolve();
  f.jobs.set('B', { id:'B' });
  f.jobs.set('C', { id:'C' });
  let secondSent = false;
  const second = queue.pump('B').then(() => { secondSent = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(secondSent, true);
  assert.deepEqual(calls, ['A','B']);
  assert.deepEqual(f.arrivals, ['B']);
  assert.equal(f.slots.count(), 2);
  resume.resolve();
  await Promise.all([first, second]);
  f.slots.release('A');
  await Promise.all([queue.pump(), queue.pump()]);
  assert.deepEqual(calls, ['A','B','C']);
});

test('a stop between reservation and execution prevents delivery and releases the slot', async () => {
  const f = fixture();
  f.jobs.set('A', { id:'A' });
  const task = f.pump();
  f.jobs.get('A').ended = true;
  await task;
  assert.deepEqual(f.arrivals, []);
  assert.equal(f.slots.count(), 0);
});

test('only user input can claim the extra slot and parked work is delivered once', async () => {
  const f = fixture();
  f.slots.setMax(1);
  f.slots.acquire('occupied');
  const work = { id:'worker', startedAt:1, parked:[{ human:false }] };
  const user = { id:'person', startedAt:1, parked:[{ human:true }] };
  f.jobs.set('worker', work);
  f.jobs.set('person', user);
  await Promise.all([f.scheduleParked(user), f.scheduleParked(work), f.pump()]);
  assert.deepEqual(f.arrivals, ['person']);
  assert.equal(f.slots.count(), 2);
  f.slots.release('person');
  f.slots.release('occupied');
  await f.pump();
  assert.deepEqual(f.arrivals, ['person','worker']);
});

test('a retained parked wake retries on the next pass without starving later tickets', async () => {
  const attempts = [];
  let available = false;
  const f = fixture({ deliverParked: async t => {
    attempts.push(t.id);
    if (!available) {
      f.slots.release(t.id);
      return;
    }
    t.parked = [];
  } });
  f.slots.setMax(1);
  const work = { id:'A', startedAt:1, parked:[{ human:false, managedWake:true }] };
  f.jobs.set('A', work);
  f.jobs.set('B', { id:'B' });
  await f.pump();
  assert.deepEqual(attempts, ['A']);
  assert.deepEqual(f.arrivals, ['B']);
  assert.equal(work.parked.length, 1);
  f.slots.release('B');
  available = true;
  await f.pump();
  assert.deepEqual(attempts, ['A','A']);
  assert.equal(work.parked.length, 0);
  assert.deepEqual(f.arrivals, ['B']);
});

test('persistent failures get one attempt each per pass and no autonomous busy loop', async () => {
  const attempts = [];
  const f = fixture({ deliverParked: async t => {
    attempts.push(t.id);
    f.slots.release(t.id);
  } });
  f.slots.setMax(1);
  for (const id of ['A','B']) f.jobs.set(id, { id, startedAt:1, parked:[{ human:false }] });
  f.jobs.set('C', { id:'C' });
  await Promise.all([f.pump(), f.pump()]);
  assert.deepEqual(attempts, ['A','B']);
  assert.deepEqual(f.arrivals, ['C']);
  f.slots.release('C');
  await f.pump();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, ['A','B','A','B']);
  assert.equal(f.slots.count(), 0);
});

test('targeted pump completes after a failed launch even if its replacement is blocked', async () => {
  const gate = Promise.withResolvers();
  const f = fixture({ launch: async t => {
    f.arrivals.push(t.id);
    if (t.id === 'A') {
      t.ended = true;
      f.slots.release(t.id);
      return false;
    }
    await gate.promise;
    t.startedAt = 1;
    return true;
  } });
  f.slots.setMax(1);
  for (const id of ['A','B']) f.jobs.set(id, { id });
  let targeted = false;
  let recovered = false;
  const a = f.pump('A').then(() => { targeted = true; });
  const full = f.pump().then(() => { recovered = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.arrivals, ['A','B']);
  assert.equal(targeted, true);
  assert.equal(recovered, false);
  gate.resolve();
  await Promise.all([a, full]);
  assert.equal(recovered, true);
});

test('compact admission matches the JSON contract across duplicate, held, ended and parked rows', async () => {
  const { planQueue, canAcquire } = await load('ticket-queue.mjs');
  const { rustCall } = await load('rust-core.mjs');
  for (const max of [1, 3, 0xffffffff, 0x100000000]) for (const used of [0, 1, 3, 4, 6]) {
    for (const human of [false, true]) {
      assert.equal(canAcquire(used, max, human), rustCall('bots.queue.acquire', { used, max, human }));
    }
    const queue = Array.from({ length: 256 }, (_, n) => ({
      id: n === 5 ? '' : 'a' + (n % 215), attempted: !!(n & 1), busy: !!(n & 2),
      started: !!(n & 4), ended: !!(n & 8), held: !!(n & 16), available: !!(n & 32),
      human: n & 64 ? [false, !!(n & 128)] : [],
    }));
    assert.deepEqual(planQueue(queue, max, used), rustCall('bots.queue.plan', { queue, max, used }));
  }
});

test('admission checks the roster once, then observes changes on the next wake', async () => {
  const roster = new Set(['first', 'second']);
  const stopped = [];
  let scans = 0, lookups = 0;
  const f = fixture({
    store: {
      list() { scans++; return [...roster].map(id => ({ id })); },
      get(id) { lookups++; return roster.has(id); },
    },
    stop(t) { stopped.push(t.id); t.ended = true; },
  });
  for (const botId of roster) f.jobs.set(botId, { id: botId, botId });
  await Promise.all([f.pump(), f.pump()]);
  assert.deepEqual(f.arrivals, ['first', 'second']);
  assert.deepEqual([scans, lookups], [1, 0]);
  f.slots.release('first');
  roster.delete('first');
  f.jobs.set('missing', { id: 'missing', botId: 'first' });
  f.jobs.set('replacement', { id: 'replacement', botId: 'third' });
  const pass = f.pump();
  roster.add('third'); // Recheck a would-be stop before ending a ticket.
  await pass;
  assert.deepEqual(stopped, ['missing']);
  assert.deepEqual([scans, lookups], [2, 2]);
  await f.pump();
  assert.deepEqual(f.arrivals, ['first', 'second', 'replacement']);
  assert.deepEqual([scans, lookups], [3, 2]);
});

test('ticket writes recover missing directories and retry failed atomic replacements', t => {
  const root = mkdtempSync(join(tmpdir(), 'queue-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'nested', 'bots');
  const tickets = createTickets(dir);
  const { id } = tickets.create({ title: 'test', botId: 'worker' });
  const read = () => JSON.parse(readFileSync(tickets.file, 'utf8')).tickets[0];
  assert.equal(read().id, id);
  renameSync(dir, join(root, 'moved'));
  tickets.start(id, { sessionId: 'agent' });
  assert.equal(read().sessionId, 'agent');
  const tmp = tickets.file + '.tmp';
  mkdirSync(tmp);
  tickets.end(id, { by: 'user', outcome: 'stopped' });
  assert.equal(tickets.flush(), false);
  assert.equal(read().ended, undefined);
  renameSync(tmp, join(root, 'obstruction'));
  assert.equal(tickets.flush(), true);
  assert.equal(read().ended.outcome, 'stopped');
});
