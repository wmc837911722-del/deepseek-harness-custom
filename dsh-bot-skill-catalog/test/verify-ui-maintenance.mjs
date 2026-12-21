import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

if (!process.argv[2]) throw new Error('Provide the unpacked Bots package directory');
const pkg = realpathSync(process.argv[2]);
const rail = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL('../../dsh-plugin-macos-sidebar-rail', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'bots-ui-maintenance-'));
process.env.HOME = home;
process.env.DSH_HOME = join(home, 'dsh');
globalThis.fetch = async () => { throw new Error('Network disabled in the fixture'); };
try {
  // Catch accidental coupling between the macOS rail and the independently loaded Bots theme.
  let railCss;
  runInNewContext(readFileSync(join(rail, 'client.js'), 'utf8'), { window: { __ModuleLoader__: {
    load({ factory }) {
      const plugin = factory(() => ({ createElement(tag, _attrs, css) { assert.equal(tag, 'style'); railCss = css; } }));
      plugin.apply({ slots: {
        inject(slot, install) { assert.equal(slot, 'shell.overlay'); install(); },
        register(_config, render) { render(); },
      } });
    },
  } } });
  assert.match(railCss, /--dsh-macos-rail-width/);
  assert.match(railCss, /\[data-fullscreen\]/);
  assert.doesNotMatch(railCss, /data-dsh-bots|--bots-/);
  const src = readFileSync(join(pkg, 'client.js'), 'utf8');
  const marker = '    function AppsTab(';
  const sandbox = { window: { __ModuleLoader__: { load({ factory }) {
    factory(name => {
      if (name !== 'react') throw new Error(name);
      return { createElement: (tag, attrs, ...children) => ({ tag, attrs, children }) };
    });
  } } } };
  runInNewContext(src.replace(marker, '    globalThis.ui = { CSS, PermissionSummary, appBadge, dictionary: () => DICTIONARY };\n' + marker), sandbox);
  const { appBadge, CSS, PermissionSummary, dictionary } = sandbox.ui;
  assert.match(CSS, /--bots-canvas:/);
  assert.match(CSS, /-webkit-app-region: drag/);
  assert.doesNotMatch(CSS, /__DSH_BOTS_THEME__/);
  assert.equal(appBadge('operator')[1], 'appByOperator');
  assert.equal(appBadge('operatorBrowser')[1], 'appOperatorBrowser');
  assert.equal(appBadge('noOperator')[1], 'appNoOperator');
  for (const lang of ['zh', 'en']) {
    const t = key => { assert.ok(dictionary()[lang][key], key); return dictionary()[lang][key]; };
    for (const state of ['operator','operatorBrowser','noOperator','setup','configured','connected','registered','connecting','error']) t(appBadge(state)[1]);
    const states = ['configured','registered','connected'].map(s => t(appBadge(s)[1]));
    assert.equal(new Set(states).size, states.length);
    const bot = { name: 'Fixture', handle: 'owner', autoApprove: true, permissionView: [
      { source: 'router', read: 'enabled', write: 'disabled', shell: 'unknown', access: 'read-only', reply: 'target' },
      { source: 'task', read: 'enabled', write: 'enabled', shell: 'enabled', access: 'workspace-write', reply: 'routed' },
    ] };
    const view = PermissionSummary({ t, bot });
    assert.equal(view.tag, 'details');
    assert.ok(view.attrs['data-dsh-bots-permissions']);
    assert.ok(JSON.stringify(view).includes(t('permission_routed')));
    assert.ok(JSON.stringify(PermissionSummary({ t, bot: {} })).includes(t('permissionUnloaded')));
  }

  const { locateSkill } = await import(pathToFileURL(join(pkg, 'lib/skill-locator.mjs')));
  const root = join(home, '.codex/plugins/cache/openai-curated-remote/superpowers');
  const name = 'verification-before-completion';
  const location = version => join(root, version, 'skills', name);
  const skill = { id: 'test', name, source: 'import', linked: true, dir: location('7.0.1'), content: 'snapshot' };
  function writeSkill(dir, label = name) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + label + '\ndescription: fixture\n---\nLive content\n');
  }
  writeSkill(location('8.0.1'));
  writeSkill(location('7.0.0'));
  writeSkill(location('7.2.1-beta'));
  assert.equal(locateSkill(skill), null);
  writeSkill(location('7.2.1'));
  writeSkill(location('7.10.0'), 'different-skill');
  assert.equal(locateSkill(skill), null);
  writeSkill(location('7.10.0'));
  const resolved = locateSkill(skill);
  assert.equal(resolved.resolvedVersion, '7.10.0');
  assert.equal(resolved.dir, realpathSync(location('7.10.0')));
  assert.equal(skill.dir, location('7.0.1'));
  assert.equal(locateSkill({ ...skill, dir: join(home,'elsewhere/7.0.1/skills', name) }), null);
  const outside = join(home, 'elsewhere');
  writeSkill(outside);
  mkdirSync(join(root, '7.20.0/skills'), { recursive: true });
  symlinkSync(outside, location('7.20.0'));
  assert.equal(locateSkill(skill), null);
  rmSync(location('7.20.0'));
  writeSkill(location('7.0.1'));
  assert.equal(locateSkill(skill).resolvedVersion, undefined);
  rmSync(location('7.0.1'), { recursive: true });

  // Use an isolated copy of the built package to supply a status-only MCP client.
  // The simulated client has no transport and cannot start an external process.
  const runtime = join(home, 'fixture');
  cpSync(pkg, runtime, { recursive: true, filter: path => path !== join(pkg, 'node_modules') });
  const mcp = join(runtime, 'node_modules/@deepseek-ai/dsh-mcp-client');
  mkdirSync(mcp, { recursive: true });
  writeFileSync(join(mcp, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }));
  writeFileSync(join(mcp, 'index.js'), 'export const connectionStatusOf = fiber => fiber.status;');
  const { apply } = await import(pathToFileURL(join(runtime, 'index.js')));
  const cache = join(process.env.DSH_HOME, 'cache/bots');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'seeded'), '');
  const services = { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) } };
  const ctx = { get: key => services[key], on() {}, effect() {}, tools: {} };
  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  const bot = api.store.save({ handle: 'fixture', name: 'Fixture', sessionId: 'home', skills: [skill],
    apps: [{ id: 'browser', name: 'Playwright', serverName: 'playwright', enabled: true, template: 'playwright' },
           { id: 'app', name: 'Example', serverName: 'sample', enabled: true, template: 'mcp-stdio', config: { command: 'fixture' } }] });
  const view = () => api.state().bots.find(row => row.id === bot.id);
  assert.equal(view().skills[0].resolvedVersion, '7.10.0');
  assert.equal(view().appStatus.browser, 'noOperator');
  assert.equal(view().appStatus.app, 'configured');
  assert.equal(view().permissionView.length, 0);
  const registrations = [];
  const agentServices = {
    tools: { get: key => ['read', 'bot_reply'].includes(key) ? {} : undefined },
    skills: { register(s) { registrations.push(s); return () => {}; } },
  };
  const fiber = {};
  let loadedApps = 0;
  api.reconcile({ session: { id: 'home' }, ctx: {
    get: key => agentServices[key],
    plugin() { loadedApps++; return fiber; },
  } });
  assert.equal(loadedApps, 1, 'the interactive template is never mounted as a local MCP app');
  assert.equal(view().appStatus.app, 'registered');
  for (const [state, expected] of Object.entries({
    connecting: 'connecting', connected: 'connected', reconnecting: 'connecting',
    'waiting-credentials': 'setup', failed: 'error', closed: 'error',
  })) {
    fiber.status = { current: () => ({ state }) };
    assert.equal(view().appStatus.app, expected);
  }
  fiber.status = { current: () => ({ state: 'connected' }), closure: () => ({ closeConfirmed: true }) };
  assert.equal(view().appStatus.app, 'error');
  assert.equal(loadedApps, 1, 'polling for display does not reconnect the app');
  assert.equal(registrations[0].resourceBase.path, resolved.dir);
  assert.equal(registrations[0].content, 'Live content');
  const current = view().permissionView[0];
  assert.equal(current.source, 'home');
  assert.equal(current.read, 'enabled');
  assert.equal(current.write, 'disabled');
  assert.equal(current.shell, 'disabled');
  assert.equal(current.reply, 'target');
  assert.equal(current.access, 'workspace-write');
  assert.equal(api.store.get(bot.id).skills[0].dir, skill.dir);
  assert.equal(api.store.get(bot.id).skills[0].content, 'snapshot');
  const operator = api.store.save({ handle: 'computer-operator', name: 'Operator', sessionId: 'operator-home',
    apps: [{ id: 'stdio', name: 'Browser', serverName: 'playwright', enabled: true, template: 'mcp-stdio', config: { command: 'fixture' } }] });
  assert.equal(api.state().desktopOperatorId, null);
  assert.equal(view().appStatus.browser, 'operatorBrowser');
  assert.equal(api.state().bots.find(b => b.id === operator.id).appStatus.stdio, 'configured');
  assert.equal(loadedApps, 1);
  api.store.save({ ...operator, apps: [{ ...operator.apps[0], enabled: false }] });
  assert.equal(view().appStatus.browser, 'noOperator');
  console.log('Verified theme ownership, app states, permission projections, skill lookup and unchanged stored settings.');
} finally {
  rmSync(home, { recursive: true, force: true });
}
