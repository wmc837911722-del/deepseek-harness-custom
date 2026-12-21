const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    /** Every task: what needs you';
assert.ok(source.includes(marker));
let detail;
const React = {
  createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs ?? {}, children }),
  useEffect() {},
  useMemo(compute) { return compute(); },
  useRef(value) { return { current: value }; },
  useState(value) {
    const initial = detail ?? (typeof value === 'function' ? value() : value);
    detail = undefined;
    return [initial, () => {}];
  },
};
const sandbox = { window: { __ModuleLoader__: { load({ factory }) {
  factory(name => {
    if (name === 'react') return React;
    throw new Error('Optional fixture module: ' + name);
  });
} } } };
runInNewContext(source.replace(marker, `
    globalThis.fixture = { TaskRow, TaskCard, TicketDetail, ChatWork, MessageRow, TrafficItem, ActivityEvent, SendMessageView, store, words: () => DICTIONARY };
${marker}`), sandbox);
const { TaskRow, TaskCard, TicketDetail, ChatWork, MessageRow, TrafficItem, ActivityEvent, SendMessageView, store, words } = sandbox.fixture;
const t = (key, params = {}) => (words().zh[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
store.state = { bots: [{ id: 'worker', name: '研发助手', handle: 'worker' }] };
const task = { id: 'fixture', botId: 'worker', stage: 'question', title: '排查合成交互', createdAt: Date.now(), updatedAt: Date.now() };

function nodes(element) {
  if (Array.isArray(element)) return element.flatMap(nodes);
  if (!element || typeof element !== 'object') return [];
  if (typeof element.tag === 'function') return nodes(element.tag({ ...element.attrs, children: element.children }));
  return [element, ...nodes(element.children)];
}

function text(element) {
  return nodes(element).flatMap(node => node.children.flat(Infinity).filter(child => typeof child === 'string')).join(' ');
}

function stageLabel(element, stage) {
  const chip = nodes(element).find(node => node.attrs['data-dsh-bots-stage'] === stage);
  assert.ok(chip, 'the existing stage stays attached to the status chip');
  return text(chip).trim();
}

function reportLabel(element, status) {
  const chip = nodes(element).find(node => node.attrs['data-dsh-bots-report'] === status);
  assert.ok(chip, 'the report chip carries the actual recorded status');
  return text(chip).trim();
}

test('task list and detail show the investigation status only on a pending evidence question', () => {
  for (const [row, label, placeholder] of [
    [{ ...task, awaitingEvidence: true }, '待补证据', '补充点什么…'],
    [task, '等你回答', '回答 研发助手…'],
    [{ ...task, stage: 'done', awaitingEvidence: true }, '已完成', '补充点什么…'],
  ]) {
    assert.equal(stageLabel(TaskRow({ t, row }), row.stage), label);
    detail = { ...row };
    const page = TicketDetail({ t, id: row.id, toast() {}, onBack() {} });
    assert.equal(stageLabel(page, row.stage), label);
    const composer = nodes(page).find(node => node.attrs['data-dsh-bots-ticket-composer'] === row.id);
    assert.equal(composer.attrs.placeholder, placeholder);
  }
});

test('chat progress, task links and delegation lines show the same investigation status', () => {
  const row = { ...task, awaitingEvidence: true };
  store.tickets.set(row.id, { view: row, at: Date.now() });
  assert.equal(stageLabel(TaskCard({ t, id: row.id }), 'question'), '待补证据');
  const item = TrafficItem({ t, m: { from: 'user', to: row.botId, kind: 'dm', ticket: row.id, text: row.title }, level: 'line' });
  assert.equal(stageLabel(item, 'question'), '待补证据');
  const work = ChatWork({ t, rows: [{ row, state: 'question' }] });
  const progress = nodes(work).find(node => node.attrs['data-dsh-bots-chat-work-row'] === row.id);
  assert.equal(progress.attrs['data-state'], 'question');
  assert.match(text(progress), /待补证据/);
  const open = nodes(progress).find(node => node.attrs['data-dsh-bots-chat-work-open'] === row.id);
  assert.equal(text(open).trim(), '打开任务');
});

test('an active approval keeps its own label even when the task is waiting for evidence', () => {
  const row = { ...task, awaitingEvidence: true, asking: true, askingApproval: true };
  const content = TaskRow({ t, row });
  const approval = nodes(content).find(node => node.attrs['data-dsh-bots-task-asking'] === row.id);
  assert.ok(approval);
  assert.match(text(approval), /等你批准/);
  assert.doesNotMatch(text(content), /待补证据/);
});

test('bot_send_message displays the recorded pending-evidence report instead of the proposed completion', () => {
  const block = { argsRaw: JSON.stringify({ status: 'done', text: '请求结单' }), meta: { ticket: { ...task, awaitingEvidence: true } } };
  const pending = SendMessageView({ t, phase: 'result', block });
  assert.equal(reportLabel(pending, 'question'), '待补证据');
  assert.ok(!nodes(pending).some(node => node.attrs['data-dsh-bots-report'] === 'done'));
  const ordinary = SendMessageView({ t, phase: 'result', block: { ...block, meta: { ticket: { ...task, stage: 'done' } } } });
  assert.equal(reportLabel(ordinary, 'done'), '完成');
});

test('task detail labels each report independently of its current task status', () => {
  detail = { ...task, stage: 'done', reports: [
    { at: task.createdAt, status: 'question', awaitingEvidence: true, text: '还缺实际观测' },
    { at: task.createdAt + 1, status: 'question', text: '请确认实际版本' },
  ] };
  const page = TicketDetail({ t, id: task.id, toast() {}, onBack() {} });
  assert.equal(stageLabel(page, 'done'), '已完成');
  const labels = nodes(page).filter(node => node.attrs['data-dsh-bots-report'] === 'question').map(node => text(node).trim());
  assert.deepEqual(labels, ['待补证据', '提问']);
});

test('chat log and compact activity labels preserve the recorded evidence status', () => {
  const message = { id: 'fixture-report', kind: 'reply', from: task.botId, to: 'user', ticket: task.id,
    at: task.createdAt, status: 'question', awaitingEvidence: true, text: '还缺实际观测' };
  const names = new Map();
  assert.equal(reportLabel(MessageRow({ t, m: message, botId: 'owner', names }), 'question'), '待补证据');
  assert.equal(reportLabel(TrafficItem({ t, m: message, level: 'line' }), 'question'), '待补证据');
  assert.equal(reportLabel(ActivityEvent({ t, message, names }), 'question'), '待补证据');
});
