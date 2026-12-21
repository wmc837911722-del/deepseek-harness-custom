import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const url = process.argv[2]
  ? pathToFileURL(join(resolve(process.argv[2]), 'lib/engineering-investigation.mjs'))
  : new URL('../engineering-investigation.mjs', import.meta.url);
const {
  normalizeInvestigation, normalizeInvestigationEvidence, investigationAssignment, investigationExecution, investigationReport,
} = await import(url);

const scope = { sourceDir: '/registered/example', entrypoint: 'pnpm test ticket-repro' };
const rootId = 't00000000';
const reproId = 't00000001';
const diagnosisId = 't00000002';
const lead = { id: 'bot-lead', team: 'dev', role: 'bot', lead: true, handle: 'builder' };
const tester = { id: 'bot-test', team: 'dev', role: 'bot', handle: 'tester' };
const architect = { id: 'bot-arch', team: 'dev', role: 'bot', handle: 'archit' };
const root = { id: rootId, botId: lead.id, investigation: { phase: 'coordinate', ...scope } };
const evidence = { reference: 'fixture.log#L3', observed: 'status 500', expected: 'status 200', execution: 'native-call' };

function completed(id, investigation, botId = tester.id) {
  return {
    id, botId, investigation, parentId: rootId,
    requester: { kind: 'session', botId: lead.id, ticketId: rootId },
    ended: { by: 'worker', outcome: 'done' },
    reports: [{ status: 'done', evidence }],
  };
}

const repro = completed(reproId, { phase: 'reproduce', ...scope });
const diagnosis = completed(diagnosisId, { phase: 'diagnose', ...scope, evidenceTicket: reproId }, architect.id);

test('metadata and evidence are bounded plain records', () => {
  assert.deepEqual(normalizeInvestigation({ phase: 'diagnose', sourceDir: '/registered/example/', entrypoint: ' pnpm test ', evidenceTicket: reproId, ignoreThis: true }), {
    phase: 'diagnose', sourceDir: '/registered/example', entrypoint: 'pnpm test', evidenceTicket: reproId,
  });
  assert.deepEqual(normalizeInvestigation({ phase: 'coordinate' }), { phase: 'coordinate' });
  for (const invalid of [null, [], {}, { phase: 'fix' }, { phase: 'reproduce', sourceDir: 'relative' },
    { phase: 'reproduce', entrypoint: ' ' }, { phase: 'reproduce', entrypoint: 'x'.repeat(1200) },
    { phase: 'diagnose', evidenceTicket: 'missing' }]) {
    assert.equal(normalizeInvestigation(invalid), null);
  }
  assert.deepEqual(normalizeInvestigationEvidence({ ...evidence, observed: ' status 500 ', ignored: true }), evidence);
  assert.equal(normalizeInvestigationEvidence({ ...evidence, expected: ' ' }), null);
  assert.equal(normalizeInvestigationEvidence({ ...evidence, expected: evidence.observed }), null);
  assert.equal(normalizeInvestigationEvidence({ ...evidence, observed: 'x'.repeat(5000) }), null);
});

test('coordinate starts explicitly with the dev lead and only uses a registered fallback', () => {
  assert.equal(investigationAssignment(undefined, { target: tester }), null);
  assert.equal(investigationAssignment(undefined, { parent: { id: rootId }, target: tester }), null);
  assert.deepEqual(investigationAssignment({ phase: 'coordinate', evidenceTicket: reproId }, { target: lead }), { phase: 'coordinate' });
  assert.deepEqual(investigationAssignment({ phase: 'coordinate' }, { target: lead, projectDir: scope.sourceDir }), {
    phase: 'coordinate', sourceDir: scope.sourceDir,
  });
  for (const target of [tester, { ...lead, team: 'office' }, { ...lead, role: 'primary' }]) {
    assert.throws(() => investigationAssignment({ phase: 'coordinate' }, { target }));
  }
  assert.throws(() => investigationAssignment({ phase: 'reproduce', ...scope }, { target: tester }));
  assert.throws(() => investigationAssignment({ phase: 'coordinate', ...scope }, { target: lead, projectDir: '/unrelated' }));
  assert.throws(() => investigationAssignment({ phase: 'coordinate', ...scope }, { target: lead, parent: { id: rootId } }));
});

test('reproduction inherits the coordinating scope and cannot go to the architect', () => {
  assert.deepEqual(investigationAssignment({ phase: 'reproduce', evidenceTicket: reproId }, { parent: root, target: tester }), {
    phase: 'reproduce', ...scope,
  });
  for (const target of [architect, { ...tester, name: '资深软件架构师' }, { ...tester, team: 'office' }]) {
    assert.throws(() => investigationAssignment({ phase: 'reproduce' }, { parent: root, target }));
  }
  assert.throws(() => investigationAssignment({ phase: 'reproduce', sourceDir: '/unrelated' }, { parent: root, target: tester }));
  assert.throws(() => investigationAssignment({ phase: 'reproduce', entrypoint: 'unrelated probe' }, { parent: root, target: tester }));
  assert.throws(() => investigationAssignment(undefined, { parent: root, target: tester }));
  assert.throws(() => investigationAssignment(undefined, { parent: repro, target: tester }));
  assert.equal(investigationAssignment(undefined, { parent: { ...repro, ended: undefined }, target: { ...tester, team: 'it' } }), null);
});

test('reproduction can fill missing root metadata and diagnosis uses only the accepted reproduction scope', () => {
  const unscoped = { ...root, investigation: { phase: 'coordinate' } };
  assert.deepEqual(investigationAssignment({ phase: 'reproduce', ...scope }, { parent: unscoped, target: tester }), {
    phase: 'reproduce', ...scope,
  });
  assert.deepEqual(investigationAssignment({ phase: 'reproduce', entrypoint: scope.entrypoint }, { parent: unscoped, target: tester, projectDir: scope.sourceDir }), {
    phase: 'reproduce', ...scope,
  });
  assert.throws(() => investigationAssignment({ phase: 'reproduce', sourceDir: scope.sourceDir }, { parent: unscoped, target: tester }));
  assert.deepEqual(investigationAssignment({ phase: 'diagnose', evidenceTicket: 't00000009' }, { parent: unscoped, target: architect, children: [repro] }), {
    phase: 'diagnose', ...scope, evidenceTicket: reproId,
  });
  assert.throws(() => investigationAssignment({ phase: 'diagnose', sourceDir: '/different' }, { parent: unscoped, target: architect, children: [repro] }));
  assert.throws(() => investigationAssignment({ phase: 'diagnose' }, { parent: unscoped, target: tester, children: [repro] }));
});

test('only completed evidence from a genuine same-parent reproduction unblocks diagnosis', () => {
  for (const child of [
    { ...repro, parentId: 't00000009' },
    { ...repro, requester: { ...repro.requester, ticketId: 't00000009' } },
    { ...repro, requester: { ...repro.requester, botId: 'bot-stranger' } },
    { ...repro, ended: undefined },
    { ...repro, ended: { ...repro.ended, by: 'user' } },
    { ...repro, reports: [...repro.reports, { status: 'question', evidence }] },
    { ...repro, reports: [{ status: 'done', evidence: { ...evidence, observed: '' } }] },
    { ...repro, investigation: { phase: 'reproduce', ...scope, entrypoint: 'off-scope probe' } },
  ]) {
    assert.throws(() => investigationAssignment({ phase: 'diagnose', evidenceTicket: reproId }, { parent: root, target: architect, children: [child] }));
  }
});

test('reports record only accepted proof and keep scoped missing evidence open', () => {
  const waiting = value => {
    assert.equal(value.status, 'question');
    assert.equal(value.awaitingEvidence, true);
    assert.ok(value.reason);
  };
  assert.deepEqual(investigationReport({}, 'blocked'), { status: 'blocked' });
  assert.deepEqual(investigationReport(repro, 'progress', evidence), { status: 'progress' });
  assert.deepEqual(investigationReport(repro, 'done', evidence), { status: 'done', evidence });
  for (const status of ['done', 'question', 'blocked']) waiting(investigationReport(repro, status));
  waiting(investigationReport({ ...diagnosis, investigation: { phase: 'diagnose', ...scope } }, 'done', evidence));
  waiting(investigationReport(repro, 'done', { ...evidence, execution: undefined }));
  assert.deepEqual(investigationReport(diagnosis, 'done', evidence), { status: 'done', evidence });
});

test('coordination can finish only after reproduction and linked diagnosis both report completed evidence', () => {
  assert.deepEqual(investigationReport(root, 'done', undefined, [repro, diagnosis]), { status: 'done' });
  assert.equal(investigationReport({ ...root, lastHumanAt: 100 }, 'done', undefined, [repro, diagnosis]).awaitingEvidence, true);
  for (const children of [
    [repro], [diagnosis], [repro, { ...diagnosis, parentId: 't00000009' }],
    [repro, { ...diagnosis, investigation: { ...diagnosis.investigation, evidenceTicket: 't00000009' } }],
    [repro, { ...diagnosis, investigation: { ...diagnosis.investigation, sourceDir: '/different' } }],
    [repro, { ...diagnosis, reports: [{ status: 'done', evidence: {} }] }],
    [repro, { ...diagnosis, reports: { status: 'done', evidence } }],
    [repro, { ...diagnosis, ended: { by: 'worker', outcome: 'stopped' } }],
  ]) {
    const result = investigationReport(root, 'done', evidence, children);
    assert.equal(result.status, 'question');
    assert.equal(result.awaitingEvidence, true);
  }
});

test('only a retained successful and relevant tool call counts as execution', () => {
  const call = (name, args, time = 10) => ({ time, type: 'tool/call', data: { callId: 'x', name, arguments: args } });
  const result = (isError, text = 'observed test evidence') => ({ time: 11, type: 'tool/result',
    data: { message: { isError, toolCallId: 'x', content: [{ type: 'text', text }] } } });
  assert.equal(investigationExecution(repro, [call('bash', { command: scope.entrypoint }), result(false)]), 'x');
  assert.equal(investigationExecution(repro, [call('bash', { command: 'pwd' }), result(false)]), undefined);
  assert.equal(investigationExecution(repro, [call('bash', { command: scope.entrypoint }), result(true)]), undefined);
  assert.equal(investigationExecution({ ...repro, lastHumanAt: 11 }, [call('bash', { command: scope.entrypoint }), result(false)]), 'x');
  assert.equal(investigationExecution({ ...repro, investigationAttemptAt: 11 }, [call('bash', { command: scope.entrypoint }), result(false)]), undefined);
  const file = scope.sourceDir + '/source.js';
  const reference = { reference: file + ':42' };
  assert.equal(investigationExecution(diagnosis, [call('read', { path: file }), result(false)], reference), 'x');
  assert.equal(investigationExecution(diagnosis, [call('read', { path: file }), result(false, 'File is empty')], reference), undefined);
  assert.equal(investigationExecution(diagnosis, [call('grep', { path: file }), result(false, 'No matches')], reference), undefined);
  assert.equal(investigationExecution(diagnosis, [call('read', { path: file }), result(false)], { reference: '/different' }), undefined);
  assert.equal(investigationExecution(diagnosis, [call('read', { path: file }), result(false)], { reference: file + '.old:5' }), undefined);
});

test('native journal replay accepts bounded JSON arguments and ignores invalid shapes', () => {
  const events = (name, raw, text) => [
    { time: 10, type: 'tool/call', data: { callId: 'native-call', name, arguments: raw } },
    { time: 11, type: 'tool/result', data: { message: {
      toolCallId: 'native-call', isError: false, content: [{ type: 'text', text }],
    } } },
  ];
  const replay = JSON.stringify({ command: scope.entrypoint });
  assert.equal(investigationExecution(repro, events('bash', replay, 'actual reproduction')), 'native-call');
  const file = scope.sourceDir + '/source.js';
  const read = JSON.stringify({ file_path: file, offset: 42, limit: 1 });
  const content = `<path>${file}</path>\n<type>file</type>\n<content>\n42: inspected source\n</content>`;
  assert.equal(investigationExecution(diagnosis, events('read', read, content), { reference: file + ':42' }), 'native-call');
  assert.equal(investigationExecution(diagnosis, events('read', read, content), { reference: `\`${file}\`#L42` }), 'native-call');
  for (const [reference, rendered] of [
    [file + ':9000', content],
    [file, content],
    [file + ':42', content.replace('42: inspected source', '(End of file - total 0 lines)')],
    [file + ':42', content.replace('42: inspected source', '42: ')],
    [file + ':42', content.replace(`<path>${file}</path>`, '<path>/unrelated/source.js</path>')],
  ]) {
    assert.equal(investigationExecution(diagnosis, events('read', read, rendered), { reference }), undefined);
  }
  for (const raw of ['{unclosed', 'null', '[]', replay + ' '.repeat(64 * 1024)]) {
    assert.equal(investigationExecution(repro, events('bash', raw, 'not valid proof')), undefined);
  }
});

test('Windows investigation supports drive and UNC sources and exact PowerShell execution', () => {
  const sourceDir = 'C:/projects/example';
  const projectDir = 'c:\\projects';
  const root = investigationAssignment({ phase: 'coordinate', sourceDir }, { target: lead, projectDir });
  assert.equal(root.sourceDir, sourceDir);
  for (const path of ['C:\\projects-other', 'C:\\projects\\..\\other', 'D:\\projects\\example', 'C:relative']) {
    assert.throws(() => investigationAssignment({ phase: 'coordinate', sourceDir: path }, { target: lead, projectDir }));
  }
  assert.equal(normalizeInvestigation({ phase:'coordinate', sourceDir:'\\\\files\\share\\src' }).sourceDir, '//files/share/src');
  const run = (ticket, name, args, reference) => investigationExecution(ticket, [
    { time: 1, type: 'tool/call', data: { callId: 'wc', name, arguments: args } },
    { time: 2, type: 'tool/result', data: { message: {
      toolCallId: 'wc', isError:false, content: [{ type:'text', text:'observed fixture' }],
    } } },
  ], { reference });
  assert.equal(run(repro, 'pwsh', { command: scope.entrypoint }), 'wc');
  assert.equal(run(repro, 'pwsh', { command: 'Get-Date' }), undefined);
  const job = { ...diagnosis, investigation: { ...diagnosis.investigation, sourceDir } };
  const file = 'c:\\projects\\example\\source.rs';
  assert.equal(run(job, 'read', { path:file }, file + ':3'), 'wc');
  assert.equal(run(job, 'read', { path:file }, 'D:\\projects\\example\\source.rs:3'), undefined);
});
