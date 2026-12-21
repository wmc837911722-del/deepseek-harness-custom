const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function ProfileTab(';
assert.ok(source.includes(marker));
let states = [];
let cursor = 0;
const requests = [];
const React = {
  createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs ?? {}, children }),
  useEffect() {},
  useMemo(compute) { return compute(); },
  useRef(value) { return React.useState(() => ({ current: value }))[0]; },
  useState(value) {
    const slot = cursor++;
    if (!(slot in states)) states[slot] = typeof value === 'function' ? value() : value;
    return [states[slot], update => { states[slot] = typeof update === 'function' ? update(states[slot]) : update; }];
  },
};
const sandbox = {
  window: { __ModuleLoader__: { load({ factory }) {
    factory(name => {
      if (name === 'react') return React;
      throw new Error('Optional fixture module: ' + name);
    });
  } } },
  fetch(path, options) {
    requests.push({ path, body: options?.body ? JSON.parse(options.body) : null });
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
  },
};
runInNewContext(source.replace(marker, `
    globalThis.fixture = { ProfileTab, store, words: () => DICTIONARY };
${marker}`), sandbox);
const { ProfileTab, store, words } = sandbox.fixture;
const translate = lang => (key, params = {}) => (words()[lang][key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
const standard = 'codex-cli';
const fast = 'codex-cli-fast';
const model = (provider, id, ...efforts) => ({ provider, model: id, name: id, efforts: efforts.map(id => ({ id, name: id })) });
const catalog = { models: [
  model(standard, 'sol', 'low', 'high'), model(fast, 'sol', 'high'),
  model(standard, 'astra', 'high'), model(fast, 'astra', 'high'),
  model(standard, 'standard-only', 'low'), model(fast, 'fast-only', 'high'),
  model('deepseek', 'deepseek', 'high'),
] };

function nodes(element) {
  if (Array.isArray(element)) return element.flatMap(nodes);
  if (!element || typeof element !== 'object') return [];
  if (typeof element.tag === 'function') return nodes(element.tag({ ...element.attrs, children: element.children }));
  return [element, ...nodes(element.children)];
}

function setup(selection, lang = 'zh') {
  states = [];
  requests.length = 0;
  const bot = { id: 'worker', handle: 'worker', name: '研发助手', model: selection };
  store.state = { bots: [bot] };
  const notices = [];
  const page = () => {
    cursor = 0;
    return nodes(ProfileTab({ t: translate(lang), bot, catalog, toast: notice => notices.push(notice) }));
  };
  const control = attr => page().find(node => node.attrs[attr]);
  const choose = (attr, value) => control(attr).attrs.onChange({ target: { value } });
  const picker = () => control('data-dsh-bots-model');
  const speed = () => control('data-dsh-bots-fast-mode');
  const effort = () => control('data-dsh-bots-effort');
  const options = () => nodes(picker()).filter(node => node.tag === 'option').map(node => node.attrs.value);
  const save = () => {
    const button = control('data-dsh-bots-save');
    assert.ok(button);
    button.attrs.onClick();
    assert.equal(requests[0].path, '/__dsh_bots/save');
    return requests[0].body.bot.model;
  };
  return { bot, editName: value => choose('data-dsh-bots-field', value), unavailable: () => control('data-dsh-bots-model-unavailable'), picker, speed, effort, options, save, notices, chooseModel: value => choose('data-dsh-bots-model', value) };
}

test('an existing Fast profile displays one exact model and the accessible speed switch', () => {
  const ui = setup({ provider: fast, model: 'sol', reasoningEffort: 'high' });
  assert.equal(ui.picker().attrs.value, 'codex-cli::sol');
  assert.ok(!ui.options().includes('codex-cli-fast::sol'));
  assert.ok(ui.options().includes('codex-cli-fast::fast-only'));
  const toggle = ui.speed();
  assert.ok(toggle, 'the profile has a separate speed control');
  assert.equal(toggle.attrs.role, 'switch');
  assert.equal(toggle.attrs['aria-label'], '快速模式');
  assert.equal(toggle.attrs['aria-checked'], true);
  toggle.attrs.onClick();
  assert.equal(ui.effort().attrs.value, 'high');
  assert.deepEqual(ui.save(), { provider: standard, model: 'sol', reasoningEffort: 'high' });
});

test('switching to Fast clears an effort unavailable on the exact destination', () => {
  const ui = setup({ provider: standard, model: 'sol', reasoningEffort: 'low' }, 'en');
  assert.equal(ui.speed().attrs['aria-label'], 'Fast mode');
  ui.speed().attrs.onClick();
  assert.equal(ui.speed().attrs['aria-checked'], true);
  assert.equal(ui.effort().attrs.value, '');
  assert.deepEqual(ui.save(), { provider: fast, model: 'sol' });
});

test('selecting a compatible Codex model preserves Fast and a standard-only change is announced', () => {
  const ui = setup({ provider: fast, model: 'sol' });
  ui.chooseModel('codex-cli::astra');
  assert.equal(ui.speed().attrs['aria-checked'], true);
  ui.chooseModel('codex-cli::standard-only');
  assert.equal(ui.speed().attrs['aria-checked'], false);
  assert.equal(ui.speed().attrs.disabled, true);
  assert.match(ui.notices.join(' '), /标准/);
  assert.deepEqual(ui.save(), { provider: standard, model: 'standard-only' });
});

test('Fast-only models remain selectable and other providers and the global default are unchanged', () => {
  const ui = setup(null);
  assert.equal(ui.picker().attrs.value, '');
  assert.equal(ui.speed(), undefined);
  ui.chooseModel('codex-cli-fast::fast-only');
  assert.equal(ui.speed().attrs['aria-checked'], true);
  assert.equal(ui.speed().attrs.disabled, true);
  ui.chooseModel('deepseek::deepseek');
  assert.equal(ui.speed(), undefined);
  assert.deepEqual(ui.save(), { provider: 'deepseek', model: 'deepseek' });
});

test('a missing route is disclosed without replacing the saved model', () => {
  const saved = { provider: fast, model: 'absent', reasoningEffort: 'high' };
  const ui = setup(saved);
  assert.ok(ui.unavailable());
  assert.equal(ui.save(), undefined);
});

test('saving a dirty profile never sends a stale model after a separate change', () => {
  const ui = setup({ provider: fast, model: 'sol', reasoningEffort: 'high' });
  ui.editName('New name');
  ui.bot.model = { provider: standard, model: 'astra' };
  assert.equal(ui.save(), undefined);
  assert.equal(requests[0].body.bot.name, 'New name');
  assert.equal(Object.hasOwn(requests[0].body.bot, 'model'), false);
});

test('choosing inheritance sends an explicit reset', () => {
  const ui = setup({ provider: fast, model: 'sol' });
  ui.chooseModel('');
  assert.equal(ui.save(), null);
});
