import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const home = mkdtempSync(join(tmpdir(), 'new-bot-models-'));
const cache = join(home, 'cache/bots');
process.env.DSH_HOME = home;
const { apply } = await import(pathToFileURL(join(pkg, 'index.js')));
const { createStore } = await import(pathToFileURL(join(pkg, 'lib/store.mjs')));
const { personaText } = await import(pathToFileURL(join(pkg, 'lib/prompt.mjs')));

const fastChoice = { provider: 'codex-cli-fast', model: 'fixture-fast', reasoningEffort: 'high' };
const custom = { provider: 'fixture', model: 'fixture-other', reasoningEffort: 'medium' };

function fixture() {
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'seeded'), '');
  const definitions = new Map();
  const ctx = {
    on() {},
    get() {},
    effect(fn, label) { if (label === 'bots: tools') fn(); },
    tools: { register(tool) { definitions.set(tool.name, tool); } },
  };
  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  const save = async (input) => {
    const result = await api.routes.save.post({ bot: input });
    assert.ok(result.ok, result.reason);
    return api.store.get(result.bot.id);
  };
  const hire = async (by, input) => {
    const updated = api.store.save({ id: by.id, sessionId: 'home-' + by.handle });
    const agent = { session: { id: updated.sessionId }, ctx: { get() {} } };
    const result = await definitions.get('bot_create').execute(input, { agent });
    assert.ok(result.ok);
    return api.store.find(input.handle);
  };
  return { api, save, hire };
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Offline fixture'); };
try {
  const { api, save, hire } = fixture();
  const boss = await save({ name: '软件架构师', handle: 'first' });
  assert.equal(boss.role, 'primary');
  assert.deepEqual(boss.model, null, 'implicit first dispatcher inherits the current default');
  const assertDutyPolicy = bot => assert.equal(
    personaText(bot, [bot]).split('## 系统职责与转派规则').length - 1, 1,
    'every new bot receives exactly one shared duty policy',
  );
  assertDutyPolicy(boss);
  const group = api.routes['teams/create'].post({ name: '模型验收部', description: '培训与顾问' }).team;
  const lead = await hire(boss, { name: 'Fixture lead', handle: 'lead', team: group.id, lead: true });
  assert.deepEqual(lead.model, null, 'dispatcher-created department lead inherits');
  assertDutyPolicy(lead);
  assert.deepEqual((await hire(lead, { name: '高级软件架构师', handle: 'fixture-architect' })).model, null);
  assert.deepEqual((await hire(lead, { name: '前端开发工程师', handle: 'fixture-frontend' })).model, null);
  assert.deepEqual((await save({ name: '软件测试工程师', handle: 'test' })).model, null);
  assert.deepEqual((await save({ name: '代码审查工程师', handle: 'fixture-review' })).model, null);
  assert.deepEqual((await save({ name: '董事长助理 · 联系人', handle: 'wx-fixture', model: fastChoice })).model, fastChoice);
  assert.deepEqual((await save({ name: '软件架构师', handle: 'edited-model', model: custom })).model, custom);
  assert.equal((await save({ name: 'Default by choice', handle: 'choose-session-model', model: null })).model, null);
  assert.deepEqual((await save({ name: 'Custom lead', handle: 'custom-lead', team: group.id, lead: true, model: custom })).model, custom);

  const legacy = createStore(cache).save({ name: 'Legacy worker', handle: 'legacy' });
  assert.equal(legacy.model, null);
  assert.equal((await save({ id: legacy.id, bio: 'Edited legacy profile' })).model, null);
  const worker = await save({ name: 'New worker', handle: 'worker' });
  assertDutyPolicy(worker);
  assertDutyPolicy({ ...worker, persona: '原有人设\n\n## 共同职责与转派规则\n旧版规则。' });
  await save({ id: worker.id, model: custom });
  assert.deepEqual((await save({ id: worker.id, bio: 'Edited without model selection' })).model, custom);
  assert.deepEqual(createStore(cache).get(worker.id).model, custom);
  assert.equal((await save({ id: worker.id, model: null })).model, null, 'explicitly resetting an existing model still works');

  for (const lang of ['en', 'zh']) {
    if (lang === 'zh') {
      for (const member of api.store.list().filter(bot => bot.team === 'dev')) api.store.remove(member.id);
    }
    const team = await api.routes['teams/hire'].post({ id: 'dev', lang });
    const template = handle => team.bots.find(bot => bot.handle === handle);
    const spec = JSON.parse(readFileSync(new URL('../../profiles/bot-teams/development/team.json', import.meta.url)));
    for (const { handle, model } of spec.bots) {
      const { provider, model: id, reasoningEffort } = model;
      assert.deepEqual(template(handle).model, { provider, model: id, reasoningEffort });
    }
    for (const member of team.bots) assertDutyPolicy(member);
  }
  const next = await save({ name: '软件架构师', handle: 'next-dispatcher' });
  assert.deepEqual(next.model, null);
  assert.ok(api.routes.primary.post({ id: next.id }).ok, 'desktop can appoint a freshly created dispatcher');
  assert.equal(api.store.primary().id, next.id);
  assert.deepEqual(api.store.get(next.id).model, null, 'a promotion preserves inheritance');
  await save({ id: next.id, model: custom });
  assert.ok(api.routes.primary.post({ id: next.id }).ok);
  assert.deepEqual(api.store.get(next.id).model, custom, 'reselecting the current dispatcher preserves its custom model');
  const viaSave = await save({ name: '代码审查工程师', handle: 'save-dispatcher', model: fastChoice });
  assert.deepEqual((await save({ id: viaSave.id, role: 'primary' })).model, fastChoice);
  assert.deepEqual(createStore(cache).get(next.id).model, custom, 'a former dispatcher retains its saved selection');
  console.log('PASS current model inheritance across desktop creation and appointment, dispatcher/leader tool creation and both department-template languages; explicit and legacy choices preserved');
} finally {
  globalThis.fetch = originalFetch;
  rmSync(home, { recursive: true, force: true });
}
