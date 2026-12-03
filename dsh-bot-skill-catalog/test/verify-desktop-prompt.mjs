import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { personaText } = await import(pathToFileURL(join(resolve(process.argv[2]), 'lib/prompt.mjs')));

const office = {
  id: 'desk',
  handle: 'desktop-operator',
  lead: true,
  name: '桌面操作专员',
  persona: '',
  role: 'worker',
  skills: [],
  team: 'desktop',
};
const atlas = { id: 'fixture-dispatcher', handle: 'fixture-dispatcher', name: '总经理', persona: '', role: 'primary', skills: [] };
const qa = { id: 'qa', handle: 'tester', name: '软件测试工程师', persona: '', role: 'worker', skills: [], team: 'engineering' };
const fresh = { id: 'new', handle: 'new-qa', name: '新建 Bot', persona: '', role: 'worker', skills: [] };
const roster = [atlas, qa, office, fresh];
const desktopRule = (bot, people, extra) =>
  personaText(bot, people, extra).split('\n## Computer operation\n')[1]?.split('\n## ')[0] ?? '';

test('the same verified Desktop route is available in dispatcher, existing, new, and ticket sessions', () => {
  const ticket = { id: 'T1', title: 'QA', requester: { kind: 'user' } };
  const sessions = [
    [atlas, { dispatcher: 'router' }],
    [qa, { tickets: true }],
    [fresh, {}],
    [fresh, { ticket }],
  ];
  for (const [bot, extra] of sessions) {
    const rule = desktopRule(bot, roster, { ...extra, desktopOperator: { id: office.id, handle: 'stale-old-handle' } });
    assert.match(rule, /@desktop-operator.*`bot_send_message`/);
    assert.doesNotMatch(rule, /stale-old-handle/);
    assert.match(rule, /API, CLI, code, and file/);
    assert.match(rule, /normal task reporting route/);
    assert.match(rule, /`images: \[\]`.*`files: \[\]`/);
  }
});

test('the designated operator executes with Codex Desktop Computer Use and reuses Chrome tabs', () => {
  const ticket = { id: 'T2', title: 'Desk', requester: { kind: 'user' } };
  for (const extra of [{}, { ticket }]) {
    const rule = desktopRule(office, roster, { ...extra, desktopOperator: { id: office.id } });
    assert.match(rule, /Codex Desktop Computer Use/);
    assert.match(rule, /existing Google Chrome windows and tabs.*reuse the matching tab/);
    assert.match(rule, /Chrome cannot complete.*report what is blocked.*in-app browser requires its own Desktop session/);
    assert.match(rule, /verify.*UI state/i);
    assert.doesNotMatch(rule, /@desktop-operator/);
  }
});

test('missing, stale and non-authorized dispatcher targets make the UI step explicitly blocked', () => {
  for (const target of [undefined, { id: 'deleted' }, { id: qa.id }]) {
    const rule = desktopRule(atlas, roster, { desktopOperator: target, dispatcher: 'router' });
    assert.match(rule, /route is unavailable.*blocked/);
    assert.doesNotMatch(rule, /@tester|@desktop-operator/);
  }
  const duplicateLead = { ...office, id: 'other', handle: 'other' };
  const rule = desktopRule(atlas, [...roster, duplicateLead], { desktopOperator: office, dispatcher: 'router' });
  assert.match(rule, /route is unavailable.*blocked/);
});
