import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const dir = mkdtempSync(join(tmpdir(), 'bots-investigation-'));
process.env.DSH_HOME = dir;
const { apply } = await import(pathToFileURL(join(pkg, 'index.js')));
const nativeTools = process.env.DSH_TEST_NATIVE_TOOLS
  ? await import(pathToFileURL(process.env.DSH_TEST_NATIVE_TOOLS)) : undefined;
const tools = new Map();
const agents = new Map();
const listeners = new Map();
function agent(id) {
  if (!agents.has(id)) {
    const events = [];
    const session = { id, snapshotEvents: () => events };
    const eventOf = (type, data) => {
      const event = { seq: events.length + 1, time: Date.now(), type, data };
      events.push(event);
      for (const fn of listeners.get('session/event') ?? []) fn(session, event);
    };
    const receive = data => eventOf('user/message', data);
    agents.set(id, { session, status: 'idle', pending: [], ctx: { get() {} }, inject: receive, steer: receive, followup: receive, eventOf });
  }
  return agents.get(id);
}
const services = {
  agents: { get: id => agents.get(id), list: () => [...agents.values()] },
  sessionController: {
    resolveAgent: async id => ({ agent: agent(id) }),
    create: async ({ sessionId }) => ({ sessionId: agent(sessionId).session.id }),
  },
};
const ctx = {
  get: name => services[name],
  on(name, fn) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
  tools: { register(tool) {
    if (nativeTools && tool.name === 'bot_send_message') nativeTools.defineTool(tool);
    tools.set(tool.name, tool);
  } },
  effect(fn, name) { if (name === 'bots: tools') fn(); },
};
const cache = join(dir, 'cache/bots');
mkdirSync(cache, { recursive: true });
writeFileSync(join(cache, 'seeded'), '');
try {
  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  api.slots.setMax(10);
  const create = (handle, name, team, extra) => api.store.save({ handle, name, team, sessionId: 'home-' + handle, ...extra });
  const router = create('atlas', 'Dispatcher', undefined, { role: 'primary' });
  const manager = create('builder', '研发经理', 'dev', { lead: true });
  const tester = create('tester', '软件测试工程师', 'dev');
  const architect = create('architect', '软件架构师', 'dev');
  async function send(session, args) {
    return tools.get('bot_send_message').execute({ images: [], files: [], ...args }, { agent: agent(session) });
  }
  const task = (id) => api.tickets.get(id);
  const sourceDir = join(dir, 'fixtures/secretary');
  mkdirSync(sourceDir, { recursive: true });
  const fixture = join(sourceDir, 'output.cjs');
  const probe = process.argv[3] ? resolve(process.argv[3]) : fixture;
  writeFileSync(fixture, 'console.log(JSON.stringify({actual:{query:{messageType:"other"}}}))');
  const probeNode = process.env.DSH_TEST_NODE ?? process.execPath;
  const entrypoint = `"${probeNode}" "${probe}"`;
  const directly = await send(router.sessionId, {
    to: manager.handle, text: '排查 TraceMemo 的引用回复正文遗漏', investigation: { phase: 'coordinate', sourceDir, entrypoint },
  });
  const root = task(directly.ticket.id);
  const report = (ticket, values = {}) => send(ticket.sessionId, { status: 'done', text: '复查结果', ...values });
  const held = await report(root);
  assert.equal(held.ticket.stage, 'question', 'a diagnosis without verification must stay open');
  assert.equal(held.ticket.awaitingEvidence, true);
  assert.equal(held.recordedStatus, 'question');
  assert.equal((await api.request('GET', `tickets/${root.id}`)).reports.at(-1).awaitingEvidence, true);
  assert.equal(root.ended, undefined);
  await assert.rejects(api.request('POST', `tickets/${root.id}/close`, {}), /待补证据|证据/);
  await assert.rejects(send(root.sessionId, {
    to: architect.handle, text: '定位根因', investigation: { phase: 'diagnose' },
  }), /复现|证据/);
  const reproResult = await send(root.sessionId, {
    to: tester.handle, text: '执行只读复现', investigation: { phase: 'reproduce' },
  });
  const repro = task(reproResult.ticket.id);
  const assignments = agent(repro.sessionId).session.snapshotEvents().flatMap(e => e.data.content ?? []);
  const assignment = assignments.map(e => e.text).join('\n');
  assert.ok(assignment.includes(sourceDir));
  assert.ok(assignment.includes(entrypoint));
  const unverified = await report(repro);
  assert.equal(unverified.ticket.awaitingEvidence, true);
  assert.equal(repro.ended, undefined);
  const reproduction = { reference: 'fixture quote projection', observed: 'other with blank text', expected: 'reply body and separate quote' };
  assert.equal((await report(repro, { evidence: reproduction })).ticket.awaitingEvidence, true);
  const output = execFileSync(probeNode, [probe], { encoding: 'utf8' });
  assert.equal(JSON.parse(output).actual.query.messageType, 'other');
  const capture = (task, callId, name, args, text) => {
    const worker = agent(task.sessionId);
    worker.eventOf('tool/call', { callId, name, arguments: JSON.stringify(args) });
    worker.eventOf('tool/result', { message: { toolCallId: callId, isError: false, content: [{ type: 'text', text }] } });
  };
  capture(repro, 'actual-reproduction', 'bash', { command: entrypoint }, output);
  assert.equal((await report(repro, { evidence: reproduction })).ticket.stage, 'done');
  const assigned = await send(root.sessionId, {
    to: architect.handle, text: '根据复现结果定位断点', investigation: { phase: 'diagnose' },
  });
  const diagnosis = task(assigned.ticket.id);
  assert.equal(diagnosis.investigation.evidenceTicket, repro.id);
  const diagnosisAssignment = agent(diagnosis.sessionId).session.snapshotEvents().flatMap(e => e.data.content ?? []);
  assert.match(diagnosisAssignment.map(e => e.text).join('\n'), /other with blank text/);
  assert.equal((await report(root)).ticket.awaitingEvidence, true, 'reproduction alone does not prove cause');
  capture(diagnosis, 'source-read', 'read', { file_path: fixture },
    `<path>${fixture}</path>\n<type>file</type>\n<content>\n1: the projection boundary\n</content>`);
  assert.equal((await report(diagnosis, { evidence: {
    reference: fixture + ':1, installed app projection', observed: 'quote misses kindOf branch', expected: 'structured response preserves quote',
  } })).ticket.stage, 'done');
  const completed = await report(root);
  assert.equal(completed.ticket.stage, 'done');
  assert.equal(completed.ticket.awaitingEvidence, undefined);
  assert.equal((await api.request('GET', `tickets/${root.id}`)).stage, 'done');
  const ordinary = await send(router.sessionId, { to: manager.handle, text: '普通任务' });
  assert.equal((await report(task(ordinary.ticket.id))).ticket.stage, 'done');
  const unscoped = await send(manager.sessionId, {
    to: manager.handle, text: '排查另一个故障', investigation: { phase: 'coordinate' },
  });
  const withoutSource = task(unscoped.ticket.id);
  await assert.rejects(send(withoutSource.sessionId, {
    to: tester.handle, text: '查找尚未挂载的源码',
    investigation: { phase: 'reproduce', sourceDir: join(dir, 'missing'), entrypoint },
  }), /源码目录/);
  assert.equal((await api.request('GET', `tickets/${withoutSource.id}`)).awaitingEvidence, true);
  console.log('Verified live host workflow against isolated TraceMemo-ticket replay, including pending evidence, ordered handoffs and ordinary tasks.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
