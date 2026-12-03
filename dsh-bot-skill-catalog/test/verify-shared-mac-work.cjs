const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { runInNewContext } = require('node:vm');

const pkg = process.argv[2];
const source = readFileSync(join(pkg, 'client.js'), 'utf8');
const marker = '    function BotWorkPreview(';
let timer;
let hooks;
const context = {
  setTimeout(fn) { timer = fn; return fn; }, clearTimeout(fn) { if (timer === fn) timer = undefined; },
  window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } },
};
runInNewContext(source.replace(marker, '    globalThis.fixture = { activityLine, BotWorkScreen, workScreenChoice, store };\n' + marker), context);
const children = (type, props, ...items) => ({ type, props, items });
context.entry.factory((id) => {
  if (id === 'react') return {
    createElement: children,
    useState(initial) {
      if (!hooks) return [initial];
      const index = hooks.stateIndex++;
      hooks.states[index] ??= initial;
      return [hooks.states[index], (value) => { hooks.states[index] = value; }];
    },
    useEffect(fn, deps) {
      if (!hooks) return;
      const index = hooks.effectIndex++;
      const old = hooks.effects[index];
      if (old && deps.every((value, i) => value === old.deps[i])) return;
      hooks.next.push(() => {
        old?.cleanup?.();
        hooks.effects[index] = { deps, cleanup: fn() };
      });
    },
  };
  throw new Error('Optional module omitted');
});
const activity = import(pathToFileURL(join(pkg, 'lib/activity.mjs')).href);
const t = (key, slots) => slots?.detail ? `${key} ${slots.detail}` : key;
function keys(node) {
  if (Array.isArray(node)) return node.flatMap(keys);
  if (typeof node === 'string') return [node];
  return node?.items?.flatMap(keys) ?? [];
}

test('desktop activity publishes only an exact allowed action and public app name', async () => {
  const { summarizeCall, createActivity } = await activity;
  const name = 'codex_desktop_use';
  const raw = JSON.stringify({ app: 'com.Google.Chrome', action: 'type', text: 'Private text', purpose: 'Private purpose', key: 'Private key', url: 'https://private.example' });
  assert.deepEqual(summarizeCall(name, raw), { tool: name, detail: 'type:chrome' });
  assert.deepEqual(summarizeCall(name, { app: 'com.apple.calculator', action: 'click' }), { tool: name, detail: 'click:calculator' });
  assert.deepEqual(summarizeCall(name, { app: 'com.tencent.xinWeChat', action: 'observe' }), { tool: name, detail: 'observe:app' });
  assert.deepEqual(summarizeCall(name, { app: 'com.google.Chrome', action: 'custom', text: 'Private text' }), { tool: name });
  assert.deepEqual(summarizeCall('mcp__other__codex_desktop_use', raw), { tool: 'mcp__other__codex_desktop_use' });

  const host = createActivity({ now: () => 1 });
  host.note('test', { type: 'tool/call', data: { name, arguments: raw, callId: 'desktop' } });
  assert.equal(context.fixture.activityLine(t, host.get('test')), 'act_desktop_type act_desktop_app_chrome');
  assert.equal(context.fixture.activityLine(t, { kind: 'tool', tool: name, detail: 'type:private-content' }), 'act_desktop_type act_desktop_app_generic');
  assert.equal(context.fixture.activityLine(t, { kind: 'tool', tool: name }), 'act_desktop');
  assert.equal(host.get('other'), undefined);
});

test('the picture panel distinguishes shared Mac idle, active without a source, and browser-only clients', () => {
  const { BotWorkScreen } = context.fixture;
  const bot = { id: 'demo' };
  const render = (isMac, working) => keys(BotWorkScreen({ t, bot, rows: [], working, env: { isLocalMac: () => isMac } }));
  assert.ok(render(true, false).includes('workPreviewScreenIdle'));
  assert.ok(render(true, true).includes('workPreviewScreenNoSource'));
  assert.ok(render(true, false).includes('workPreviewMacFrameScope'));
  assert.ok(!render(false, true).includes('workPreviewMacFrameScope'));
});


test('desktop Chrome never auto-selects a different picture and Calculator follows the exact task', () => {
  const { workScreenChoice } = context.fixture;
  const browser = { key: 'browser', sessionId: 'main', ticketId: '', tabId: 'tab' };
  const main = { key: 'main-native', sessionId: 'main', ticketId: '' };
  const assigned = { key: 'task-native', sessionId: 'assigned', ticketId: 'task' };
  const sources = [browser, main, assigned];
  const env = { workBrowserGuest: () => ({}) };
  const chrome = { tool: 'codex_desktop_use', detail: 'scroll:chrome' };
  const calculator = { tool: 'codex_desktop_use', detail: 'click:calculator', ticket: 'task' };
  assert.equal(workScreenChoice(sources, '', env, chrome), undefined);
  assert.equal(workScreenChoice(sources, '', env, calculator), assigned);
  assert.equal(workScreenChoice(sources, browser.key, env, chrome), browser);
});


test('automatic Calculator display stays mounted through its result and expires on time', () => {
  const { BotWorkScreen, store } = context.fixture;
  const bot = { id: 'local', sessionId: 'home', status: 'running' };
  store.stateAt = Date.now();
  store.state = { bots: [bot], sessionMap: { home: bot.id }, taskActivity: {} };
  hooks = { states: [], effects: [] };
  const env = { canWatchNativeWork: () => true };
  const render = (activity) => {
    Object.assign(hooks, { stateIndex: 0, effectIndex: 0, next: [] });
    const view = BotWorkScreen({ bot, rows: [], t, env, working: true, activity });
    hooks.next.forEach((commit) => commit());
    return view.items.find((child) => child?.type?.name === 'BotWorkNativeFrame');
  };
  try {
    const active = render({ kind: 'tool', tool: 'codex_desktop_use', detail: 'click:calculator' });
    assert.ok(active);
    const settled = render({ kind: 'thinking' });
    assert.equal(settled.props.key, active.props.key);
    assert.equal(typeof timer, 'function');
    timer();
    assert.equal(render({ kind: 'thinking' }), undefined);
    assert.ok(render({ kind: 'tool', tool: 'codex_desktop_use', detail: 'click:calculator' }));
    assert.equal(render({ kind: 'tool', tool: 'codex_desktop_use', detail: 'scroll:chrome' }), undefined);
  } finally {
    hooks = undefined;
  }
});
