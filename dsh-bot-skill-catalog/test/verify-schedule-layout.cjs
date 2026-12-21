const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function ScheduleEditor(';
const requests = [];
const context = {
  window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } },
  fetch(url, options) {
    if (options.method === 'POST') requests.push({ url, body: JSON.parse(options.body) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, items: [] }) });
  },
};
runInNewContext(source.replace(marker, `    globalThis.scheduleUI = { ScheduleTiming, SchedulesTab, ScheduleEditor, buildTiming, CSS };\n${marker}`), context);

const positions = Array.from({ length: 28 }, (_, index) => index + 1).join(',');
const rule = 'DTSTART;TZID=Asia/Shanghai:20261203T100000\n' +
  `RRULE:FREQ=DAILY;BYHOUR=10,11,12,13,14,15,16,17,18,19;BYMINUTE=0,20,40;BYSECOND=0;BYSETPOS=${positions}`;
const task = { id: 'fixture', title: 'Check scheduled results', status: 'active', prompt: 'Unbroken'.repeat(40), timing: { kind: 'rrule', rrule: rule } };
const states = [[task]];
let hook = 0;
const react = {
  createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children }),
  useState(value) {
    const index = hook++;
    return [index in states ? states[index] : value, (next) => { states[index] = next; }];
  },
  useRef: (value) => ({ current: value }),
  useEffect: () => {},
};
context.entry.factory((id) => { if (id === 'react') return react; throw new Error(id); });
const { ScheduleTiming, SchedulesTab, ScheduleEditor, buildTiming, CSS } = context.scheduleUI;
const t = (key, values) => values ? `${key}:${Object.values(values).join('/')}` : key;

const timing = ScheduleTiming({ t, task });
assert.deepEqual(Array.from(timing.children[0].children, (node) => node.children[0]),
  ['scheduleDailyWindow:10:00/19:00/20', 'timingEveryMinutes:20', 'Asia/Shanghai']);
const disclosure = timing.children[1];
assert.equal(disclosure.tag, 'details');
assert.equal(disclosure.children[0].tag, 'summary');
assert.equal(disclosure.children[1].children[0], rule);

for (const exceptionRule of [rule + ';BYDAY=MO,WE', rule + '\nEXDATE:20261205T100000']) {
  const custom = ScheduleTiming({ t, task: { timing: { kind: 'rrule', rrule: exceptionRule } } });
  assert.equal(custom.children[0].children[0].children[0], 'scheduleCustomRecurrence');
  assert.equal(custom.children[1].children[1].children[0], exceptionRule);
}
assert.equal(ScheduleTiming({ t, task: { timing: { kind: 'every', every_seconds: 1200 } } }).children[0], 'timingEveryMinutes:20');

function flatten(node) {
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (node?.children) return [node, ...node.children.flatMap(flatten)];
  return [];
}
function page() {
  hook = 0;
  return flatten(SchedulesTab({ t, bot: { id: 'bot', name: 'Scheduler' }, toast: () => {} }));
}
const initial = page();
assert.ok(initial.some((node) => node.attrs.className === 'dshb-card dshb-schedule-card'));
const actions = initial.find((node) => node.attrs.className === 'dshb-schedule-actions');
assert.deepEqual(Array.from(actions.children, (node) => node.attrs.title), ['pause', 'runNow', 'edit', 'delete']);
assert.match(CSS, /\.dshb-schedule-card\{[^}]*flex-wrap:wrap/);
assert.match(CSS, /\.dshb-schedule-rule pre\{[^}]*white-space:pre-wrap;overflow-wrap:anywhere/);

actions.children[2].attrs.onClick();
const editor = () => page().find((node) => node.tag === ScheduleEditor);
const editing = editor().attrs.value;
assert.equal(editing.form.mode, 'rrule');
assert.equal(buildTiming(editing.form).rrule, rule);
editor().attrs.onChange({ ...editing, title: 'Updated title' });
editor().attrs.onSave();
assert.deepEqual(requests[0], {
  url: '/__dsh_bots/schedules/save', body: { botId: 'bot', id: task.id, title: 'Updated title' },
});

const editorTree = () => { const node = editor(); return flatten(node.tag(node.attrs)); };
assert.ok(editorTree().some((node) => node.tag === ScheduleTiming && node.attrs.task.timing.rrule === rule));
editorTree().find((node) => node.attrs['data-dsh-bots-mode'] === 'daily').attrs.onClick();
editor().attrs.onSave();
assert.equal(requests[1].body.timing.kind, 'daily');

function editTiming(initial, update = null) {
  task.timing = initial;
  page().find(node => node.attrs.className === 'dshb-schedule-actions').children[2].attrs.onClick();
  const draft = editor().attrs.value;
  const start = requests.length;
  editor().attrs.onChange(update ? { ...draft, form: { ...draft.form, ...update } } : { ...draft, prompt: 'Revised prompt' });
  editor().attrs.onSave();
  assert.equal(requests.length, start + 1);
  const patch = requests.at(-1).body;
  if (!update) assert.deepEqual(patch, { botId: 'bot', id: task.id, prompt: 'Revised prompt' });
  return { draft, patch };
}

const ninety = { kind: 'every', every_seconds: 90 };
assert.equal(ScheduleTiming({ t, task: { timing: ninety } }).children[0], 'timingEverySeconds:90');
const { draft } = editTiming(ninety);
assert.equal(draft.form.everyN, 90);
assert.equal(draft.form.everyUnit, 'seconds');
assert.equal(buildTiming(draft.form).every_seconds, 90);
assert.equal(editTiming(ninety, { everyN: 91 }).patch.timing.every_seconds, 91);
assert.equal(buildTiming({ ...draft.form, everyN: 59 }).error, 'errEvery');
const at = { kind: 'at', at: '2030-04-13T10:12:13.500Z' };
assert.equal(buildTiming(editTiming(at).draft.form).at, at.at);
const daily = { kind: 'daily', daily: { time: '10:12:13', time_zone: 'Asia/Shanghai' } };
assert.equal(buildTiming(editTiming(daily).draft.form).daily.time, '10:12:13');
assert.deepEqual(editTiming(daily, { tz: 'America/New_York' }).patch.timing.daily, { time: '10:12:13', time_zone: 'America/New_York' });
editTiming({ kind: 'weekly', weekly: { weekdays: [1, 3], time: '20:37:06', time_zone: 'Europe/Berlin' } });
editTiming({ kind: 'cron', cron: { expression: '0 8 * * 1', time_zone: 'UTC' } });
editTiming({ kind: 'rrule', rrule: rule });
console.log('Verified schedule partial updates, exact seconds, zones, RRULE and deliberate edits.');
