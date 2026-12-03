const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function BotDetail(';
assert.ok(source.includes(marker));
const context = { setTimeout, window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } } };
const exportHelpers = '    globalThis.fixture = { botWorkRows: typeof botWorkRows === "function" ? botWorkRows : null, botWorkTicketSession: typeof botWorkTicketSession === "function" ? botWorkTicketSession : null, botWorkBrowserTab: typeof botWorkBrowserTab === "function" ? botWorkBrowserTab : null, revealBotWorkBrowser: typeof revealBotWorkBrowser === "function" ? revealBotWorkBrowser : null };\n';
runInNewContext(source.replace(marker, exportHelpers + marker), context);
context.entry.factory((id) => {
  if (id === 'react') return { createElement() {}, useEffect() {}, useRef() {}, useState() {} };
  throw new Error('Optional module omitted');
});
const { botWorkRows, botWorkTicketSession, botWorkBrowserTab, revealBotWorkBrowser } = context.fixture;

const row = (id, botId, stage, extra = {}) => ({ id, botId, stage, title: id, ...extra });
const live = (botId, title, stepAt) => ({ botId, title, stepAt, kind: 'tool', tool: 'read_file' });

test('live status and recent task ownership stay on the selected Bot', () => {
  assert.ok(botWorkRows, 'The Bot work preview should have a scoped entry selector.');
  const rows = botWorkRows('selected', [
    row('own', 'selected', 'working'),
    row('done', 'selected', 'done', { updatedAt: 4 }),
    row('foreign', 'other', 'working'),
    row('moved', 'selected', 'queued'),
    row('archived', 'selected', 'done', { archivedAt: 7 }),
  ], {
    'new-live': live('selected', 'new task live title', 100),
    foreign: live('other', 'other Bot private progress', 200),
    moved: live('other', 'reassigned during polling', 300),
  }, [row('needs-you', 'selected', 'question', { asking: true })]);
  assert.deepEqual(Array.from(rows.open, (entry) => entry.id), ['needs-you', 'new-live', 'own']);
  assert.deepEqual(Array.from(rows.recent, (entry) => entry.id), ['done']);
  assert.equal(rows.open[1].title, 'new task live title');
});

test('native workspace links require matching ticket and selected Bot ownership', () => {
  assert.ok(botWorkTicketSession, 'The native opening should verify its scoped ownership.');
  const state = {
    ticketMap: { 'session-own': 'task-own', 'session-other': 'task-other' },
    sessionMap: { 'session-own': 'selected', 'session-other': 'other' },
  };
  assert.equal(botWorkTicketSession('selected', 'task-own', state), 'session-own');
  assert.equal(botWorkTicketSession('selected', 'task-other', state), '');
  assert.equal(botWorkTicketSession('selected', 'untouched', state), '');
  assert.equal(botWorkTicketSession('selected', 'task-own', { ...state, sessionMap: {} }), '');
});

test('browsers must already exist in the exact session and opening only reveals that tab', async () => {
  assert.ok(botWorkBrowserTab && revealBotWorkBrowser, 'Missing native browser handoff');
  let mounted = 'owner';
  let panel = null;
  let expanded = false;
  let inv = [
    { sessionId: 'owner', tabId: 'document', kind: 'document' },
    { sessionId: 'other', tabId: 'other-browser', kind: 'browser' },
    { sessionId: 'owner', tabId: 'owner-browser', kind: 'browser' },
  ];
  const actions = [];
  const sidebar = {
    openTabs: { getSnapshot: () => inv },
    mounted: { getSnapshot: () => mounted },
    focus: (tabId) => actions.push(['focus', tabId]),
    isExpanded: () => expanded,
    toggleExpanded() { actions.push(['expand']); expanded = !expanded; },
  };
  assert.equal(botWorkBrowserTab(sidebar, 'owner'), 'owner-browser');
  assert.equal(botWorkBrowserTab(sidebar, 'missing'), '');
  assert.equal(await revealBotWorkBrowser(sidebar, () => panel, 'owner', 'owner-browser'), true);
  assert.deepEqual(actions, [['focus', 'owner-browser'], ['expand']]);

  mounted = 'other';
  assert.equal(await revealBotWorkBrowser(sidebar, () => panel, 'owner', 'owner-browser'), false);
  mounted = 'owner';
  panel = 'bots';
  assert.equal(await revealBotWorkBrowser(sidebar, () => panel, 'owner', 'owner-browser'), false);
  panel = null;
  inv = [{ sessionId: 'owner', tabId: 'new-browser', kind: 'browser' }];
  assert.equal(await revealBotWorkBrowser(sidebar, () => panel, 'owner', 'owner-browser'), false);
  assert.deepEqual(actions, [['focus', 'owner-browser'], ['expand']]);
});
