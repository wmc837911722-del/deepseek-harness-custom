const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const filename = process.argv[2];
const source = fs.readFileSync(filename, 'utf8');
const marker = '    /** Every task: what needs you';
assert(source.includes(marker));
const react = {
  createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children }),
  useEffect() {},
  useRef(value) { return { current: value }; },
  useState(value) { return [value, () => {}]; },
};
const sandbox = { window: { __ModuleLoader__: { load({ factory }) {
  factory(name => {
    if (name === 'react') return react;
    throw new Error('Isolated fixture does not expose ' + name);
  });
} } } };
const modified = source.replace(marker, '    globalThis.fixture = { MessageList, MessageRow, TaskCard, store };\n' + marker);
vm.runInNewContext(modified, sandbox, { timeout: 2500 });
const { MessageList, MessageRow, TaskCard, store } = sandbox.fixture;
function all(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(all);
  if (typeof node.tag === 'function') return all(node.tag({ ...node.attrs, children: node.children }));
  return [node, ...all(node.children)];
}
function find(nodes, attr) {
  return nodes.filter(node => node.attrs[attr] !== undefined);
}
function visibleText(node) {
  return all(node).flatMap(part => part.children.flat(Infinity).filter(child => typeof child === 'string')).join(' ');
}
const t = (key, args) => ({ stage_done:'已完成', openTask:'打开任务', approvalChip:'等你批准' })[key] ?? key;
store.state = { bots:[{ id:'desk', name:'调度助手', handle:'desk' }, { id:'worker', name:'研发助手', handle:'worker' }] };
const message = { id:'fixture-message', kind:'reply', from:'worker', to:'user', ticket:'fixture-task', text:'这是合成答复。', at:Date.now() };
function render(view, changes = {}, grouped = false) {
  store.tickets.clear();
  if (view) store.tickets.set('fixture-task', { view:{ id:'fixture-task', title:'合成任务', ...view } });
  return all(MessageRow({ t, m:{ ...message, ...changes }, botId:'desk', grouped, names:new Map() }));
}
const compact = 'data-dsh-bots-worker-task-complete';
const genericLink = 'data-dsh-bots-report-task';
const taskCard = 'data-dsh-bots-task-card';
const asking = 'data-dsh-bots-task-asking';
const stage = 'data-dsh-bots-stage';
const initial = render({ stage:'done' }, { status:'done' });
assert.equal(find(initial, taskCard).length, 1);
assert.equal(find(initial, genericLink).length, 0);
assert.equal(find(initial, compact).length, 1);
assert.match(find(initial, compact)[0].attrs['aria-label'], /打开任务.*合成任务.*已完成/);
let stopped = false;
find(initial, compact)[0].attrs.onClick({ stopPropagation() { stopped = true; } });
assert(stopped);
assert.equal(store.nav.view, 'tasks');
assert.equal(store.nav.ticket, 'fixture-task');
const legacy = render({ stage:'done' });
assert.equal(find(legacy, compact).length, 1);
for (const category of ['working','queued','failed','stalled','question']) {
  const nodes = render({ stage:category });
  assert.equal(find(nodes, taskCard).length, 1);
  assert.equal(find(nodes, compact).length, 0);
  assert.equal(find(nodes, stage)[0].attrs[stage], category);
}
const approval = render({ stage:'working', asking:true, askingApproval:true });
assert.equal(find(approval, asking).length, 1);
assert(find(approval, asking)[0].children.flat(Infinity).includes('等你批准'));
assert.equal(find(approval, compact).length, 0);
const historicalBlock = render({ stage:'done' }, { status:'blocked' });
assert.equal(find(historicalBlock, compact).length, 0);
assert.equal(find(historicalBlock, 'data-dsh-bots-report')[0].attrs['data-dsh-bots-report'], 'blocked');
const error = render({ stage:'done' }, { error:'合成失败' });
assert.equal(find(error, compact).length, 0);
assert.equal(find(error, 'data-dsh-bots-turn-failed').length, 1);
assert.equal(find(render(null), taskCard).length, 1);
const direct = render({ stage:'done' }, { from:'desk' });
assert.equal(find(direct, genericLink).length, 1);
assert.equal(find(direct, taskCard).length, 0);
assert.equal(find(render({ stage:'done' }, {}, true), taskCard).length, 0);
const normalCard = all(TaskCard({ t, id:'fixture-task', botId:'worker', stage:'done' }));
assert.equal(find(normalCard, taskCard).length, 1);
assert.equal(find(normalCard, compact).length, 0);
store.tickets.set('fixture-task', { view: { id: 'fixture-task', title: '合成任务', stage: 'done' } });
const question = { ...message, id: 'fixture-question', status: 'question', text: '是否批准合成任务？', thread: 'panel:desk:fixture-thread', topic: 'fixture-thread' };
const completed = { ...question, id: 'fixture-done', status: 'done', text: '合成任务已完成。', at: message.at + 1_000 };
const twoReports = all(MessageList({ t, items: [question, completed], botId: 'desk', empty: null }));
assert.equal(find(twoReports, compact).length, 1, 'a completion after a different worker report retains its own entry');

function questionRow(items, view = { stage: 'done' }) {
  store.tickets.set('fixture-task', { view: { id: 'fixture-task', title: '合成任务', ...view } });
  const timeline = all(MessageList({ t, items, botId: 'desk', empty: null }));
  const row = timeline.find(node => node.attrs['data-dsh-bots-msg-id'] === question.id);
  assert.ok(row, 'the historical question is still in the conversation');
  assert.match(visibleText(row), /是否批准合成任务？/u);
  return { timeline, row: all(row) };
}

function taskActions(row) {
  return row.filter(node => node.tag === 'button' && (
    node.attrs[taskCard] === 'fixture-task' || node.attrs[genericLink] === 'fixture-task' ||
    node.attrs.title === t('openTask') || visibleText(node).includes(t('openTask'))
  ));
}

test('a historical question has no repeated task action when the same thread shows completion', () => {
  const { timeline, row } = questionRow([question, completed]);
  assert.equal(find(row, 'data-dsh-bots-report')[0].attrs['data-dsh-bots-report'], 'question');
  assert.equal(find(timeline, compact).length, 1);
  assert.equal(taskActions(row).length, 0);
});

test('a historical question offers one neutral task action when this thread shows no completion', () => {
  const otherThreadCompletion = { ...completed, thread: 'panel:desk:other-thread', topic: 'other-thread' };
  for (const items of [[question], [question, otherThreadCompletion]]) {
    const { row } = questionRow(items);
    const actions = taskActions(row);
    assert.equal(actions.length, 1);
    assert.equal(visibleText(actions[0]).trim(), '打开任务');
    assert.equal(find(row, stage).length, 0);
    assert.equal(find(row, compact).length, 0);
    actions[0].attrs.onClick({ stopPropagation() {} });
    assert.equal(store.nav.view, 'tasks');
    assert.equal(store.nav.ticket, 'fixture-task');
  }
});

test('a current approval still shows the full task card', () => {
  const { row } = questionRow([question], { stage: 'working', asking: true, askingApproval: true });
  assert.equal(find(row, taskCard).length, 1);
  assert.match(visibleText(find(row, taskCard)[0]), /合成任务.*等你批准/u);
  assert.equal(find(row, asking).length, 1);
  assert.equal(find(row, compact).length, 0);
});
