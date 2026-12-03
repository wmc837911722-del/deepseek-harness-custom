const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function ScheduleEditor(';
const context = { window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } } };
const edited = source.replace(marker, `
    globalThis.EventScheduleRules = typeof EventScheduleRules === 'function' ? EventScheduleRules : null;
${marker}`);
runInNewContext(edited, context);
const react = { createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children }) };
context.entry.factory(id => { if (id === 'react') return react; throw new Error(id); });
assert.equal(typeof context.EventScheduleRules, 'function', 'the schedules page needs an event-rule component');
assert.match(source, /h\(EventScheduleRules, \{[^}]+botId: bot\.id/);
assert.match(source, /confirmed, expectedPrompt: draft\.confirmedPrompt/);
assert.match(source, /disabled: busy \|\| !source \|\| !target \|\| !confirmed/);
assert.match(source, /state === 'waiting'/);
process.stdout.write('event rules are mounted under the Bot schedules and require explicit opt-in\n');
