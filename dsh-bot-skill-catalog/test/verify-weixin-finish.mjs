import assert from 'node:assert/strict';
import { checkManagerSummary } from './weixin-summary-check.mjs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [botsPackage, imPackage] = process.argv.slice(2);
if (!botsPackage || !imPackage) throw new Error('Pass the rebuilt Bots and IM package directories.');
const home = mkdtempSync(join(tmpdir(), 'dsh-weixin-finish-'));
process.env.DSH_HOME = home;
const cache = join(home, 'cache/bots');
mkdirSync(cache, { recursive: true });
writeFileSync(join(cache, 'seeded'), '');
const moduleAt = (pkg, file) => import(pathToFileURL(resolve(pkg, file)));
const { apply } = await moduleAt(botsPackage, 'index.js');
const { installTicketReplies } = await moduleAt(imPackage, 'plugin-src/host/weixin-ticket-replies/install.mjs');
const { openLedger } = await moduleAt(imPackage, 'plugin-src/host/weixin-ticket-replies/ledger.mjs');
const ledger = openLedger(join(home, 'integrations/weixin-ticket-replies'));
const notices = new Map();
const tools = new Map();
const hooks = new Map();
const services = {};
const cleanups = [];
const sends = [];
let send;
let api;

function agent(id) {
  if (notices.has(id)) return notices.get(id);
  const events = [];
  const a = { session: { id, snapshotEvents: () => events }, inbox: [], status: 'idle', ctx: { get: () => null } };
  a.steer = a.followup = msg => events.push({ type: 'user/message', seq: events.length + 1, data: msg });
  a.inject = a.steer;
  notices.set(id, a);
  return a;
}

const emit = (name, ...args) => Promise.all((hooks.get(name) ?? []).map(fn => fn(...args)));
const ctx = {
  get: key => services[key],
  provide: (key, value) => { services[key] = value; },
  on: (key, fn) => { hooks.set(key, [...(hooks.get(key) ?? []), fn]); },
  emit,
  effect(fn, label) {
    if (label === 'bots: tools') fn();
    if (label === 'weixin-ticket-replies') cleanups.push(fn());
  },
  tools: { register: tool => tools.set(tool.name, tool) },
  logger: { info() {}, warn() {} },
};
services.agents = { get: id => notices.get(id), list: () => [...notices.values()] };
services.sessionController = { resolveAgent: async id => ({ agent: agent(id) }) };
services.workspaceRegistry = { archivedSessionIds: [] };
services.sessions = { flush: async () => {} };
const startBots = () => apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout: () => {} });
const until = async f => {
  for (let i = 0; i < 400; i++) { if (f()) return; await delay(5); }
  assert.fail('Expected the fixture event before the deadline');
};
try {
  api = startBots();
  installTicketReplies(ctx, { dshHome: home, currentOwner: async () => 'fixture-owner',
    send: async (...args) => { sends.push(args); return send(); } });
  await new Promise(resolve => setImmediate(resolve)); // Finish the startup scan of the empty ledger.
  const boss = api.store.save({ name: 'Boss', handle: 'boss', role: 'primary', sessionId: 'boss-home' });
  const worker = api.store.save({ name: 'Worker', handle: 'worker', role: 'worker', team: 'fixture-delivery', lead: true, sessionId: 'worker-home' });
  send = async () => ({ sent: true });
  const freshApi = () => apply({ ...ctx, on() {}, effect() {} }, {}, { prices: false, setTimeout: () => 0, clearTimeout: () => {} });
  await checkManagerSummary({ api, freshApi, services, tools, ledger, agent, boss, worker, emit, sends, until });
  console.log('Verified manager synthesis, private relay isolation, mixed-RPC refusal and replay deduplication.');
  sends.length = 0;
  const wakeIds = () => agent(boss.sessionId).session.snapshotEvents().map(e => e.data.id);
  function ticket() {
    const t = api.tickets.create({ botId: worker.id, text: 'fixture',
      requester: { kind: 'session', sessionId: boss.sessionId, botId: boss.id },
      origin: { threadKey: 'panel:' + boss.sessionId, who: 'user' } });
    assert.ok(ledger.bindTicket({ ticketId: t.id, sessionId: boss.sessionId, botId: 'fixture-bot',
      toUserId: 'fixture-owner', boundAt: t.createdAt }));
    api.tickets.patch(t.id, { mediaScope: services.botMediaOrigins.forTicket(t.id), wakeRequesterOnEnd: true });
    api.tickets.start(t.id);
    return t;
  }
  const report = (t, status) => tools.get('bot_send_message').execute(
    { status, text: 'fixture report' }, { agent: agent(t.sessionId) });
  const changed = () => emit('dsh-im/weixin-ticket-deliveries-updated');
  const tick = t => emit('session/event', { id: t.sessionId }, { type: 'tool/result', data: { meta: { ticket: {} } } });
  const pending = t => api.tickets.get(t.id).requesterNotices?.length ?? 0;

  const task = ticket();
  for (const status of ['question', 'blocked']) {
    const before = wakeIds().length;
    await report(task, status);
    assert.equal(wakeIds().length, before + 1);
    assert.match(wakeIds().at(-1), /^bots:action:/);
  }
  const previousWakes = wakeIds().length;
  const statusService = services.botWeixinTicketDelivery;
  services.botWeixinTicketDelivery = { state() { throw new Error('fixture ledger unavailable'); } };
  await report(task, 'done');
  assert.equal(pending(task), 1);
  assert.equal(wakeIds().length, previousWakes);
  services.botWeixinTicketDelivery = statusService;
  const { rowId, report: final } = task.requesterNotices[0].directPanel;
  const state = (id = task.id, sid = boss.sessionId, row = rowId, at = final.at) =>
    services.botWeixinTicketDelivery.state(id, sid, row, at);

  // A refused route is known-unsent. It remains pending even after upkeep.
  send = async () => { throw Object.assign(new Error('offline before sending'), { code: 'ticket-route-unavailable' }); };
  await tick(task);
  await until(() => sends.length === 1 && state() === 'pending');
  await changed();
  assert.equal(pending(task), 1);
  assert.equal(wakeIds().length, previousWakes);
  let accepted;
  send = () => new Promise(resolve => { accepted = resolve; });
  await tick(task);
  await until(() => state() === 'sending');
  await Promise.all([changed(), changed(), api.ticketUpkeep()]);
  assert.equal(wakeIds().length, previousWakes);
  assert.equal(pending(task), 1);
  assert.equal(state(task.id, 'foreign-session'), null);
  assert.equal(state('foreign-ticket'), null);
  assert.equal(state(task.id, boss.sessionId, rowId, final.at + 1), null);
  accepted({ sent: true });
  await until(() => state() === 'sent' && !pending(task));
  await Promise.all([changed(), api.ticketUpkeep()]);
  assert.equal(wakeIds().length, previousWakes);
  assert.equal(sends.length, 2);

  const ambiguous = ticket();
  await report(ambiguous, 'done');
  send = async () => { throw new Error('transport lost after submission'); };
  await tick(ambiguous);
  await until(() => wakeIds().length === previousWakes + 1);
  assert.match(wakeIds().at(-1), /^bots:action:weixin-delivery:/);
  assert.equal(pending(ambiguous), 0);
  await Promise.all([changed(), api.ticketUpkeep(), tick(ambiguous)]);
  assert.equal(wakeIds().length, previousWakes + 1);
  assert.equal(sends.length, 3);

  // Simulate a .8 durable receipt left behind after the sender committed sent.
  api.tickets.patch(task.id, { requesterNotices: [{ key: 'receipt:' + task.id + ':' + final.at,
    text: '[Completion receipt] old release', directPanel: { thread: task.origin.threadKey, rowId, report: final } }] });
  assert.ok(api.tickets.flush());
  api = startBots();
  await api.startup();
  await api.ticketUpkeep();
  assert.equal(pending(task), 0);
  assert.equal(wakeIds().length, previousWakes + 1);
  assert.equal(sends.length, 3);
  console.log('Verified native ticket reports, transport refusal, delayed acceptance, confirmation scope, uncertain delivery, repeated notifications and cold-start recovery.');
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
  ledger.close();
  rmSync(home, { recursive: true, force: true });
}
