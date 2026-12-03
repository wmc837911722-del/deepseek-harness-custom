import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const client = readFileSync(join(process.argv[2], 'client.js'), 'utf8');
const context = {
  window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } },
};
runInNewContext(client.replace('    function TrafficItem(', `
    globalThis.renderTraffic = BotTraffic;
    globalThis.setFixtureBots = (bots) => { store.state = { bots }; };
    function TrafficItem(`), context);
context.entry.factory((id) => {
  if (id !== 'react') throw new Error(`Optional module unavailable in fixture: ${id}`);
  return {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: (initial) => [initial, () => {}],
  };
});

const t = (key, vars) => vars?.n === undefined ? key : `${key}:${vars.n}`;
const at = Date.now();
const entries = [
  { id: 'one', kind: 'dm', ticket: 'task-a', at },
  { id: 'two', kind: 'dm', ticket: 'task-a', status: 'failed', at: at + 60_000 },
  { id: 'three', kind: 'report', ticket: 'task-a', report: 'question', at: at + 120_000 },
  { id: 'four', kind: 'report', ticket: 'task-b', report: { status: 'blocked' }, at: at + 180_000 },
];

test('long inline activity groups disclose the original chronological rows', () => {
  let toggles = 0;
  const group = context.renderTraffic({ t, items: entries, level: 'line', onToggle: () => { toggles += 1; } });
  assert.equal(group.tag, 'details');
  assert.equal(group.props.open, false);
  const [summary, rows] = group.children;
  assert.equal(summary.tag, 'summary');
  assert.match(JSON.stringify(summary), /trafficSummary:4/);
  assert.match(JSON.stringify(summary), /trafficExceptions:2/);
  assert.equal(rows.props['data-dsh-bots-traffic'], 4);
  assert.deepEqual(Array.from(rows.children[0], (row) => row.props.m.id), entries.map(({ id }) => id));
  summary.props.onClick();
  summary.props.onClick();
  assert.equal(toggles, 2);
});

test('brief groups and explicit detail modes stay directly visible', () => {
  const onToggle = () => {};
  const brief = context.renderTraffic({ t, items: entries.slice(0, 3), level: 'line', onToggle });
  assert.equal(brief.tag, 'details');
  assert.equal(brief.props.open, true);
  assert.equal(brief.children[0].props.hidden, true);
  assert.equal(brief.children[1].props['data-dsh-bots-traffic'], 3);
  for (const [level, callback] of [['short', onToggle], ['full', onToggle], ['line', undefined]]) {
    const group = context.renderTraffic({ t, items: entries, level, onToggle: callback });
    assert.equal(group.tag, 'div');
    assert.equal(group.props['data-dsh-bots-traffic'], entries.length);
  }
});

test('a timeline summary previews three distinct peer Bots and discloses the remaining peers', () => {
  const bots = [
    { id: 'current', name: '总经理' },
    { id: 'design', name: '设计师' },
    { id: 'build', name: '开发工程师' },
    { id: 'qa', name: '测试工程师' },
    { id: 'ops', name: '运维工程师' },
  ];
  context.setFixtureBots(bots);
  const pairs = [['current', 'design'], ['design', 'build'], ['qa', 'build'], ['schedule', 'ops'], ['deleted-id', 'current']];
  const items = pairs.map(([from, to], index) => ({ id: index, kind: 'dm', at, from, to }));
  const [summary] = context.renderTraffic({ t, items, level: 'line', botId: 'current', onToggle() {} }).children;
  const peers = summary.children.find((node) => node?.props?.className === 'dshb-traffic-summary-peers');
  assert.ok(peers);
  const names = peers.children.flat().filter((node) => node?.props?.className === 'dshb-traffic-summary-peer');
  assert.deepEqual(Array.from(names, (node) => node.props.key), ['design', 'build', 'qa']);
  assert.match(JSON.stringify(peers), /\+1/);
  assert.match(summary.props['aria-label'], /运维工程师/);
  assert.doesNotMatch(summary.props['aria-label'], /总经理|deleted-id|scheduler/);
});
