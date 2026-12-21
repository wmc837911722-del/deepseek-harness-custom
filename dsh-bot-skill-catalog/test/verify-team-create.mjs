import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const homeDir = mkdtempSync(join(tmpdir(), 'bots-team-create-'));
process.env.DSH_HOME = homeDir;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('This fixture is offline'); };

try {
  const { apply, TOOL_NAMES } = await import(pathToFileURL(join(pkg, 'index.js')));
  const { personaText } = await import(pathToFileURL(join(pkg, 'lib/prompt.mjs')));
  const { createSettings, normalizeTeamMeta } = await import(pathToFileURL(join(pkg, 'lib/settings.mjs')));
  const nativeTools = process.env.DSH_TEST_NATIVE_TOOLS
    ? await import(pathToFileURL(process.env.DSH_TEST_NATIVE_TOOLS)) : undefined;
  const tools = new Map();
  const agents = new Map();
  const listeners = new Map();

  function agent(id) {
    if (agents.has(id)) return agents.get(id);
    const events = [];
    const session = { id, snapshotEvents: () => events };
    const emit = (type, data) => {
      const event = { type, data, seq: events.length + 1, time: Date.now() };
      events.push(event);
      for (const fn of listeners.get('session/event') ?? []) fn(session, event);
    };
    const receive = data => emit('user/message', data);
    const instance = { session, emit, receive, status: 'idle', pending: [], ctx: { get() {} },
      steer: receive, inject: receive, followup: receive };
    agents.set(id, instance);
    return instance;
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
    effect(fn, label) { if (label === 'bots: tools') fn(); },
    tools: { register(tool) {
      if (tool.name === 'bot_create_team') nativeTools?.defineTool(tool);
      tools.set(tool.name, tool);
    } },
  };
  const cache = join(homeDir, 'cache/bots');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'seeded'), '');

  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  const createTeam = tools.get('bot_create_team');
  assert.ok(createTeam, 'the host registers a department creation tool');
  assert.ok(TOOL_NAMES.includes('bot_create_team'), 'the tool is available through the Bot catalog');
  const bossBot = api.store.save({ name: 'Fixture dispatcher', handle: 'atlas', role: 'primary', sessionId: 'home-atlas' });
  const workerBot = api.store.save({ name: 'Fixture worker', handle: 'worker', sessionId: 'home-worker' });
  const boss = agent(bossBot.sessionId);
  const worker = agent(workerBot.sessionId);
  const invoke = async (caller, name, fields = {}) => createTeam.execute({ name, ...fields }, { agent: caller });
  const sendPanel = (bot, text) => api.request('POST', 'send', { to: bot.id, text });
  const teams = async () => (await api.request('GET', 'state')).teams;
  const begin = caller => caller.emit('turn/start', {});
  const finish = caller => caller.emit('turn/end', { reason: { kind: 'completed' } });

  async function refuses(caller, name) {
    const before = await teams();
    let response;
    try {
      response = await invoke(caller, name, { staffing: 'empty' });
    } catch (error) {
      assert.match(String(error.message), /user|panel|dispatcher|primary|部门|团队|总经理|调度者|用户|对话|面板|本人/i);
    }
    assert.notEqual(response?.ok, true);
    assert.deepEqual(await teams(), before, 'the denied call leaves the department roster as it was');
  }

  await refuses(boss, 'No current Panel input');
  await sendPanel(bossBot, '请创建没有当前执行轮次的测试部。');
  await refuses(boss, 'Recorded Panel input without a native turn');
  begin(worker);
  await sendPanel(workerBot, '请创建职员测试部');
  await refuses(worker, 'Worker attempted department');
  finish(worker);

  begin(boss);
  await sendPanel(bossBot, '请创建 Fixture Media，负责写稿和润色，只设负责人。');
  const originalMembership = api.store.list().map(({ id, team, lead }) => ({ id, team, lead }));
  const made = await invoke(boss, 'Fixture Media', { staffing: 'lead_only', description: '写稿和润色', color: '#335577' });
  assert.equal(made.ok, true);
  assert.ok(made.team.id);
  assert.equal(made.team.name.zh, 'Fixture Media');
  assert.equal(made.team.tagline.zh, '写稿和润色');
  assert.equal(made.team.color, '#335577');
  assert.deepEqual(made.team.members, []);
  assert.equal(made.team.lead, null);
  assert.deepEqual(api.store.list().map(({ id, team, lead }) => ({ id, team, lead })), originalMembership);

  const duplicate = await invoke(boss, '  fixture   media  ', { staffing: 'lead_only', description: 'duplicate retry', color: '#884422' });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.created, false);
  assert.deepEqual(duplicate.team, made.team);
  assert.equal((await teams()).filter(team => team.name.zh.toLowerCase() === 'fixture media').length, 1);

  const panelInput = boss.session.snapshotEvents().findLast(event => event.type === 'user/message')?.data;
  assert.match(panelInput?.id, /^bots:panel:p[a-z0-9]{8}$/);
  const arbitrary = agent('unowned-session');
  begin(arbitrary);
  arbitrary.receive(panelInput);
  await refuses(arbitrary, 'Unowned session attempted department');

  const helper = agent('dispatcher-helper');
  helper.session.header = { origin: 'subagent', parentSession: boss.session.id };
  begin(helper);
  helper.receive(panelInput);
  await refuses(helper, 'Inherited dispatcher attempted department');

  const createBot = tools.get('bot_create');
  const leadByName = await createBot.execute({ name: 'Fixture Media Lead', handle: 'media-lead', team: 'Fixture Media', lead: true }, { agent: boss });
  assert.equal(leadByName.ok, true);
  assert.equal((await teams()).find(team => team.id === made.team.id).lead, leadByName.bot.id);

  finish(boss);
  await refuses(boss, 'Completed Panel turn cannot create');

  begin(boss);
  await api.panelSend(bossBot, '内部路由转发的创建测试。');
  await refuses(boss, 'Internal panel delivery cannot create without user composer provenance');
  finish(boss);

  begin(boss);
  const beforeBoard = boss.session.snapshotEvents().length;
  await api.request('POST', 'needs/create', { title: '看板转派的创建测试', start: true });
  assert.ok(boss.session.snapshotEvents().slice(beforeBoard).some(event => event.type === 'user/message'),
    'the board submitted an input to the dispatcher');
  await refuses(boss, 'Board and automatic need submissions cannot create');
  finish(boss);

  begin(boss);
  boss.receive({ role: 'user', source: { kind: 'user', rpcId: 'fixture-rpc' }, id: 'fixture-rpc',
    content: [{ type: 'text', text: '请创建外部请求测试部' }] });
  await refuses(boss, 'External request after old Panel input');
  finish(boss);

  begin(boss);
  await sendPanel(bossBot, '请看一下 Fixture Media。');
  boss.receive({ role: 'user', source: { kind: 'schedule' }, id: 'fixture-scheduled',
    content: [{ type: 'text', text: '请创建定时请求测试部' }] });
  await refuses(boss, 'Mixed scheduled request');
  finish(boss);

  begin(boss);
  boss.receive({ role: 'user', source: { kind: 'agent-message' }, id: 'fixture-relay',
    content: [{ type: 'text', text: '请创建转派请求测试部' }] });
  await sendPanel(bossBot, '请继续看一下。');
  await refuses(boss, 'Mixed relayed request');
  finish(boss);

  begin(boss);
  await sendPanel(bossBot, '请创建 Fixture Editorial，只设负责人。');
  const editorial = await invoke(boss, 'Fixture Editorial', { staffing: 'lead_only' });
  assert.equal(editorial.ok, true);
  const leadById = await createBot.execute({ name: 'Fixture Editorial Lead', handle: 'editorial-lead', team: editorial.team.id, lead: true }, { agent: boss });
  assert.equal(leadById.ok, true);
  assert.equal((await teams()).find(team => team.id === editorial.team.id).lead, leadById.bot.id);
  finish(boss);

  api.store.patch(leadById.bot.id, { sessionId: 'editorial-home' });
  const original = structuredClone(api.store.list());
  const positions = [
    { name: '选题策划', responsibility: '调研受众并选择主题', deliverable: '选题清单' },
    { name: '内容编辑', responsibility: '根据选题撰写文章', deliverable: '可审阅的初稿' },
    { name: '独立审校', responsibility: '独立核实稿件中的事实和引文', deliverable: '审校记录' },
  ];
  begin(boss);
  await sendPanel(bossBot, '请组建内容部，分别安排选题、写稿、独立审校。');
  const dept = '内容部';
  const before = structuredClone(api.settings.get().teams);
  const prompt = personaText(bossBot, original, { dispatcher: 'router', tickets: true });
  assert.match(prompt, /新建部门与分工/);
  assert.match(prompt, /multi_scope/);
  assert.doesNotMatch(prompt, /明确要求新建部门时，直接调用/);
  assert.ok(createTeam.parameters.staffing.required);
  assert.equal(createTeam.parameters.positions.items.properties.deliverable.required, true);
  async function rejectPlan(fields) {
    await assert.rejects(invoke(boss, dept, fields));
    assert.deepEqual(api.settings.get().teams, before, 'an invalid plan must not leave a department behind');
    assert.deepEqual(api.store.list(), original, 'an invalid plan must not change any Bot');
  }
  await rejectPlan({});
  await rejectPlan({ staffing: 'invalid' });
  for (const staffing of ['empty', 'lead_only']) await rejectPlan({ staffing, positions });
  await rejectPlan({ staffing: 'single_scope', positions: [] });
  await rejectPlan({ staffing: 'single_scope', positions });
  await rejectPlan({ staffing: 'multi_scope', positions: positions.slice(0, 1) });
  for (const field of ['name', 'responsibility', 'deliverable']) {
    for (const value of ['   ', positions[0][field]]) {
      await rejectPlan({ staffing: 'multi_scope', positions: [positions[0], { ...positions[1], [field]: value }] });
    }
  }

  await rejectPlan({ staffing: 'multi_scope', positions: [positions[0], { ...positions[1], name: ' 选 题 策 划 ' }] });
  await rejectPlan({ staffing: 'multi_scope', positions: Array.from({ length: 75 }, (_, i) => ({
    name: '岗位' + i, responsibility: '工作'.repeat(145) + i, deliverable: '成果'.repeat(145) + i,
  })) });
  const planned = await invoke(boss, dept, { staffing: 'multi_scope', positions });
  assert.equal(planned.created, true);
  assert.deepEqual(planned.team.members, [], 'a plan does not itself appoint staff');
  const team = planned.team.id;
  const reload = () => createSettings(cache).get().teams[team];
  assert.deepEqual(reload().initialPlan, { staffing: 'multi_scope', positions });
  assert.equal(normalizeTeamMeta({ name: 'X', custom: true, initialPlan: { positions: 'bad' } }).initialPlan, undefined);
  const head = await createBot.execute({ name: '内容负责人', handle: 'content-head', team, lead: true }, { agent: boss });
  assert.ok(head.ok);
  assert.match(head.text, /bot_send_message/);
  for (const position of positions) {
    assert.ok(planned.text.includes(position.name), 'the dispatcher can see each planned position');
    assert.ok(head.text.includes(position.name), 'the next step hands all positions to the head');
  }
  await assert.rejects(createBot.execute({ team, name: positions[0].name }, { agent: boss }), /department heads only/);
  const status = () => tools.get('bot_list').execute({}, { agent: boss });
  assert.match((await status()).text, /0\/3/);
  const dispatch = await tools.get('bot_send_message').execute({
    to: head.bot.handle, text: '请按已确定的初始规划组建本部，逐岗核对并回报。',
  }, { agent: boss });
  const hireTask = api.tickets.get(dispatch.ticket.id);
  assert.equal(hireTask.botId, head.bot.id);
  for (const pos of positions) assert.ok(!hireTask.text.includes(pos.deliverable));
  finish(boss);
  const headBot = api.store.get(head.bot.id);
  assert.ok(hireTask.sessionId);
  const headAgent = agent(hireTask.sessionId);
  const planFor = async caller => (await tools.get('bot_list').execute({}, { agent: caller })).text;
  const ownList = await planFor(headAgent);
  for (const pos of positions) {
    for (const field of Object.values(pos)) assert.ok(ownList.includes(field), 'a short delegation can recover the role brief');
  }
  assert.ok(!(await planFor(worker)).includes(positions[0].deliverable));
  assert.ok(!(await planFor(agent('editorial-home'))).includes(positions[0].deliverable));
  assert.match(personaText(headBot, api.store.list(), { plannedTeam: true, ticket: hireTask }), /本部逐岗建立不同 Bot/);
  assert.doesNotMatch(personaText(headBot, api.store.list(), { ticket: hireTask }), /本部逐岗建立不同 Bot/);
  for (const [index, position] of positions.entries()) {
    const specialist = await createBot.execute({
      team, name: position.name, handle: 'content-specialist-' + index,
      bio: position.responsibility, persona: position.responsibility + '，交付' + position.deliverable,
    }, { agent: headAgent });
    assert.ok(specialist.ok);
    assert.equal(api.store.get(specialist.bot.id).createdBy, headBot.id);
    const report = await status();
    assert.ok(report.text.includes((index + 1) + '/3'));
    assert.ok(!report.bots.some(b => b.id === specialist.bot.id), 'specialists stay outside dispatcher directory');
  }
  const members = api.store.list().filter(bot => bot.team === team);
  assert.deepEqual(members.filter(bot => bot.lead).map(bot => bot.id), [headBot.id]);
  assert.deepEqual(members.filter(bot => !bot.lead).map(bot => bot.name).sort(), positions.map(p => p.name).sort());
  assert.equal(new Set(members.map(bot => bot.id)).size, positions.length + 1);
  assert.ok(members.every(bot => bot.model === null), 'planning must not introduce hardcoded models');

  begin(boss);
  await sendPanel(bossBot, '重试创建内容部。');
  const priorTeams = structuredClone(api.settings.get().teams);
  const priorBots = structuredClone(api.store.list());
  const retry = await invoke(boss, dept, { staffing: 'lead_only', description: '不要覆盖原计划' });
  assert.equal(retry.created, false);
  assert.equal(retry.team.id, team);
  assert.deepEqual(api.settings.get().teams, priorTeams, 'same-name retries preserve the original team');
  assert.deepEqual(api.store.list(), priorBots, 'same-name retries keep all existing staff');
  finish(boss);

  begin(boss);
  await sendPanel(bossBot, '请只建一个空部门，叫筹备部。');
  const empty = await invoke(boss, '筹备部', { staffing: 'empty' });
  assert.equal(empty.created, true);
  assert.deepEqual(empty.team.members, []);
  assert.equal(empty.team.lead, null);
  finish(boss);

  begin(boss);
  await sendPanel(bossBot, '请创建选题部，除负责人外只设一个选题策划。');
  const single = await invoke(boss, '选题部', { staffing: 'single_scope', positions: positions.slice(0, 1) });
  assert.equal(single.created, true);
  assert.ok(single.text.includes(positions[0].name));
  finish(boss);
  assert.deepEqual(api.store.list(), priorBots, 'creating departments does not automatically create Bots');
  assert.deepEqual(original.map(bot => api.store.get(bot.id)), original, 'no pre-existing staff were edited');

  // A role can change while bot_list waits for the schedule catalog.
  let release;
  services.schedule = { catalog: () => new Promise(resolve => { release = resolve; }) };
  const pending = tools.get('bot_list').execute({}, { agent: worker });
  assert.equal(typeof release, 'function');
  api.store.setPrimary(workerBot.id);
  release([]);
  const promotedView = await pending;
  assert.ok(promotedView.bots.length);
  assert.ok(promotedView.bots.every(b => api.store.get(b.id).lead === true));
  assert.ok(!promotedView.text.includes(positions[0].deliverable));
  console.log('Verified staffing plans, separate specialist hires, idempotent retries, Panel authorization and lead assignment.');
} finally {
  globalThis.fetch = originalFetch;
  rmSync(homeDir, { recursive: true, force: true });
}
