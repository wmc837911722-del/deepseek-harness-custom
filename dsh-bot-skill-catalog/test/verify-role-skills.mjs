import assert from 'node:assert/strict';
import { accessSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os, { homedir, tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const fixture = mkdtempSync(join(tmpdir(), 'dsh-role-skills-'));
process.env.DSH_HOME = fixture;
const originalHomedir = os.homedir;
const originalProjectSkills = process.env.DSH_PROJECT_SKILLS_DIR;
os.homedir = () => join(fixture, 'home');
syncBuiltinESMExports();
process.env.DSH_PROJECT_SKILLS_DIR = join(fixture, 'example-project/.agents/skills');
function fixtureSkill(name, directory) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Synthetic ${name} skill\n---\nLocal fixture guidance.\n`);
}
for (const name of [
  'architecture-designer', 'agent-architect', 'diagnosing-bugs', 'data-integrity-testing',
  'vue-best-practices', 'ui-ux-pro-max', 'karpathy-guidelines', 'code-review', 'spring-boot-standards', 'meegle',
]) fixtureSkill(name, join(homedir(), '.agents/skills', name));
fixtureSkill('vercel-react-best-practices', join(homedir(), '.agents/skills/react-best-practices'));
fixtureSkill('impeccable', join(homedir(), '.codex/skills/impeccable'));
fixtureSkill('verification-before-completion', join(homedir(), '.codex/plugins/cache/openai-curated-remote/superpowers/1.0.0/skills/verification-before-completion'));
fixtureSkill('python-pro', join(homedir(), '.dsh/bots/skills/python-pro-abcd'));
const projectSkill = join(process.env.DSH_PROJECT_SKILLS_DIR, 'project-code');
for (const name of ['project-code', 'project-qa', 'project-e2e']) fixtureSkill(name, join(process.env.DSH_PROJECT_SKILLS_DIR, name));
const references = ['../../../AGENTS.md', 'reference/review.md', '../../reference/engineering.md'];
for (const ref of references) {
  const destination = resolve(projectSkill, ref);
  mkdirSync(resolve(destination, '..'), { recursive: true });
  writeFileSync(destination, 'Synthetic project guidance.');
}
writeFileSync(join(projectSkill, 'SKILL.md'), `---\nname: project-code\ndescription: Synthetic project coding skill\n---\n${references.join('\n')}\n`);
const cache = join(fixture, 'cache/bots');
mkdirSync(cache, { recursive: true });
writeFileSync(join(cache, 'seeded'), '');
const { apply } = await import(pathToFileURL(join(pkg, 'index.js')));
const { createStore } = await import(pathToFileURL(join(pkg, 'lib/store.mjs')));
const { selectRoleSkills } = await import(pathToFileURL(join(pkg, 'lib/skill-preload.mjs')));

// The real plugin tools and HTTP route handlers run against the fixture. Outsourced team-template
// downloads are outside this test: all network requests fail locally.
const definitions = new Map();
const ctx = {
  get() {},
  on() {},
  effect(fn, label) { if (label === 'bots: tools') fn(); },
  tools: { register(tool) { definitions.set(tool.name, tool); } },
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error('Offline role-skills fixture'); };

const architect = ['architecture-designer', 'agent-architect', 'diagnosing-bugs'];
const tester = ['data-integrity-testing', 'verification-before-completion', 'project-qa', 'project-e2e'];
const frontend = ['diagnosing-bugs', 'vue-best-practices', 'vercel-react-best-practices', 'impeccable', 'ui-ux-pro-max', 'project-code'];
const backend = ['diagnosing-bugs', 'python-pro', 'karpathy-guidelines', 'project-code'];
const reviewer = ['code-review', 'data-integrity-testing', 'project-code'];

function checkEnabled(bot, expected) {
  assert.ok(bot, 'the requested role exists');
  const names = bot.skills.map(skill => skill.name.trim().toLowerCase());
  assert.equal(new Set(names).size, names.length, 'duplicate skill on ' + bot.name);
  for (const name of expected) {
    assert.ok(bot.skills.some(skill => skill.name === name && skill.enabled), bot.name + ' is missing enabled ' + name);
  }
}

function checkTestingDefaults(bot) {
  checkEnabled(bot, tester);
  assert.deepEqual(bot.skills.map(skill => skill.name).sort(), [...tester].sort(), 'QA defaults must match the QA role');
  const dataChecks = bot.skills.find(skill => skill.name === 'data-integrity-testing');
  assert.match(dataChecks.description, /业务修复交给开发/);
}

function checkTesterPersona(bot) {
  assert.match(bot.persona, /Codex 桌面端.*Computer Use/);
  assert.match(bot.persona, /待 Codex 桌面验收/);
  assert.match(bot.persona, /本机 Google Chrome/);
}

function checkArchitectureDefaults(bot) {
  checkEnabled(bot, architect);
  assert.deepEqual(bot.skills.map(skill => skill.name).sort(), [...architect].sort(), 'architect defaults must match the design role');
  const diagnosis = bot.skills.find(skill => skill.name === 'diagnosing-bugs');
  assert.equal(diagnosis.source, 'dsh');
  assert.match(diagnosis.description, /修改方案/);
}

function checkFrontendDefaults(bot, expected = frontend) {
  checkEnabled(bot, expected);
  assert.equal(bot.skills.some(skill => skill.name === 'data-integrity-testing'), false, 'database integrity work is not a frontend default');
}

try {
  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  const save = async input => {
    const result = await api.routes.save.post({ bot: input });
    assert.ok(result.ok, result.reason);
    return api.store.get(result.bot.id);
  };
  const first = api.store.save({ name: '软件测试工程师', handle: 'fixture-first' });
  assert.equal(first.role, 'primary', 'the first saved bot becomes the dispatcher');
  assert.deepEqual(first.skills, [], 'the implicit dispatcher must not inherit a specialist’s defaults');
  assert.equal(first.persona, '');
  api.store.remove(first.id);
  const desk = api.store.save({ name: '软件架构师', handle: 'fixture-desk', role: 'primary', sessionId: 'fixture-desk-home' });
  assert.deepEqual(desk.skills, [], 'primary dispatcher must not acquire an engineering role from its name');
  const manager = api.store.save({ name: 'Fixture manager', handle: 'fixture-manager', team: 'dev', lead: true, sessionId: 'manager-home' });
  const caller = { agent: { session: { id: manager.sessionId }, ctx: { get() {} } } };
  const create = definitions.get('bot_create');
  async function hire(input) {
    const result = await create.execute(input, caller);
    assert.ok(result.ok);
    return api.store.find(input.handle);
  }
  const test = await hire({ name: '软件测试工程师', handle: 'fixture-quality' });
  checkTestingDefaults(test);
  checkTesterPersona(test);
  const customQaPersona = '第一事业部测试约定：交付失败截图。';
  const desktopQa = await save({ name: '软件测试工程师', handle: 'fixture-qa-desktop', persona: customQaPersona });
  checkTestingDefaults(desktopQa);
  checkTesterPersona(desktopQa);
  assert.ok(desktopQa.persona.startsWith(customQaPersona));
  const editedQa = await save({ id: desktopQa.id, persona: desktopQa.persona + '\n测试交付备注。' });
  assert.equal((editedQa.persona.match(/## 桌面与浏览器验收/g) ?? []).length, 1);
  const front = await hire({ name: '前端开发工程师', handle: 'fixture-web' });
  checkFrontendDefaults(front);
  checkFrontendDefaults(await hire({ name: '高级前端开发工程师', handle: 'fixture-senior-web' }));
  const arch = await save({ name: '软件架构师', handle: 'fixture-designer' });
  checkArchitectureDefaults(arch);
  const authored = await hire({
    name: '软件测试工程师', handle: 'fixture-custom-hire',
    skills: [{ name: 'diagnosing-bugs', content: 'Hand-authored diagnostic procedure' }],
  });
  checkEnabled(authored, [...tester, 'diagnosing-bugs']);
  assert.equal(authored.skills.find(skill => skill.name === 'diagnosing-bugs').content, 'Hand-authored diagnostic procedure');
  const serviceBot = await save({ name: '后端开发工程师', handle: 'fixture-service' });
  checkEnabled(serviceBot, backend);
  const codeSkill = serviceBot.skills.find(skill => skill.name === 'project-code');
  assert.equal(codeSkill.source, 'import');
  assert.equal(codeSkill.linked, true);
  assert.equal(realpathSync(codeSkill.dir), realpathSync(projectSkill));
  // An isolated copy of SKILL.md would lose these relative links to the project's rules.
  const instructions = readFileSync(join(codeSkill.dir, 'SKILL.md'), 'utf8');
  for (const ref of references) {
    assert.ok(instructions.includes(ref));
    accessSync(resolve(codeSkill.dir, ref));
  }

  const manual = { name: 'diagnosing-bugs', source: 'own', id: 'custom-diag', enabled: false, content: 'my diagnosis instructions' };
  const extra = { name: 'fixture-extra', source: 'own', id: 'custom-extra', enabled: true, content: 'my extra instructions' };
  const customIntegrity = { ...manual, name: 'DATA-integrity-testing', id: 'custom-integrity', description: 'Custom validation scope' };
  const selected = await save({
    name: '软件测试工程师', handle: 'fixture-selected',
    skills: [{ ...manual, name: '  Diagnosing-Bugs  ' }, extra, { ...customIntegrity, name: '  DATA-integrity-testing  ' }],
  });
  checkEnabled(selected, ['fixture-extra', 'project-e2e']);
  const own = selected.skills.filter(skill => skill.name.toLowerCase() === manual.name);
  assert.equal(own.length, 1);
  assert.equal(own[0].enabled, false);
  assert.equal(own[0].source, 'own');
  assert.equal(own[0].id, manual.id);
  assert.equal(own[0].content, manual.content);
  const explicit = selected.skills.find(skill => skill.name.toLowerCase() === 'data-integrity-testing');
  assert.equal(explicit.id, customIntegrity.id);
  assert.equal(explicit.enabled, false);
  assert.equal(explicit.description, customIntegrity.description);
  const remaining = selected.skills.filter(skill => skill.name !== 'project-e2e');
  const edited = await save({
    id: selected.id,
    skills: remaining.map(skill => skill.name === 'project-qa' ? { ...skill, enabled: false } : skill),
  });
  await save({ id: selected.id, bio: 'Updated while the skill is disabled' });
  const reloaded = createStore(cache).get(selected.id);
  assert.deepEqual(reloaded.skills, edited.skills);
  assert.equal(reloaded.skills.some(skill => skill.name === 'project-e2e'), false, 'manual removal survives edits and reopening');
  assert.equal(reloaded.skills.find(skill => skill.name.toLowerCase() === manual.name)?.enabled, false);
  assert.equal(reloaded.skills.find(skill => skill.name === 'project-qa')?.enabled, false);
  assert.equal(reloaded.skills.find(skill => skill.name === extra.name)?.content, extra.content);
  const none = await save({ id: front.id, skills: [] });
  assert.deepEqual(none.skills, []);
  assert.deepEqual((await save({ id: front.id, name: '前端开发工程师' })).skills, []);

  // A store without the creation callback represents an existing bot from the old plugin.
  const legacy = createStore(cache).save({ name: '前端开发工程师', handle: 'fixture-legacy', skills: [manual, extra] });
  assert.equal(legacy.skills.length, 2);
  const backfill = api.routes['skills/apply-role-defaults'];
  const applyDefaults = async id => {
    const response = await backfill.post({ botId: id });
    assert.equal(response.ok, true);
    return createStore(cache).get(id);
  };
  const once = await applyDefaults(legacy.id);
  checkFrontendDefaults(once, [...frontend.filter(name => name !== manual.name), extra.name]);
  assert.deepEqual(once.skills.find(skill => skill.name === manual.name), legacy.skills[0]);
  assert.deepEqual(once.skills.find(skill => skill.name === extra.name), legacy.skills[1]);
  assert.deepEqual(await applyDefaults(legacy.id), once, 'a second explicit backfill preserves the same skill IDs, flags, and bot record');
  assert.deepEqual(api.store.get(front.id).skills, [], 'backfilling one bot must not restore defaults on other bots');

  const legacyQa = createStore(cache).save({ name: '软件测试工程师', handle: 'fixture-legacy-qa' });
  checkTestingDefaults(await applyDefaults(legacyQa.id));
  const oldProjectQa = { id: 'legacy-qa', name: 'scm-qa', source: 'import', linked: true,
    dir: projectSkill, origin: projectSkill, content: 'Existing custom instructions', enabled: false };
  const oldQa = createStore(cache).save({ name: '软件测试工程师', handle: 'fixture-old-project-qa', skills: [oldProjectQa] });
  const upgradedQa = await applyDefaults(oldQa.id);
  assert.deepEqual(upgradedQa.skills.find(skill => skill.id === oldProjectQa.id), oldQa.skills[0]);
  assert.ok(!upgradedQa.skills.some(skill => skill.name === 'project-qa'), 'backfill must respect a disabled legacy alias');
  const attachedProjectRelease = { id: 'legacy-release', name: 'scm-release', enabled: true };
  const attached = { apps: [], skills: [attachedProjectRelease, { ...oldProjectQa }] };
  const runtimeNames = { 'legacy-release': 'assistant-scm-release', 'legacy-qa': 'assistant-scm-qa' };
  assert.deepEqual(selectRoleSkills(attached, runtimeNames, '核对供应链发布'), [attachedProjectRelease]);
  assert.deepEqual(selectRoleSkills(attached, runtimeNames, '使用 project-release'), [attachedProjectRelease]);
  assert.deepEqual(selectRoleSkills(attached, runtimeNames, '执行回归测试'), [], 'disabled legacy aliases stay disabled');
  const legacyArch = createStore(cache).save({ name: '软件架构师', handle: 'fixture-legacy-architect' });
  checkArchitectureDefaults(await applyDefaults(legacyArch.id));
  const refilled = await applyDefaults(selected.id);
  assert.deepEqual(refilled.skills.find(skill => skill.id === manual.id), own[0], 'backfill must preserve a disabled manual diagnosis');
  assert.deepEqual(refilled.skills.find(skill => skill.id === customIntegrity.id), explicit, 'backfill must preserve a custom integrity skill');
  assert.equal(refilled.skills.filter(skill => skill.name.toLowerCase() === 'data-integrity-testing').length, 1);

  // A different team lead must not lose the assignment to a template.
  await assert.rejects(api.routes['teams/hire'].post({ id: 'dev', lang: 'zh' }), /fixture-manager/);
  assert.equal(api.store.get(manager.id).lead, true);
  api.store.remove(manager.id);
  const template = async lang => {
    const result = await api.routes['teams/hire'].post({ id: 'dev', lang });
    assert.ok(result.ok);
    for (const [handle, expected] of [['builder', backend], ['architect', architect], ['frontend', frontend],
      ['review', reviewer], ['tester', tester]]) {
      const bot = result.bots.find(member => member.handle === handle);
      const stored = api.store.get(bot?.id);
      if (handle === 'builder') {
        assert.equal(stored.skills.find(s => s.name === 'spring-boot-standards')?.enabled, false);
      }
      if (handle === 'tester') {
        checkTestingDefaults(stored);
        checkTesterPersona(stored);
      }
      else checkEnabled(stored, expected);
    }
    return result.bots;
  };
  for (const bot of await template('zh')) api.store.remove(bot.id);
  await template('en');
  const project = await save({ name: '研发项目专员', handle: 'fixture-project', team: 'dev' });
  checkEnabled(project, ['meegle']);
  assert.equal(project.skills.find(skill => skill.name === 'meegle').source, 'dsh');

  const customDept = api.routes['teams/create'].post({ name: '平台工程部' }).team;
  const customLead = await save({
    name: '平台负责人', handle: 'fixture-platform-lead', team: customDept.id,
    lead: true,
  });
  api.store.save({ id: customLead.id, sessionId: 'fixture-platform-lead-home' });
  const customFrontend = await save({
    name: '前端开发工程师', handle: 'fixture-platform-web', team: customDept.id,
    skills: [extra],
  });
  checkEnabled(customFrontend, ['vue-best-practices', 'impeccable', 'diagnosing-bugs', extra.name]);
  assert.equal(customFrontend.skills.some(skill => skill.name.startsWith('project-')), false);
  const hiredBackend = await create.execute({
    name: '后端开发工程师', handle: 'fixture-platform-backend',
  }, { agent: { session: { id: 'fixture-platform-lead-home' }, ctx: { get() {} } } });
  const customBackend = api.store.get(hiredBackend.bot.id);
  checkEnabled(customBackend, ['python-pro', 'spring-boot-standards', 'diagnosing-bugs']);
  assert.equal(customBackend.skills.some(skill => skill.name === 'vue-best-practices' || skill.name.startsWith('project-')), false);
  const customUnknown = await save({
    name: '平台协调', handle: 'fixture-platform-custom', team: customDept.id,
    bio: '负责研发，需要理解前端开发工程师的交接', skills: [extra],
  });
  assert.deepEqual(customUnknown.skills.map(skill => skill.name), [extra.name]);

  const office = api.routes['teams/create'].post({ name: '董事长办公室' }).team;
  const officeBot = await save({ name: '软件测试工程师', handle: 'fixture-office-explicit', team: office.id, skills: [extra] });
  assert.deepEqual(officeBot.skills.map(skill => skill.name), [extra.name]);
  const contact = api.store.save({ name: '软件架构师', handle: ' WX-Private ' });
  assert.equal(contact.handle, 'wx-private');
  assert.deepEqual(contact.skills, [], 'normalized contact handles must stay out of engineering defaults');
  for (const input of [
    { name: '客户专员', handle: 'fixture-support', bio: '软件架构师、软件测试工程师、前端开发工程师' },
    { name: '董事长助理 · 软件架构师', handle: 'wx-fixture', team: 'team' },
    { name: '软件架构师', handle: 'wx-person' },
    { name: '软件测试工程师', handle: 'fixture-orphan-dept', team: 'unrecognized-department' },
    { name: '客户协调', handle: 'tester-guest', persona: '你是前端开发工程师' },
    { name: 'Builder', handle: 'fixture-not-software' },
  ]) {
    assert.deepEqual(api.store.save(input).skills, [], input.name + ' acquired another role’s skills');
  }
  console.log('Verified role defaults via bot_create, desktop save and dev team hire; manual skills and removals survive reload, and linked project references resolve.');
} finally {
  globalThis.fetch = originalFetch;
  os.homedir = originalHomedir;
  syncBuiltinESMExports();
  if (originalProjectSkills === undefined) delete process.env.DSH_PROJECT_SKILLS_DIR;
  else process.env.DSH_PROJECT_SKILLS_DIR = originalProjectSkills;
  rmSync(fixture, { recursive: true, force: true });
}
