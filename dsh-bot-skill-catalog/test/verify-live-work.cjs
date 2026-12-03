const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function BotWorkPreview(';
assert.ok(source.includes(marker));
const context = { URL, setTimeout, clearTimeout, document: new EventTarget(), window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } } };
const exportHelpers = '    globalThis.fixture = { workBrowserGuest: typeof workBrowserGuest === "function" ? workBrowserGuest : null, captureWorkBrowser: typeof captureWorkBrowser === "function" ? captureWorkBrowser : null, store, activeWorkSession: typeof activeWorkSession === "function" ? activeWorkSession : null, BotWorkBrowserFrame: typeof BotWorkBrowserFrame === "function" ? BotWorkBrowserFrame : null, workScreenChoice: typeof workScreenChoice === "function" ? workScreenChoice : null };\n';
runInNewContext(source.replace(marker, exportHelpers + marker), context);
const frames = [];
let cleanup;
context.entry.factory((id) => {
  if (id === 'react') return {
    createElement() {},
    useEffect(effect) { cleanup = effect(); },
    useLayoutEffect(effect) { cleanup = effect(); },
    useRef() {},
    useState(initial) { return [initial, (value) => frames.push(value)]; },
  };
  throw new Error('Optional module omitted');
});
const { workBrowserGuest, captureWorkBrowser, activeWorkSession, BotWorkBrowserFrame, workScreenChoice, store } = context.fixture;

const frame = 'data:image/png;base64,AQID';
const guest = (session, tab) => ({
  isConnected: true,
  closest: (selector) => selector.includes('occurrence')
    ? { dataset: { sidebarRightTab: tab, sidebarRightOccurrence: 'occurrence' } }
    : { dataset: { sidebarRightSession: session } },
  getURL: () => 'https://example.test/task',
  getWebContentsId: () => 31,
  capturePage: async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 400 }), resize: () => ({ toDataURL: () => frame }) }),
});
const sidebar = (...tabs) => ({ openTabs: { getSnapshot: () => tabs } });
const browser = (sessionId, tabId) => ({ kind: 'browser', sessionId, tabId });
const doc = (...guests) => ({ querySelectorAll: () => guests });

test('requires one existing guest for the exact browser occurrence and session', () => {
  assert.equal(typeof workBrowserGuest, 'function');
  const own = guest('work', 'own');
  const file = guest('work', 'file');
  const outside = guest('another', 'own');
  const connected = sidebar(browser('work', 'own'), { kind: 'file', sessionId: 'work', tabId: 'file' });
  assert.equal(workBrowserGuest(doc(outside, file, own), connected, 'work', 'own'), own);
  assert.equal(workBrowserGuest(doc(outside, file), connected, 'work', 'own'), null);
  assert.equal(workBrowserGuest(doc(own, guest('work', 'own')), connected, 'work', 'own'), null);
  assert.equal(workBrowserGuest(doc(file), connected, 'work', 'file'), null);
});

test('shows only the latest frame from a still-authorized matching browser', async () => {
  assert.equal(typeof captureWorkBrowser, 'function');
  const own = guest('work', 'own');
  assert.equal(await captureWorkBrowser(own, () => true), frame);
  let complete;
  own.capturePage = () => new Promise((resolve) => { complete = resolve; });
  let active = true;
  const pending = captureWorkBrowser(own, () => active);
  active = false;
  complete({ isEmpty: () => false, getSize: () => ({ width: 800, height: 400 }), resize: () => ({ toDataURL: () => frame }) });
  assert.equal(await pending, null);
});

test('filters blocked sites, browser-internal surfaces, and navigation while a frame is in flight', async () => {
  assert.equal(typeof captureWorkBrowser, 'function');
  const own = guest('work', 'own');
  let url = 'https://wx.qq.com/';
  let captures = 0;
  own.getURL = () => url;
  own.capturePage = async () => { captures++; url = 'https://web.wechat.com/'; return { isEmpty: () => true }; };
  assert.equal(await captureWorkBrowser(own, () => true), null);
  url = 'about:blank';
  assert.equal(await captureWorkBrowser(own, () => true), null);
  assert.equal(captures, 0);
  url = 'https://example.test/';
  assert.equal(await captureWorkBrowser(own, () => true), null);
  assert.equal(captures, 1);
});

function liveWork() {
  const home = { id: 'home-bot', sessionId: 'home', status: 'running' };
  store.live = null;
  store.stateAt = Date.now();
  store.state = {
    bots: [home],
    sessionMap: { home: home.id, taskSession: home.id, unrelated: 'someone-else' },
    ticketMap: { taskSession: 'working', unrelated: 'foreign' },
    taskActivity: { working: { botId: home.id, sessionId: 'taskSession' }, foreign: { botId: 'someone-else', sessionId: 'unrelated' } },
  };
}

test('limits viewers to fresh active sessions with current Bot and assignment ownership', () => {
  liveWork();
  assert.equal(activeWorkSession('home-bot'), 'home');
  assert.equal(activeWorkSession('home-bot', 'working'), 'taskSession');
  assert.equal(activeWorkSession('home-bot', 'foreign'), '');
  store.state.sessionMap.taskSession = 'someone-else';
  assert.equal(activeWorkSession('home-bot', 'working'), '');
  store.liveAt = Date.now() + 1;
  store.live = { bots: { 'home-bot': { sessionId: 'another-home', status: 'running' } }, taskActivity: { working: { botId: 'home-bot', sessionId: 'replacement' } } };
  assert.equal(activeWorkSession('home-bot'), '');
  store.state.sessionMap.taskSession = 'home-bot';
  assert.equal(activeWorkSession('home-bot', 'working'), '');
  store.stateAt = Date.now() - 20000;
  store.live.bots['home-bot'].sessionId = 'home';
  assert.equal(activeWorkSession('home-bot'), '');
});

test('discards an in-flight image on navigation or close and detaches listeners', async () => {
  liveWork();
  const source = { sessionId: 'home', ticketId: '', tabId: 'own' };
  const own = Object.assign(new EventTarget(), guest('home', 'own'));
  let complete;
  const result = { isEmpty: () => false, getSize: () => ({ width: 800, height: 400 }), resize: () => ({ toDataURL: () => frame }) };
  own.capturePage = () => new Promise((resolve) => { complete = resolve; });
  const env = { workBrowserGuest: () => own };
  BotWorkBrowserFrame({ t: (key) => key, env, botId: 'home-bot', source });
  own.dispatchEvent(new Event('did-start-navigation'));
  complete(result);
  await new Promise(setImmediate);
  assert.equal(frames.includes(frame), false);
  cleanup();
  const before = frames.length;
  own.dispatchEvent(new Event('did-navigate'));
  assert.equal(frames.length, before);
  BotWorkBrowserFrame({ t: (key) => key, env, botId: 'home-bot', source });
  cleanup();
  complete(result);
  await new Promise(setImmediate);
  assert.equal(frames.includes(frame), false);
});


test('prefers an existing browser on first click and never silently replaces an explicit choice', () => {
  const native = { key: 'native', sessionId: 'home' };
  const browser = { key: 'browser', tabId: 'tab', sessionId: 'task' };
  const env = { workBrowserGuest: () => ({}) };
  assert.equal(workScreenChoice([native, browser], '', env), browser);
  assert.equal(workScreenChoice([native, browser], 'native', env), native);
  assert.equal(workScreenChoice([native], 'browser', env), undefined);
});
