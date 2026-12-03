const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function ChatTab(';
assert.ok(source.includes(marker), 'the installed client still contains ChatTab');
const context = { window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } } };
const injected = source.replace(marker, `
    globalThis.fixture = {
      chatWorkRows: typeof chatWorkRows === 'function' ? chatWorkRows : null,
      ChatWork: typeof ChatWork === 'function' ? ChatWork : null,
      homeTaskScopes: typeof homeTaskScopes === 'function' ? homeTaskScopes : null,
      store,
    };
${marker}`);
let hookCursor = 0;
let hookStates = [];
const React = {
  createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs ?? {}, children }),
  useEffect() {},
  useId() { return 'fixture-work'; },
  useMemo(compute) { return compute(); },
  useRef(value) { return { current: value }; },
  useState(initial) {
    const i = hookCursor++;
    if (!(i in hookStates)) hookStates[i] = typeof initial === 'function' ? initial() : initial;
    return [hookStates[i], update => {
      hookStates[i] = typeof update === 'function' ? update(hookStates[i]) : update;
    }];
  },
};
runInNewContext(injected, context);
context.entry.factory(id => {
  if (id === 'react') return React;
  throw new Error(`Optional module unavailable in fixture: ${id}`);
});
const { chatWorkRows, ChatWork, homeTaskScopes, store } = context.fixture;
store.state = { bots: [{ id: 'worker', name: '验证 Bot', handle: 'worker' }] };

const row = (id, stage, extra = {}) => ({ id, title: `任务 ${id}`, botId: 'worker', stage, ...extra });
const ask = (ticketId, approval = false) => ({
  id: `ask-${ticketId}`,
  ticketId,
  botId: 'worker',
  sessionId: `session-${ticketId}`,
  native: approval,
  ...(approval ? { approval: { tool: 'fixture_tool' } } : {}),
  questions: [{ id: 'q1', question: `请处理 ${ticketId}` }],
});
const ticketCache = (...rows) => new Map(rows.map(view => [view.id, { view }]));
const activity = (detail) => ({ botId: 'worker', kind: 'tool', tool: 'read_file', detail, stepAt: Date.now() });
const t = (key, args) => [key, ...Object.values(args ?? {})].join(' ');
function read(input) {
  assert.equal(typeof chatWorkRows, 'function', 'the client needs a scoped chatWorkRows view');
  return chatWorkRows(input);
}
function rowById(rows, id) {
  const result = rows.find(item => item.row.id === id);
  assert.ok(result, `expected task ${id} in the current conversation`);
  return result;
}
function walk(node) {
  if (Array.isArray(node)) return node.flatMap(walk);
  if (!node || typeof node !== 'object') return [];
  if (typeof node.tag === 'function') return walk(node.tag({ ...node.attrs, children: node.children }));
  return [node, ...node.children.flatMap(walk)];
}
function visibleText(nodes) {
  return nodes.flatMap(node => node.children.flat(Infinity).filter(child => typeof child === 'string')).join(' ');
}
function render(rows) {
  assert.equal(typeof ChatWork, 'function', 'the client needs a real ChatWork view');
  hookCursor = 0;
  return walk(ChatWork({ t, rows, env: { canOpen: () => false }, onAnswered() {} }));
}

test('the current home action area excludes older home sessions and external chats', () => {
  assert.equal(typeof homeTaskScopes, 'function');
  const scope = 'panel:current';
  const items = [
    { thread: scope, ticket: 'current-home' },
    { thread: scope + ':root', ticket: 'current-topic' },
    { thread: 'panel:current-older:root', ticket: 'older-panel-topic' },
    { thread: 'slack:app:channel', ticket: 'external' },
    { ticket: 'unknown-source' },
  ];
  const threads = {
    current: { key: scope + ':root', tickets: [row('current-topic', 'working')] },
    old: { key: 'panel:older:root', tickets: [row('older-panel-topic', 'working')] },
  };
  const scoped = homeTaskScopes(scope, items, threads);
  assert.deepEqual(Array.from(scoped.items, (item) => item.ticket), ['current-home', 'current-topic']);
  assert.deepEqual(Object.keys(scoped.threads), ['current']);
});

test('scope is established only by chat messages, exact home rows, and loaded thread summaries', () => {
  const input = {
    items: [{ id: 'msg-dm', kind: 'dm', ticket: 'chat-dispatch' }],
    home: [row('home-working', 'working'), row('closed-home', 'done'), row('unsupported', 'invented')],
    threads: { root: { tickets: [row('thread-queued', 'queued'), row('home-working', 'working')] } },
    attention: [row('chat-dispatch', 'question'), row('foreign-attention', 'failed')],
    asks: [ask('chat-dispatch'), ask('foreign-ask', true)],
    activity: { 'home-working': activity('可核对的进度'), 'foreign-live': activity('无关进度') },
    tickets: ticketCache(row('foreign-cached', 'failed')),
  };
  const result = read(input);
  assert.deepEqual(Array.from(result, item => item.row.id).sort(), ['chat-dispatch', 'home-working', 'thread-queued']);
  assert.equal(rowById(result, 'chat-dispatch').ask.id, 'ask-chat-dispatch');
  assert.equal(rowById(result, 'thread-queued').state, 'queued');
  assert.equal(rowById(result, 'home-working').live.detail, '可核对的进度');
});

test('the displayed states and reasons come from real session data', () => {
  const failure = row('hard-failure', 'failed', { ended: { outcome: 'failed' }, error: '进程以非零状态结束。' });
  const reasons = read({
    home: [
      row('approval', 'working', { asking: true, askingApproval: true }),
      row('question', 'question', { lastReport: { status: 'question', preview: '需要明确交付范围。' } }),
      row('blocked', 'failed', { lastReport: { status: 'blocked', preview: '等待依赖系统开放访问。' } }),
      row('hard-failure', 'failed'),
      row('stalled', 'stalled'),
      row('working', 'working'),
      row('queued', 'queued'),
    ],
    asks: [ask('approval', true)],
    activity: { working: activity('正在读合成文件') },
    tickets: ticketCache(failure),
  });
  assert.deepEqual(Array.from(reasons, item => item.state).sort(), ['approval', 'blocked', 'failed', 'question', 'queued', 'stalled', 'working']);
  assert.equal(rowById(reasons, 'approval').ask.id, 'ask-approval');
  assert.equal(rowById(reasons, 'question').reason, '需要明确交付范围。');
  assert.equal(rowById(reasons, 'blocked').reason, '等待依赖系统开放访问。');
  assert.equal(rowById(reasons, 'hard-failure').reason, '进程以非零状态结束。');
  assert.equal(rowById(reasons, 'working').live.detail, '正在读合成文件');
});

test('a scoped handoff updates as it runs and removes finished or archived work despite stale signals', () => {
  const handoff = row('handoff', 'queued', { updatedAt: 1 });
  const stale = {
    home: [handoff, row('archived', 'working')],
    attention: [row('handoff', 'working')],
    asks: [ask('handoff', true)],
    activity: { handoff: activity('刚才的活动') },
    tickets: ticketCache(row('handoff', 'done', { updatedAt: 10 }), row('archived', 'working', { archivedAt: 10 })),
  };
  assert.equal(rowById(read({ home: [handoff] }), 'handoff').state, 'queued');
  assert.equal(rowById(read({ home: [row('handoff', 'working')] }), 'handoff').state, 'working');
  assert.equal(read(stale).length, 0);
});

test('an old approval hint does not outlive the active approval for that exact session', () => {
  const home = [row('task', 'working', { asking: true, askingApproval: true, sessionId: 'correct-session' })];
  const wrongSession = ask('task', true);
  const stale = rowById(read({ home, asks: [wrongSession] }), 'task');
  assert.equal(stale.state, 'working');
  assert.equal(stale.ask, null);
  const active = rowById(read({ home, asks: [{ ...wrongSession, sessionId: 'correct-session' }] }), 'task');
  assert.equal(active.state, 'approval');
  assert.equal(active.ask.id, wrongSession.id);
});

test('collapsed work preview is bounded and opens only an approval scoped to the displayed task', () => {
  hookStates = [];
  const rows = read({
    home: [
      row('current-approval', 'working', { title: '待操作审批', asking: true, askingApproval: true }),
      row('current-working', 'working', { title: '进行中的任务' }),
      ...Array.from({ length: 10 }, (_, i) => row(`overflow-${i}`, 'queued', { title: `排队任务_${i}_END` })),
    ],
    asks: [ask('foreign-approval', true), ask('current-approval', true)],
  });
  assert.equal(rows.length, 12);
  const collapsed = render(rows);
  const summaryText = visibleText(collapsed);
  assert.match(summaryText, /待操作审批/u);
  assert.match(summaryText, /进行中的任务/u);
  assert.doesNotMatch(summaryText, /排队任务_\d+_END|foreign-approval/u);
  const open = collapsed.find(node => node.attrs['data-dsh-bots-chat-work-ask'] === 'ask-current-approval');
  assert.ok(open, 'the summary can open the real request for this task');
  open.attrs.onClick({ stopPropagation() {} });
  const dealing = render(rows);
  assert.ok(dealing.some(node => node.attrs['data-dsh-bots-approval-allow'] === 'ask-current-approval'));
  assert.ok(dealing.some(node => node.attrs['data-dsh-bots-approval-reject'] === 'ask-current-approval'));
  assert.ok(!dealing.some(node => node.attrs['data-dsh-bots-approval-allow'] === 'ask-foreign-approval'));
});
