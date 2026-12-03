import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const isolated = mkdtempSync(join(tmpdir(), 'dsh-event-host-'));
process.env.DSH_HOME = isolated;
const data = join(isolated, 'cache', 'bots');
mkdirSync(data, { recursive: true });
writeFileSync(join(data, 'seeded'), '');
try {
  const { apply } = await import(pathToFileURL(join(process.argv[2], 'index.js')));
  const deliveries = [];
  let scheduleRows = [];
  let lookups = 0;
  const schedule = {
    async view({ id }) {
      const row = scheduleRows.find((candidate) => candidate.id === id);
      if (!row) return { code: 'schedule_not_found' };
      const snapshot = { ...row, target: { ...row.target } };
      if (++lookups === 3) queueMicrotask(() => { row.prompt = '并发修改后的未授权指令'; });
      return snapshot;
    },
    async run() { throw new Error('a mutable native schedule ID cannot pin the instruction'); },
  };
  const sessionController = {
    async resolveAgent(id) {
      return { agent: { session: { id }, ctx: { get() {} }, status: 'idle', inbox: [], followup(message) {
        deliveries.push({ id, message });
      } } };
    },
  };
  const services = { schedule, sessionController, sessions: { async flush() {} } };
  const context = {
    get: (key) => services[key],
    logger: { warn: (message) => { throw new Error(message); } },
    on() {},
    effect: (fn, name) => { if (name === 'bots: observe successful task completion for opt-in schedules') fn(); },
  };
  const api = apply(context, {}, { prices: false, sweep: false, setTimeout: () => 0 });
  const bot = api.store.save({ name: '测试执行员', handle: 'worker', sessionId: 'home-worker' });
  const other = api.store.save({ name: '另一位执行员', handle: 'other', sessionId: 'home-other' });
  scheduleRows = [{ id: 'schedule-test', title: '合成后续', status: 'active', prompt: '合成指令', target: { kind: 'session', sessionId: bot.sessionId } }];
  const ticket = api.tickets.create({ title: '合成来源', text: '合成内容', botId: bot.id, requester: { kind: 'user' } });
  const route = '/schedules/events';
  const input = { botId: bot.id, ticketId: ticket.id, scheduleId: 'schedule-test', confirmed: true, expectedPrompt: '合成指令' };
  assert.deepEqual((await api.request('GET', `${route}?bot=${bot.id}`)).sources.map((entry) => entry.id), [ticket.id]);
  assert.deepEqual((await api.request('GET', `${route}?bot=${other.id}`)).sources, []);
  await assert.rejects(api.request('POST', route, { ...input, botId: other.id }));
  await assert.rejects(api.request('POST', route, { ...input, confirmed: false }));
  assert.equal((await api.request('POST', route, input)).item.state, 'waiting');
  api.tickets.addReport(ticket.id, { status: 'done', text: '合成完成。' });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await api.request('GET', `${route}?bot=${bot.id}`)).items[0].state, 'delivered');
  api.tickets.addReport(ticket.id, { status: 'done', text: '重复报告。' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].id, 'home-worker');
  assert.equal(deliveries[0].message.id, 'bots:schedule-event:' + ticket.id);
  assert.equal(deliveries[0].message.source.kind, 'schedule');
  assert.equal(deliveries[0].message.content[0].text, '合成指令');
  assert.equal(scheduleRows[0].prompt, '并发修改后的未授权指令');
  process.stdout.write('integrated route used the worker event, exact Bot inbox, stable key, and pinned prompt despite concurrent edit\n');
} finally {
  rmSync(isolated, { recursive: true, force: true });
}
