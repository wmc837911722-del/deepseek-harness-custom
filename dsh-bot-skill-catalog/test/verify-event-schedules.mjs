import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const modulePath = process.argv[2];
const { createEventSchedules } = await import(pathToFileURL(modulePath));
const sourceId = 't12345678';
const targetId = 'job-one';
const defaultBot = 'bot-operating';
const approvals = { botId: defaultBot, ticketId: sourceId, scheduleId: targetId, confirmed: true, expectedPrompt: '合成指令' };
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-event-rule-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ticket = { id: sourceId, botId: defaultBot, title: '合成原任务' };
  const schedule = { id: targetId, title: '合成目标', status: 'active', prompt: '合成指令' };
  const calls = [];
  let clock = 1;
  let flushed = true;
  const options = {
    directory,
    findTicket: id => id === sourceId ? ticket : undefined,
    findSchedule: async (botId, id) => botId === defaultBot && id === targetId ? schedule : undefined,
    runSchedule: async ({ botId, scheduleId, prompt }) => { calls.push([botId, scheduleId, prompt]); return true; },
    flushTickets: () => flushed,
    now: () => clock++,
  };
  return {
    rules: createEventSchedules(options),
    options, ticket, schedule, calls,
    flush(value) { flushed = value; },
    complete(by = 'worker', outcome = 'done') { ticket.ended = { at: clock++, by, outcome }; },
  };
}

test('an explicit same-Bot rule runs one native schedule once, even across instances and replay', async t => {
  const { rules, options, ticket, complete, calls } = await fixture(t);
  const configured = await rules.add(approvals);
  assert.equal(configured.state, 'waiting');
  assert.equal(rules.list(defaultBot).length, 1);
  assert.equal(rules.list('bot-foreign').length, 0);
  complete();
  await Promise.all([rules.observe(ticket), createEventSchedules(options).observe(ticket)]);
  await createEventSchedules(options).recover();
  assert.deepEqual(calls, [[defaultBot, targetId, '合成指令']]);
  assert.equal(rules.list(defaultBot)[0].state, 'delivered');
});

test('no enrollment without consent for the current Bot and a current owned enabled action', async t => {
  const { rules, schedule, complete, calls } = await fixture(t);
  await assert.rejects(rules.add({ ...approvals, confirmed: false }));
  await assert.rejects(rules.add({ ...approvals, botId: 'bot-foreign' }));
  await assert.rejects(rules.add({ ...approvals, scheduleId: 'foreign' }));
  schedule.status = 'paused';
  await assert.rejects(rules.add(approvals));
  schedule.status = 'active';
  schedule.prompt = '刚修改的指令';
  await assert.rejects(rules.add(approvals), /review the changed instruction/i);
  schedule.prompt = '合成指令';
  complete();
  await assert.rejects(rules.add(approvals));
  assert.deepEqual(calls, []);
});

test('a different Bot cannot cancel a rule, and cancellation prevents a future run', async t => {
  const { rules, ticket, complete, calls } = await fixture(t);
  await rules.add(approvals);
  assert.throws(() => rules.cancel('bot-foreign', sourceId));
  rules.cancel(defaultBot, sourceId);
  complete();
  await rules.observe(ticket);
  assert.equal(rules.list(defaultBot)[0].state, 'cancelled');
  assert.deepEqual(calls, []);
});

test('manual closing and worker failure do not launch the schedule', async t => {
  const { rules, ticket, complete, calls } = await fixture(t);
  await rules.add(approvals);
  complete('user');
  await rules.observe(ticket);
  complete('worker', 'failed');
  await rules.observe(ticket);
  assert.deepEqual(calls, []);
});

test('an archived source that did not qualify is no longer shown as waiting', async t => {
  const { rules, ticket, complete, calls } = await fixture(t);
  await rules.add(approvals);
  complete('user');
  ticket.archivedAt = ticket.ended.at + 1;
  await rules.recover();
  assert.equal(rules.list(defaultBot)[0].state, 'sourceUnavailable');
  assert.deepEqual(calls, []);
});

test('a disabled or changed target is skipped without falling through to the native schedule', async t => {
  const { rules, ticket, schedule, complete, calls } = await fixture(t);
  await rules.add(approvals);
  schedule.prompt = '另一条未确认指令';
  complete();
  await rules.observe(ticket);
  assert.deepEqual(calls, []);
  assert.equal(rules.list(defaultBot)[0].state, 'unavailable');
});

test('the source completion must be durable, and an ambiguous run is never replayed', async t => {
  const { rules, ticket, options, complete, flush } = await fixture(t);
  let calls = 0;
  options.runSchedule = async () => { calls++; throw new Error('output unknown after delivery'); };
  const instance = createEventSchedules(options);
  await rules.add(approvals);
  complete();
  flush(false);
  await instance.observe(ticket);
  assert.equal(calls, 0);
  assert.equal(instance.list(defaultBot)[0].state, 'waiting');
  flush(true);
  await instance.observe(ticket);
  await createEventSchedules(options).recover();
  assert.equal(calls, 1);
  assert.equal(instance.list(defaultBot)[0].state, 'unverified');
});

test('a scheduler preflight failure settles clearly and does not launch on later recovery', async t => {
  const { rules, ticket, options, schedule, complete, calls } = await fixture(t);
  await rules.add(approvals);
  options.findSchedule = async () => { throw new Error('schedule read unavailable'); };
  complete();
  await createEventSchedules(options).observe(ticket);
  options.findSchedule = async () => schedule;
  await createEventSchedules(options).recover();
  assert.deepEqual(calls, []);
  assert.equal(rules.list(defaultBot)[0].state, 'preflightFailed');
});

test('overlapping live and recovery notifications share one preflight, including cancellation', async t => {
  const { rules, options, ticket, complete, schedule, calls } = await fixture(t);
  await rules.add(approvals);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let lookups = 0;
  options.findSchedule = async () => {
    ++lookups;
    started.resolve();
    await resume.promise;
    return schedule;
  };
  complete();
  const instance = createEventSchedules(options);
  const jobs = [instance.observe(ticket), instance.recover(), instance.observe(ticket)];
  await started.promise;
  instance.cancel(defaultBot, sourceId);
  resume.resolve();
  await Promise.all(jobs);
  assert.equal(lookups, 1);
  assert.equal(instance.list(defaultBot)[0].state, 'cancelled');
  assert.deepEqual(calls, []);
});

test('recovery starts independent homes in parallel and orders rules for one home', async t => {
  const { options, schedule } = await fixture(t);
  const rows = new Map([
    ['tabcdef01', { id:'tabcdef01', botId:'A' }],
    ['tabcdef02', { id:'tabcdef02', botId:'A' }],
    ['tabcdef03', { id:'tabcdef03', botId:'B' }],
  ]);
  const started = [];
  const resume = Promise.withResolvers();
  const instance = createEventSchedules({
    ...options, maxWorking: () => 2, findTicket: id => rows.get(id),
    findSchedule: async () => schedule,
    runSchedule: async ({ botId, ticketId }) => {
      started.push([botId, ticketId]);
      if (botId === 'A') await resume.promise;
      return true;
    },
  });
  for (const row of rows.values()) {
    await instance.add({ ...approvals, botId: row.botId, ticketId: row.id });
    row.ended = { by: 'worker', outcome: 'done', at: 10 };
  }
  const job = instance.recover();
  await new Promise(resolve => setImmediate(resolve));
  const first = started.map(([bot]) => bot).sort();
  resume.resolve();
  await job;
  assert.deepEqual(first, ['A', 'B']);
  assert.equal(new Set(started.map(([,ticket]) => ticket)).size, 3);
  assert.equal(started.length, 3);
});
