import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { imPackage, botsPackage } from './candidate.mjs';

const load = (pkg, file) => import(pathToFileURL(join(pkg, file)));
const { apply } = await load(botsPackage(), 'index.js');
const { installTicketReplies } = await load(imPackage, 'plugin-src/host/weixin-ticket-replies/install.mjs');
const { openLedger } = await load(imPackage, 'plugin-src/host/weixin-ticket-replies/ledger.mjs');

export async function fixture(t, { imFirst = false, dir = mkdtempSync(join(tmpdir(), 'channel-handoff-')), restoreOnly = false, content } = {}) {
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  const cache = join(dir, 'cache/bots');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'seeded'), '');
  const sent = [], warnings = [];
  let uncertain = false, legacy = false;
  const ledger = openLedger(join(dir, 'integrations/weixin-ticket-replies'));
  let current = 'synthetic-owner', hooks, disposers, services, tools, api;
  const agents = new Map();
  function agent(id) {
    if (!agents.has(id)) {
      const inbox = [];
      const receive = data => inbox.push({ type: 'user/message', data });
      agents.set(id, { session: { id, snapshotEvents: () => inbox }, ctx: { get() {} },
        status: 'idle', inbox: [], steer: receive, inject: receive, followup: receive });
    }
    return agents.get(id);
  }
  const origin = { channel: 'weixin', sessionId: 'manager', rpcId: 'rpc', sender: current, botId: 'test-channel', isOwner: true };
  function emit(name, ...args) { for (const fn of hooks.get(name) ?? []) fn(...args); }
  async function stop() {
    for (const dispose of disposers.reverse()) await dispose();
    disposers = [];
  }
  t.after(async () => {
    await stop();
    ledger.close();
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    hooks = new Map();
    disposers = [];
    tools = new Map();
    services = { agents: { get: id => agents.get(id), list: () => [...agents.values()] },
      sessionController: { resolveAgent: async id => ({ agent: agent(id) }) }, sessions: { flush: async () => {} } };
    const ctx = {
      get(name) {
        if (legacy && name === 'botDeliveryReports') throw new Error('service unavailable');
        return services[name];
      }, provide: (name, value) => { services[name] = value; },
      dshIm: { describeInputOrigin: () => origin },
      emit, on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
      tools: { register: tool => tools.set(tool.name, tool) },
      logger: { info() {}, warn: line => warnings.push(line) },
      effect(fn, label) {
        if (label === 'bots: tools') fn();
        if (['weixin-ticket-replies', 'bots: publish committed delivery changes'].includes(label)) disposers.push(fn());
      },
    };
    const im = () => installTicketReplies(ctx, {
      dshHome: dir, currentOwner: async () => current,
      send: async (...args) => { sent.push(args); if (uncertain) throw new Error('interrupted'); return { sent: true }; },
    });
    if (imFirst) im();
    api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout: () => {} });
    if (!imFirst) im();
    await tick();
  }
  await start();
  if (restoreOnly) return { sent, ledger, api };
  const manager = api.store.save({ handle: 'dispatch', name: 'dispatch', role: 'primary', sessionId: 'manager' });
  const worker = api.store.save({ handle: 'worker', name: 'worker', sessionId: 'worker-home', team: 'desk', lead: true });
  const source = agent(manager.sessionId);
  let seq = 0, turn = 0;
  function event(type, data) {
    const record = { seq: ++seq, type, time: Date.now(), data };
    source.session.snapshotEvents().push(record);
    emit('session/event', source.session, record);
  }
  function receive(blocks, { sender = origin.sender, botId = origin.botId } = {}) {
    if (turn) event('turn/end', { turn, reason: { kind: 'completed' } });
    turn++;
    current = sender;
    const rpcId = 'rpc-' + turn;
    Object.assign(origin, { rpcId, sender, botId });
    const input = { id: 'request-' + turn, source: { kind: 'user', rpcId }, role: 'user', content: blocks };
    event('agent/inbox/spliced', { inserted: [input] });
    event('turn/start', { turn });
    event('user/message', input);
  }
  receive(content ?? [{ type: 'text', text: 'synthetic' }]);
  async function dispatch(callId, selectors = {}) {
    const dispatchedTurn = turn;
    const args = { to: worker.handle, text: 'test dispatch ' + callId, wait_for_reports: false, ...selectors };
    event('tool/call', { turn, name: 'bot_send_message', arguments: JSON.stringify(args), callId });
    const result = await tools.get('bot_send_message').execute(args, { agent: source, callId });
    const ticket = api.tickets.get(result.ticket.id);
    assert.ok(ticket.dispatchKey);
    assert.equal(ledger.getPreparation(ticket.id).dispatchKey, ticket.dispatchKey);
    assert.equal(ledger.getBinding(ticket.id), null);
    assert.equal(JSON.stringify(ticket).includes(origin.sender), false);
    return { id: ticket.id, respond: (isError = false) => event('tool/result', {
      turn: dispatchedTurn, message: { isError, toolCallId: callId }, meta: result,
    }) };
  }
  return {
    ledger, sent, warnings, dispatch, receive,
    workerContent(id) {
      const session = agents.get(api.tickets.get(id).sessionId).session;
      return session.snapshotEvents().findLast(e => e.type === 'user/message').data.content;
    },
    report(id, status = 'done') {
      const task = api.tickets.get(id);
      return tools.get('bot_send_message').execute({ status, text: 'worker result' }, { agent: agent(task.sessionId) });
    },
    get api() { return api; },
    get reports() { return services.botDeliveryReports; },
    uncertain() { uncertain = true; },
    legacy() { legacy = true; },
    owner: name => { current = name; },
    check: async () => { emit('bots/delivery-changed', { version: 1 }); await tick(); },
    restart: async () => { await stop(); await start(); },
  };
}
