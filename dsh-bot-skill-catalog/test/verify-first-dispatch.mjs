import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = resolve(process.argv[2] || join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const dir = mkdtempSync(join(tmpdir(), 'bots-first-office-'));
process.env.DSH_HOME = dir;
const { apply } = await import(pathToFileURL(join(pkg, 'index.js')));
const { departmentHead, visibleColleagues } = await import(pathToFileURL(join(pkg, 'lib/teams.mjs')));
const { personaText } = await import(pathToFileURL(join(pkg, 'lib/prompt.mjs')));
const defs = new Map(), hooks = new Map(), agents = new Map();
function agent(id) {
  if (agents.has(id)) return agents.get(id);
  const events = [];
  const session = { id, snapshotEvents: () => events };
  const receive = data => {
    const event = { seq: events.length + 1, type: 'user/message', data };
    events.push(event);
    for (const fn of hooks.get('session/event') ?? []) fn(session, event);
  };
  const modes = [];
  const instance = {
    session, ctx: { get() {} }, status: 'idle', pending: [], modes, receive, inject: receive,
    followup(message) { modes.push('followup'); receive(message); },
    steer(message) { modes.push('steer'); receive(message); },
  };
  agents.set(id, instance);
  return instance;
}
let rejectNewTask = false;
const services = { agents: { get: id => agents.get(id), list: () => [...agents.values()] },
  sessionController: {
    resolveAgent: async id => {
      if (rejectNewTask && id.startsWith('ticket-')) throw new Error('fixture: worker unavailable');
      return { agent: agent(id) };
    },
    create: async ({ sessionId }) => {
      if (rejectNewTask && sessionId.startsWith('ticket-')) throw new Error('fixture: worker startup failed');
      return { sessionId: agent(sessionId).session.id };
    },
  } };
const ctx = { get: name => services[name], on(name, fn) {
  if (!hooks.has(name)) hooks.set(name, []);
  hooks.get(name).push(fn);
}, tools: { register(tool) { defs.set(tool.name, tool); } }, effect(fn, name) { if (name === 'bots: tools') fn(); } };
const cache = join(dir, 'cache/bots');
mkdirSync(cache, { recursive: true });
writeFileSync(join(cache, 'seeded'), '');
try {
  let legacyId;
  if (process.argv[3]) {
    const prior = await import(pathToFileURL(join(resolve(process.argv[3]), 'index.js')));
    const previous = prior.apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
    const oldBoss = previous.store.save({ handle: 'prior-boss', name: 'Prior boss', role: 'primary', sessionId: 'prior-home' });
    const oldEmployee = previous.store.save({ handle: 'past-assistant', name: 'Past assistant', sessionId: 'past-home' });
    const result = await defs.get('bot_send_message').execute({ to: oldEmployee.handle, text: 'retiredfixture' }, { agent: agent(oldBoss.sessionId) });
    legacyId = result.ticket.id;
    defs.clear(); hooks.clear(); agents.clear();
  }
  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  api.settings.save({ tickets: { maxWorking: 32 } });
  api.slots.setMax(32);
  const create = (handle, team, extra = {}) => api.store.save({ handle, team, name: handle, sessionId: 'home-' + handle, ...extra });
  const router = create('router', undefined, { role: 'primary' });
  const office = create('office-coordinator', 'custom-team', { lead: true });
  const member = create('wx-' + '1'.repeat(24), office.team);
  const clerk = create('office-clerk', office.team);
  const dev = create('engineering-manager', 'engineering', { lead: true });
  const tester = create('test-engineer', dev.team);
  const solo = create('solo', undefined);
  const home = agent(router.sessionId);
  const submit = (args, sender = home) => defs.get('bot_send_message').execute({ text: '请核对实际联系人后处理', ...args }, { agent: sender });
  const input = text => home.receive({ role: 'user', id: 'fixture', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  input('请查看已提供的联系人需求。');
  const send = await submit({ to: member.handle });
  assert.equal(send.to.id, office.id);
  const ticket = api.tickets.get(send.ticket.id);
  assert.equal(ticket.botId, office.id);
  assert.equal(ticket.requester.botId, router.id);
  assert.match(ticket.text, new RegExp(member.handle));
  assert.ok(ticket.text.startsWith('请核对实际联系人后处理'));
  assert.match(ticket.text, /Verify the subject and scope against the original request/);
  assert.equal(api.tickets.list({ botId: member.id }).length, 0);
  const work = agent(ticket.sessionId);
  const own = await submit({ to: member.handle }, work);
  assert.equal(own.ticket.botId, member.id);
  await submit({ status: 'progress', text: 'Checked scope' }, agent(api.tickets.get(own.ticket.id).sessionId));
  assert.equal(api.tickets.get(own.ticket.id).reports.at(-1).status, 'progress');
  const other = await submit({ to: clerk.id });
  assert.equal(other.to.id, office.id);
  assert.match(other.ticket.text ?? api.tickets.get(other.ticket.id).text, new RegExp(clerk.id));
  assert.equal((await submit({ to: office.handle })).to.id, office.id);
  await assert.rejects(submit({ to: member.id, text: ' ' }), /empty/);
  await assert.rejects(submit({ status: 'done', to: member.id }), /only for reports|authorized department head/);
  assert.equal((await submit({ to: tester.id })).to.id, dev.id);
  assert.equal((await submit({ to: dev.id })).to.id, dev.id);
  await assert.rejects(submit({ to: solo.id }), /authorized department head/);
  assert.equal((await submit({ ticket: ticket.id, text: 'Follow up on the assigned ticket' })).to.id, office.id);
  await assert.rejects(submit({ ticket: ticket.id, to: member.id }), /ticket|task|authorized department head/);
  const roster = api.store.list();
  const prompt = personaText(router, roster, { dispatcher: 'router', teamNames: { [office.team]: 'Renamed department' } });
  assert.ok(prompt.includes('@office-coordinator') && prompt.includes('@engineering-manager'));
  for (const hidden of [member, clerk, tester, solo]) assert.ok(!prompt.includes(hidden.handle), hidden.handle);
  const listTool = defs.get('bot_list');
  const directory = await listTool.execute({}, { agent: home });
  assert.deepEqual(directory.bots.map(bot => bot.id).sort(), [office.id, dev.id].sort());
  for (const hidden of [member, clerk, tester, solo]) assert.ok(!directory.text.includes(hidden.handle));
  assert.equal((await listTool.execute({}, { agent: agent(office.sessionId) })).bots.some(bot => bot.id === member.id), true);
  assert.ok(api.store.list().some(bot => bot.id === tester.id), 'management still has the full roster');
  await assert.rejects(submit({ to: 'unknown-fixture' }), error => /authorized department head/.test(error.message)
    && !error.message.includes(clerk.handle));
  const recall = defs.get('bot_recall');
  await assert.rejects(recall.execute({ ref: 'bot/' + member.handle }, { agent: home }), /no bot/);
  assert.equal((await recall.execute({ ref: 'bot/' + office.handle }, { agent: home })).bot.name, office.name);
  const previousHead = create('past-department-head', 'past-department', { lead: true });
  const historical = await submit({ to: previousHead.handle, text: 'retiredfixture' });
  api.store.save({ id: previousHead.id, lead: false });
  for (const id of [historical.ticket.id, legacyId].filter(Boolean)) {
    assert.ok(api.tickets.get(id), 'the human management store retains the original ticket');
    await assert.rejects(submit({ ticket: id, text: 'additional instruction' }), /historical task|department head/i);
    for (const action of ['retry', 'status', 'stop', 'close']) {
      await assert.rejects(defs.get('bot_ticket').execute({ id, action }, { agent: home }), /department heads/);
    }
    await assert.rejects(recall.execute({ ref: 'ticket/' + id }, { agent: home }), /no task|no ticket/i);
    const all = await recall.execute({ ref: 'tickets' }, { agent: home });
    assert.ok(!all.text.includes(id));
    const found = await defs.get('memory_search').execute({ query: 'retiredfixture' }, { agent: home });
    assert.ok(!found.tickets.includes(id));
    assert.ok(!found.text.includes('@past-'));
  }
  let mutations = 0;
  const catalog = [{ id: 'past-schedule', target: { kind: 'session', sessionId: previousHead.sessionId } }];
  services.schedule = { catalog: async () => catalog, edit: () => { mutations++; }, run: () => { mutations++; } };
  for (const action of ['update', 'run', 'pause', 'resume', 'delete']) {
    await assert.rejects(defs.get('bot_schedule').execute({ id: 'past-schedule', action }, { agent: home }), /department heads/);
  }
  assert.equal(mutations, 0);
  await assert.rejects(defs.get('bot_create').execute({ name: 'Ordinary specialist' }, { agent: home }), /department heads only/);
  assert.equal(departmentHead([dev, tester], tester).id, dev.id);
  assert.equal(departmentHead([member, dev], member), null);
  assert.equal(departmentHead([office, { ...clerk, lead: true }, member], member), null);
  assert.deepEqual(visibleColleagues([office, { ...clerk, lead: true }, member], router), []);
  api.store.save({ id: office.id, lead: false });
  await assert.rejects(submit({ to: clerk.id }), /authorized department head/);
  await assert.rejects(submit({ to: member.id }), /authorized department head/);
  const feishu = create('meegle', 'feishu-project', {
    lead: true,
    name: '飞书项目专员',
    bio: '负责飞书缺陷查询和开发节点记录',
  });
  const builder = create('builder', 'dev', { lead: true });
  api.settings.save({ teams: { 'feishu-project': { name: '飞书项目部', custom: true } } });
  const model = agent(feishu.sessionId);
  const body = '9000000041，9000000042修复这两个。先给方案，等我确认再改。另一个私有事项只留在当前聊天：fixture-private-context。';
  const firstInput = await api.panelSend(feishu, body);
  assert.equal(firstInput.message.ticket, undefined, 'the panel must never choose a worker based on user text');
  assert.equal(model.modes.at(-1), 'steer');
  assert.equal(model.session.snapshotEvents().at(-1).data.content.at(-1).text, body);
  assert.equal(api.tickets.list({ botId: builder.id }).length, 0, 'only a Bot tool call opens a handoff');
  const ownPrompt = personaText(feishu, api.store.list(), { tickets: true, teamNames: { [feishu.team]: '飞书项目部' } });
  assert.match(ownPrompt, /负责飞书缺陷查询和开发节点记录/);
  assert.match(ownPrompt, /本人岗位职责/);
  assert.match(ownPrompt, /执行工具前/);
  assert.match(ownPrompt, /职责外.*bot_send_message/);
  assert.match(ownPrompt, /自己派出的工单.*ticket/);
  const submitRepair = id => submit({
    to: builder.handle, title: '方案 #' + id, report_to: 'thread',
    text: '仅负责 #' + id + ' 的修复方案。用户原话要求先给方案，等确认再修改。'
  }, model);
  const firstHandoff = await submitRepair('9000000041');
  const firstJob = api.tickets.get(firstHandoff.ticket.id);
  assert.equal(firstJob.botId, builder.id);
  assert.equal(firstJob.requester.botId, feishu.id);
  assert.equal(firstJob.origin.said, undefined, 'local handoff does not copy the whole conversation');
  assert.equal(firstJob.origin.threadKey, `panel:${feishu.sessionId}`);
  assert.ok(agent(firstJob.sessionId).session.snapshotEvents().every(event => event.data.content
    .every(block => !block.text?.includes('fixture-private-context'))));
  const secondHandoff = await submitRepair('9000000042');
  assert.equal(api.tickets.get(secondHandoff.ticket.id).botId, builder.id);
  assert.notEqual(firstHandoff.ticket.id, secondHandoff.ticket.id);
  const elsewhere = api.tickets.create({
    title: 'A separate conversation',
    text: 'Work originating in another chat.',
    botId: dev.id,
    requester: { kind: 'session', sessionId: feishu.sessionId, botId: feishu.id },
    origin: { threadKey: 'panel:other-chat', who: 'the user' },
  });
  const worker = agent(firstJob.sessionId);
  const correction = '补充一下，第一条只分析影响，先不产出修复方案。';
  const changed = await api.panelSend(feishu, correction);
  assert.equal(changed.message.ticket, undefined, 'the current AI decides whether input corrects an active assignment');
  const context = model.session.snapshotEvents().at(-1).data.content;
  assert.ok(context.some(block => block.text.includes(firstJob.id) && block.text.includes(secondHandoff.ticket.id)));
  assert.ok(context.every(block => !block.text.includes(elsewhere.id)), 'the header contains tasks from this chat only');
  assert.equal(context.at(-1).text, correction);
  assert.equal(model.modes.at(-1), 'steer');
  const update = await submit({ ticket: firstJob.id, text: correction }, model);
  assert.equal(update.ticket.id, firstJob.id);
  assert.ok(worker.session.snapshotEvents().some(event => event.data.content.some(block => block.text.includes(correction))));
  assert.equal(worker.modes.at(-1), 'steer');
  assert.equal(api.tickets.list({ botId: builder.id }).length, 2);
  const quoted = api.store.log({ from: feishu.id, to: 'user', chat: feishu.id, kind: 'reply', text: '研发任务进展',
    ticket: firstJob.id, thread: `panel:${feishu.sessionId}` });
  const reply = await api.panelSend(feishu, '请在现有任务里补充测试范围。', { replyTo: quoted.id });
  assert.equal(reply.message.ticket, firstJob.id, 'a reply explicitly addressed to a ticket still reaches its worker');
  const reportThread = api.tickets.get(firstJob.id).showIn ?? firstJob.origin.threadKey;
  await submit({ status: 'done', text: '研发交付修复方案，只读核对完成。' }, worker);
  assert.ok(api.store.messages({ bot: feishu.id, roots: false }).some(row => row.ticket === firstJob.id
    && row.thread === reportThread && row.text === '研发交付修复方案，只读核对完成。'));

  await api.panelSend(api.store.get(router.id), '查本地索引状态。', { directPanel: true });
  const original = await submit({ to: dev.handle, text: '读本地索引状态。' + '旧任务背景。'.repeat(350), report_to: 'me' });
  const prior = api.tickets.get(original.ticket.id);
  await submit({ status: 'done', text: '第一次已核对。' }, agent(prior.sessionId));
  const nextSession = await api.newTopic(api.store.get(router.id), 'manual');
  for (const fn of hooks.get('session/event') ?? []) fn(agent(nextSession).session, { type: 'turn/start', seq: 1 });
  const current = await api.panelSend(api.store.get(router.id), '再看看，现在变了没有？', { directPanel: true });
  assert.notEqual(current.sessionId, home.session.id);
  const recheck = await submit({ ticket: prior.id, text: '重读本地索引并报告现在的值。', report_to: 'me' }, agent(current.sessionId));
  const fresh = api.tickets.get(recheck.ticket.id);
  assert.notEqual(fresh.id, prior.id, 'a new Panel topic must receive the recheck in its own task');
  assert.equal(fresh.requester.sessionId, current.sessionId);
  assert.equal(fresh.botId, dev.id);
  assert.equal(fresh.origin.threadKey, 'panel:' + current.sessionId);
  assert.ok(fresh.text.indexOf('不授权重做旧操作') < fresh.text.indexOf('旧任务背景'));
  assert.ok(fresh.text.length < 800);
  assert.equal(api.tickets.get(prior.id).ended.outcome, 'done');
  assert.equal((await submit({ ticket: prior.id, text: '重试同一条当前追问。' }, agent(current.sessionId))).ticket.id, fresh.id);
  assert.equal(fresh.relay, true);
  await submit({ status: 'done', text: '新主题查到的新值。' }, agent(fresh.sessionId));
  assert.ok(agent(current.sessionId).session.snapshotEvents().some(event =>
    event.data.content.some(block => block.text.includes('新主题查到的新值。'))));
  assert.equal(api.tickets.get(prior.id).reports.length, 1);

  const nextCheck = await api.newTopic(api.store.get(router.id), 'manual');
  for (const fn of hooks.get('session/event') ?? []) fn(agent(nextCheck).session, { type: 'turn/start', seq: 1 });
  await api.panelSend(api.store.get(router.id), '重新核对索引。', { directPanel: true });
  rejectNewTask = true;
  const originalFailure = await submit({ ticket: prior.id, text: '读状态。' }, agent(nextCheck));
  const repeatFailure = await submit({ ticket: prior.id, text: '再试这条。' }, agent(nextCheck));
  assert.equal(originalFailure.stage, 'failed');
  assert.equal(repeatFailure.ticket.id, originalFailure.ticket.id);
  assert.equal(repeatFailure.ok, false);
  assert.match(repeatFailure.text, /could not start/);

  console.log('Verified department-head routing and discovery, delegation, legacy tickets, schedules, management and report scope.');
} finally { rmSync(dir, { recursive: true, force: true }); }
