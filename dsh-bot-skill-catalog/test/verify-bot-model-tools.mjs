import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const directory = mkdtempSync(join(tmpdir(), 'bots-model-tools-'));
process.env.DSH_HOME = directory;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('This fixture is offline'); };

try {
  const { apply, TOOL_NAMES } = await import(pathToFileURL(join(pkg, 'index.js')));
  const nativeTools = process.env.DSH_TEST_NATIVE_TOOLS
    ? await import(pathToFileURL(process.env.DSH_TEST_NATIVE_TOOLS)) : undefined;
  const standard = { provider: 'codex-cli', model: 'fixture-sol', reasoningEffort: 'high' };
  const fast = { ...standard, provider: 'codex-cli-fast' };
  const fastRequest = { ...standard, speed: 'fast' };
  const standardOnly = { provider: 'codex-cli', model: 'fixture-standard-only', reasoningEffort: 'low' };
  const models = new Map([
    [standard.provider, new Map([[standard.model, ['low', 'high']], [standardOnly.model, ['low']]])],
    [fast.provider, new Map([[fast.model, ['low', 'high']]])],
  ]);
  const agents = new Map();
  const listeners = new Map();
  const tools = new Map();

  function agent(id) {
    if (agents.has(id)) return agents.get(id);
    const events = [];
    const selections = [];
    const session = { id, snapshotEvents: () => events };
    const emit = (type, data) => {
      const event = { type, data, seq: events.length + 1, time: Date.now() };
      events.push(event);
      for (const listener of listeners.get('session/event') ?? []) listener(session, event);
    };
    const receive = data => emit('user/message', data);
    const instance = { session, emit, status: 'idle', pending: [], ctx: { get() {} }, selections,
      model: { select(value) { selections.push(structuredClone(value)); }, current: () => selections.at(-1) },
      steer: receive, inject: receive, followup: receive };
    agents.set(id, instance);
    return instance;
  }

  const services = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    sessionController: { resolveAgent: async id => ({ agent: agent(id) }) },
    llm: {
      listProviders: () => Array.from(models.keys(), id => ({ id, name: id })),
      async listModels(provider) { return Array.from(models.get(provider) ?? [], ([id]) => ({ provider, id, name: id })); },
      async resolveModelInfo(provider, id) {
        const efforts = models.get(provider)?.get(id);
        assert.ok(efforts, 'only registered model metadata may be requested');
        return { provider, id, reasoning: { efforts: efforts.map(id => ({ id, name: id })), defaultEffort: efforts[0] } };
      },
    },
  };
  const ctx = {
    get: name => services[name],
    on(name, fn) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
    effect(fn, label) { if (label === 'bots: tools') fn(); },
    tools: { register(tool) {
      if (['bot_create', 'bot_update', 'bot_list', 'bot_model'].includes(tool.name)) nativeTools?.defineTool(tool);
      tools.set(tool.name, tool);
    } },
  };
  const cache = join(directory, 'cache/bots');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'seeded'), '');

  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  assert.ok(tools.has('bot_model'), 'the host registers a catalog and model-management tool');
  assert.ok(TOOL_NAMES.includes('bot_model'), 'the model-management tool is available through the Bot catalog');
  const bossBot = api.store.save({ name: 'Fixture dispatcher', handle: 'atlas', role: 'primary', sessionId: 'home-atlas', model: standard });
  const dev = api.routes['teams/create'].post({ name: 'Fixture engineering' }).team.id;
  const ops = api.routes['teams/create'].post({ name: 'Fixture operations' }).team.id;
  const save = (handle, team, fields = {}) => api.store.save({ name: handle, handle, team, sessionId: `home-${handle}`, model: standard, ...fields });
  const leadBot = save('engineering-lead', dev, { lead: true });
  const workerBot = save('engineering-specialist', dev);
  const otherLead = save('operations-lead', ops, { lead: true });
  const otherBot = save('operations-specialist', ops, { model: standardOnly });
  const invoke = (name, caller, args) => tools.get(name).execute(args, { agent: caller });
  const modelFor = bot => api.store.get(bot.id).model;
  async function directTurn(bot, text) {
    const caller = agent(bot.sessionId);
    caller.emit('turn/start', {});
    await api.request('POST', 'send', { to: bot.id, text });
    return caller;
  }
  const finish = caller => caller.emit('turn/end', { reason: { kind: 'completed' } });

  async function mustRefuse(operation, message) {
    const snapshot = () => api.store.list().map(({ id, name, model }) => ({ id, name, model }));
    const before = snapshot();
    let refused;
    try { refused = (await operation())?.ok === false; }
    catch (error) { refused = error instanceof Error && Boolean(error.message); }
    assert.equal(refused, true, message);
    assert.deepEqual(snapshot(), before, message);
  }

  const boss = await directTurn(bossBot, '查询模型并将测试研发部门切到快速档。');
  const catalog = await invoke('bot_model', boss, {});
  assert.equal(catalog.ok, true);
  assert.match(JSON.stringify(catalog), /codex-cli-fast/);
  assert.match(JSON.stringify(catalog), /fixture-standard-only/);
  const readTeam = await invoke('bot_model', boss, { team: dev });
  assert.equal(readTeam.ok, true);
  assert.match(JSON.stringify(readTeam), /engineering-specialist/);
  assert.doesNotMatch(JSON.stringify(readTeam), /operations-specialist/);
  const openHome = agent(workerBot.sessionId);
  const batch = await invoke('bot_model', boss, { team: dev, model: fastRequest });
  assert.equal(batch.ok, true);
  assert.deepEqual(modelFor(leadBot), fast);
  assert.deepEqual(modelFor(workerBot), fast);
  assert.deepEqual(openHome.selections.at(-1), fast, 'the already-open home must receive the new selection');
  assert.deepEqual(modelFor(otherBot), standardOnly);
  const individual = await invoke('bot_model', boss, { bot: leadBot.handle });
  assert.equal(individual.ok, true);
  assert.match(individual.text, /fixture-sol/);
  assert.match(individual.text, /high/);
  const list = await invoke('bot_list', boss, {});
  assert.match(list.text, /fixture-sol/);
  assert.match(list.text, /high/);
  assert.match(list.text, /codex-cli-fast|fast|快速/i);
  await mustRefuse(() => invoke('bot_model', boss, { team: dev, model: { ...standard, reasoningEffort: 'unsupported' } }), 'unsupported effort leaves every team member unchanged');
  await mustRefuse(() => invoke('bot_model', boss, { team: dev, model: { ...standardOnly, speed: 'fast' } }), 'unsupported speed leaves every team member unchanged');
  await mustRefuse(() => invoke('bot_model', boss, { bot: leadBot.handle, team: dev, model: standard }), 'targets are mutually exclusive');
  await invoke('bot_model', boss, { bot: workerBot.handle, model: { ...standard, speed: 'standard' } });
  const mixed = await invoke('bot_model', boss, { team: dev, model: { ...standard, reasoningEffort: 'low' } });
  assert.equal(mixed.ok, true);
  assert.deepEqual(modelFor(leadBot), { ...fast, reasoningEffort: 'low' });
  assert.deepEqual(modelFor(workerBot), { ...standard, reasoningEffort: 'low' });
  const brokenHome = agent(leadBot.sessionId);
  const select = brokenHome.model.select;
  brokenHome.model.select = () => { throw new Error('fixture: unavailable live session'); };
  const sync = await invoke('bot_model', boss, { team: dev, model: fastRequest });
  brokenHome.model.select = select;
  assert.equal(sync.ok, true, 'both model settings are saved even if one live session needs to retry sync');
  assert.equal(sync.bots.find(bot => bot.id === leadBot.id).pendingSync, true);
  assert.deepEqual(openHome.selections.at(-1), fast, 'the other home synchronizes');

  const listModels = services.llm.listModels;
  let release, entered;
  const checking = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  services.llm.listModels = async (provider) => {
    entered();
    await resume;
    return listModels(provider);
  };
  const correction = mustRefuse(() => invoke('bot_model', boss, { team: dev, model: { ...standard, speed: 'standard' } }), 'a newer instruction within the same turn invalidates the first request');
  await checking;
  await api.request('POST', 'send', { to: bossBot.id, text: '先别改。' });
  release();
  await correction;
  services.llm.listModels = listModels;
  const freshCheck = new Promise(resolve => { entered = resolve; });
  const nextResume = new Promise(resolve => { release = resolve; });
  services.llm.listModels = async (provider) => {
    entered();
    await nextResume;
    return listModels(provider);
  };
  await api.request('POST', 'send', { to: bossBot.id, text: '把测试组切到标准。' });
  const queuedCorrection = mustRefuse(() => invoke('bot_model', boss, { team: dev, model: { ...standard, speed: 'standard' } }), 'a user instruction queued for the next step cancels the pending setting');
  await freshCheck;
  const steer = boss.steer;
  boss.inbox = { nextStep: [], nextTurn: [] };
  boss.steer = message => boss.inbox.nextStep.push(message);
  await api.request('POST', 'send', { to: bossBot.id, text: '取消，保持原设置。' });
  assert.equal(boss.inbox.nextStep.length, 1);
  release();
  await queuedCorrection;
  boss.steer = steer;
  boss.inbox = undefined;
  services.llm.listModels = listModels;
  finish(boss);
  await mustRefuse(() => invoke('bot_model', boss, { team: dev, model: standard }), 'the ended direct Panel turn cannot authorize later changes');

  const lead = await directTurn(leadBot, '为本部门新建执行 Bot，并调整本部门的模型。');
  const created = await invoke('bot_create', lead, { name: 'Fixture new specialist', handle: 'new-engineer', model: fastRequest });
  assert.equal(created.ok, true);
  assert.deepEqual(modelFor(api.store.find('new-engineer')), fast);
  await mustRefuse(() => invoke('bot_update', lead, { bot: workerBot.handle, team: ops, model: fastRequest }), 'model and cross-team role changes cannot be combined');
  const updated = await invoke('bot_update', lead, { bot: workerBot.handle, model: { ...standard, speed: 'standard' } });
  assert.equal(updated.ok, true);
  assert.deepEqual(modelFor(workerBot), standard);
  assert.deepEqual(openHome.selections.at(-1), standard);
  const changedTeam = await invoke('bot_model', lead, { team: dev, model: { ...standard, speed: 'standard' } });
  assert.equal(changedTeam.ok, true);
  assert.deepEqual(modelFor(leadBot), standard);
  await mustRefuse(() => invoke('bot_model', lead, { team: ops, model: fastRequest }), 'a lead cannot edit another department');
  await mustRefuse(() => invoke('bot_update', lead, { bot: otherBot.handle, model: fastRequest }), 'an individual update cannot bypass the department boundary');
  await mustRefuse(() => invoke('bot_update', lead, { bot: workerBot.handle, name: 'Invalid rename', model: { ...standard, reasoningEffort: 'unsupported' } }), 'an invalid model prevents other fields in the same update from being saved');
  await mustRefuse(() => invoke('bot_create', lead, { name: 'Fixture invalid model', model: { ...standard, model: 'unregistered-model' } }), 'invalid model fails before creating a Bot');
  finish(lead);

  const worker = await directTurn(workerBot, '尝试修改部门模型。');
  await mustRefuse(() => invoke('bot_model', worker, { team: dev, model: fastRequest }), 'a specialist cannot change team models');
  await mustRefuse(() => invoke('bot_update', worker, { bot: leadBot.handle, model: fastRequest }), 'a specialist cannot change a coworker’s model');
  finish(worker);

  const personal = agent('personal-root');
  personal.emit('turn/start', {});
  personal.emit('user/message', { id: 'fixture-personal', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '将测试运营部切到快速模式。' }] });
  await mustRefuse(() => invoke('bot_model', personal, { team: ops, model: fastRequest }), 'an unowned session cannot configure a department');
  assert.deepEqual(modelFor(otherLead), standard);
  assert.deepEqual(modelFor(otherBot), standardOnly);
  assert.deepEqual(modelFor(workerBot), standard);
  console.log('Verified model discovery, creation, update, current session selection, batch validation and department permissions.');
} finally {
  globalThis.fetch = originalFetch;
  rmSync(directory, { recursive: true, force: true });
}
