import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';

assert.ok(process.argv[2], 'Usage: node verify-development-team.mjs <unpacked-package-dir>');
const pkg = resolve(process.argv[2]);
const profile = new URL('../../profiles/bot-teams/development/', import.meta.url);
const spec = JSON.parse(readFileSync(new URL('team.json', profile), 'utf8'));
const roster = [
  ['builder', '研发经理'], ['architect', '软件架构师'], ['frontend', '前端开发工程师'],
  ['tester', '软件测试工程师'], ['review', '代码审查工程师'],
];
assert.deepEqual(spec.bots.map(b => [b.handle, b.name]), roster);
assert.equal(spec.lead, 'builder');

// Use the real panel handlers without starting a server, model, chat or skill download.
const home = mkdtempSync(join(tmpdir(), 'dsh-development-team-'));
const cache = join(home, 'cache/bots');
const offline = () => { throw Error('Unexpected network access'); };
try {
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, DSH_HOME: home, CODEX_HOME: join(home, '.codex'),
    XDG_CONFIG_HOME: join(home, '.config'), DSH_PROJECT_SKILLS_DIR: join(home, 'skills'),
  });
  assert.equal(homedir(), home);
  const fetch = mock.method(globalThis, 'fetch', offline);
  const connect = mock.method(Socket.prototype, 'connect', offline);
  const load = file => import(pathToFileURL(join(pkg, file)));
  const { apply } = await load('index.js');
  const { store, routes, settings } = apply({ get() {}, on() {}, effect() {} }, { language: 'zh' },
    { prices: false, sweep: false, setTimeout: () => 0, clearTimeout() {} });

  // A read restriction on either optional skill directory must not break the whole catalog.
  const blocked = new Map([
    [join(home, '.dsh/bots/skills'), 'EACCES'],
    [join(home, '.codex/plugins/cache/openai-curated-remote/superpowers'), 'EPERM'],
  ]);
  const observed = new Set();
  const list = fs.readdirSync;
  const scan = mock.method(fs, 'readdirSync', (path, ...args) => {
    if (!blocked.has(path)) return list(path, ...args);
    const code = blocked.get(path);
    observed.add(code);
    throw Object.assign(new Error(code), { code, path });
  });
  syncBuiltinESMExports();
  const teams = await routes.teams.get();
  scan.mock.restore();
  syncBuiltinESMExports();
  assert.deepEqual(observed, new Set(blocked.values()));
  assert.deepEqual(teams.map(t => t.id), ['opc', 'dev', 'content', 'research']);
  const dev = teams.find(t => t.id === 'dev');
  assert.equal(dev.name.zh, '研发部');
  assert.equal(dev.bots.find(b => b.key === dev.lead)?.handle, spec.lead);
  assert.deepEqual(dev.bots.map(b => [b.handle, b.name.zh]), roster);
  for (const [handle, name] of [['builder', 'python-pro'], ['tester', 'verification-before-completion']]) {
    const role = dev.bots.find(b => b.handle === handle);
    assert.equal(role.skills.find(s => s.name === name)?.available, false, name);
  }

  // Only the hire template changes. Legacy upgrades still target the original three-person team.
  const { MIGRATION_TEAMS, TEAMS } = await load('lib/teams.mjs');
  const others = list => list.filter(t => t.id !== 'dev');
  assert.deepEqual(others(TEAMS), others(MIGRATION_TEAMS));
  const legacy = MIGRATION_TEAMS.find(t => t.id === 'dev');
  assert.deepEqual(legacy.bots.map(b => b.handle), ['builder', 'tester', 'review']);
  const { TEAMS_0_14 } = await load('lib/teams-0.14.mjs');
  const { planLeadMigration } = await load('lib/team-migration.mjs');
  const old = TEAMS_0_14.dev.bots.builder;
  const existing = { id: 'legacy', team: 'dev', handle: 'builder', bio: old.bio.zh, persona: old.persona.zh };
  const plan = planLeadMigration({ bots: [existing], entries: [], giveLeads: true });
  const builder = legacy.bots[0];
  assert.deepEqual(plan.bots, [{ id: 'legacy', patch: { lead: true, bio: builder.bio.zh, persona: builder.persona.zh } }]);

  const hire = () => routes['teams/hire'].post({ id: 'dev', lang: 'zh' });
  const duplicate = await routes['teams/create'].post({ name: spec.name });
  assert.ok(duplicate.ok, duplicate.reason);
  const snapshot = () => ['bots.json', 'settings.json'].map(file => readFileSync(join(cache, file), 'utf8'));
  const untouched = snapshot();
  const refused = await hire().catch(error => ({ ok: false, reason: error.message }));
  assert.equal(refused.ok, false, 'a custom department with the same name must block hiring');
  assert.match(refused.reason, /同名.*研发部/);
  assert.deepEqual(snapshot(), untouched, 'a rejected hire must not write any members or settings');
  assert.equal(fs.existsSync(join(cache, 'avatars')), false, 'a rejected hire must not write avatars');
  const renamed = await routes['teams/update'].post({ id: duplicate.team.id, name: 'Platform Team' });
  assert.ok(renamed.ok, renamed.reason);
  const beforeCustomName = snapshot();
  await assert.rejects(routes['teams/hire'].post({ id: 'dev', lang: 'zh', name: 'Platform  Team' }),
    /同名.*Platform Team/);
  assert.deepEqual(snapshot(), beforeCustomName, 'check the normalized name before any department writes');

  // A display name is not a handle. A namesake must neither replace nor rename @architect.
  const namesake = structuredClone(store.save({ name: 'architect', handle: 'fixture-namesake' }));
  const hired = await hire();
  assert.ok(hired.ok, hired.reason);
  assert.equal(hired.team, 'dev');
  assert.deepEqual(hired.bots.map(b => [b.handle, b.name]), roster);
  assert.equal(store.list().length, roster.length + 2, 'five roles plus the dispatcher and namesake');
  assert.deepEqual(store.get(namesake.id), namesake);
  for (const [index, role] of spec.bots.entries()) {
    const bot = store.find(role.handle);
    assert.equal(bot.team, 'dev');
    assert.equal(bot.role, 'bot');
    assert.equal(Boolean(bot.lead), role.handle === spec.lead);
    assert.equal(bot.bio, role.bio);
    assert.deepEqual(bot.model, role.model, role.handle + ' model');
    assert.deepEqual(bot.apps.map(({ id, values, config, ...app }) => {
      assert.deepEqual(values, {});
      assert.deepEqual(config, {});
      return app;
    }), role.apps, role.handle + ' app templates without credentials');
    const persona = readFileSync(new URL(role.personaFile, profile), 'utf8').trim();
    // QA may append its standard desktop verification instructions.
    assert.ok(persona && bot.persona.trim().startsWith(persona), role.handle + ' persona');
    for (const tool of role.tools.deny) assert.ok(bot.tools.deny.includes(tool), role.handle + ' must deny ' + tool);
    assert.equal(bot.avatar.kind, 'image');
    assert.equal(bot.avatar.color, role.avatarColor);
    assert.equal(bot.avatar.url.split('?')[0], '/__dsh_bots/avatar/' + bot.id);
    const expected = readFileSync(new URL(role.avatarFile, profile));
    assert.ok(dev.bots[index].picture === expected.toString('base64'), role.handle + ' preview');
    const image = join(cache, 'avatars', bot.id);
    assert.equal(readFileSync(image + '.type', 'utf8'), 'image/jpeg');
    assert.ok(readFileSync(image).equals(expected), role.handle + ' avatar');
  }

  store.save({ id: store.find('architect').id, persona: '自定义架构职责', bio: '自定义简介',
    avatar: { kind: 'initials', text: 'QA', color: '#238791' }, tools: { deny: ['write'] } });
  const before = structuredClone(store.list());
  const again = await hire();
  assert.ok(again.ok, again.reason);
  assert.deepEqual(store.list(), before, 'repeat hire must preserve existing profiles and membership');

  const other = await routes['teams/create'].post({ name: '独立部门', members: ['@architect'] });
  assert.ok(other.ok, other.reason);
  assert.equal(store.find('architect').team, other.team.id);
  const moved = structuredClone(store.list());
  const conflict = await hire().catch(error => ({ ok: false, reason: error.message }));
  assert.equal(conflict.ok, false, 'a handle owned by another team must block hiring');
  assert.match(conflict.reason, /architect/);
  assert.deepEqual(store.list(), moved, 'a cross-team conflict must leave all members untouched');

  // An old profile may already contain two departments called 研发部. Only an explicit ID is safe.
  const meta = settings.get().teams;
  const id = duplicate.team.id;
  settings.save({ teams: { ...meta, [id]: { ...meta[id], name: spec.name } } });
  const assign = team => routes.save.post({ bot: { id: namesake.id, team } });
  const ambiguous = await assign(spec.name);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.reason, /\bID\b/i);
  assert.deepEqual(store.list(), moved);
  const selected = await assign('dev');
  assert.ok(selected.ok, selected.reason);
  assert.equal(store.get(namesake.id).team, 'dev');
  assert.equal(fetch.mock.callCount() + connect.mock.callCount(), 0);
  console.log('PASS team templates, unavailable skills, migration, five roles, models, apps, restrictions, avatars, repeat hire, handle and team conflicts');
} finally {
  mock.restoreAll();
  syncBuiltinESMExports();
  rmSync(home, { recursive: true, force: true });
}
