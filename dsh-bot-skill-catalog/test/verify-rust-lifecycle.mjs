import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const load = name => import(pathToFileURL(resolve(process.argv[2], 'lib', name + '.mjs')));
const { createTickets, stageOf, stagesOf } = await load('tickets');
const { createNeeds, needStatus } = await load('needs');
const { createStore } = await load('store');
const { routeInbound, threadKey, addressedBot, createOrigins } = await load('threads');
const { seqByTime, forkPoint } = await load('discussions');
const { rotationReason } = await load('topics');
const { isTransient, checkTickets, retryDelay, requesterReminders } = await load('watchdog');
const { rustCall } = await load('rust-core');
const fixture = t => {
  const path = mkdtempSync(join(tmpdir(), 'dsh-rust-lifecycle-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};

test('a question, a stop, a retry and permanent archive update both board and task', t => {
  let clock = 100;
  const now = () => ++clock;
  const path = fixture(t);
  const queue = createTickets(path, { now });
  const board = createNeeds(path, { now });
  const card = board.create({ title: 'compare', todo: true });
  assert.equal(needStatus(card, [], stageOf).status, 'todo');
  board.start(card.id, { botId: 'router' });
  const job = queue.create({ botId: 'worker', title: 'test', requester: { sessionId: 'ask' } });
  const { id } = job;
  board.addTicket(card.id, id);
  const status = () => needStatus(card, [job], stageOf).status;
  assert.equal(stageOf(job), 'queued');
  queue.start(id);
  assert.equal(stageOf(job), 'working');
  assert.throws(() => queue.addReport(id, { status: 'typo' }), /report status/);
  assert.equal(job.reports.length, 0);
  queue.addReport(id, { status: 'question', text: 'which?' });
  assert.deepEqual(stagesOf([job]), ['question']);
  assert.equal(status(), 'waiting');
  queue.touch(id, { requester: true });
  assert.equal(stageOf(job), 'working');
  queue.end(id, { by: 'user', outcome: 'stopped' });
  assert.equal(queue.resume(id), null);
  assert.equal(queue.resume(id, { force: true }).id, id);
  queue.addReport(id, { status: 'done', text: 'ok' }, { keepOpen: true });
  assert.equal(status(), 'working');
  queue.addReport(id, { status: 'done', text: 'delivered' });
  assert.equal(status(), 'done');
  queue.archive(id);
  const restored = createTickets(path, { now });
  assert.equal(restored.resume(id, { force: true }), null);
  assert.equal(restored.resume('missing'), undefined);
  assert.equal(createTickets(path, { now, retain: () => true }).prune({ keepEnded: 0 }).tickets, 0);
  board.close(card.id, { outcome: 'done' });
  assert.equal(status(), 'done');
});

test('appointments and default approvals are scoped to the corresponding write', t => {
  const dir = fixture(t);
  const db = createStore(dir, { defaultAutoApprove: true });
  const a = db.save({ name: 'A', handle: 'alpha', team: 'ui', lead: true });
  assert.equal(a.role, 'primary');
  assert.equal(a.lead, undefined);
  const b = db.save({ name: 'B', handle: 'beta', team: 'ui', lead: true, autoApprove: false });
  const c = db.save({ name: 'C', handle: 'gamma', team: 'ui', lead: true }, { allowApprovalDefault: false });
  assert.equal(db.get(b.id).lead, undefined);
  assert.equal(db.get(b.id).autoApprove, undefined);
  assert.equal(c.autoApprove, undefined);
  assert.throws(() => db.save({ name: 'D', handle: 'beta' }), /taken/);
  assert.equal(db.save({ id: c.id, team: 'qa' }).lead, undefined);
  db.save({ id: b.id, lead: true });
  db.remove(a.id);
  const reopened = createStore(dir);
  assert.equal(reopened.get(b.id).role, 'primary');
  assert.equal(reopened.get(b.id).lead, undefined);
  assert.equal(reopened.get(c.id).autoApprove, undefined);
  const decision = (enabled, tool, aborted = false) => rustCall('bots.governance.approval',
    { tool, enabled, aborted, interactive: ['desktop', 'screenshot'] });
  assert.equal(decision('true', 'ordinary'), 'ask');
  assert.equal(decision(true, 'desktop'), 'ask');
  assert.equal(decision(true, 'screenshot'), 'ask');
  assert.equal(decision(true, 'ordinary', true), 'cancelled');
  assert.equal(decision(true, 'ordinary'), 'allowed-once');
});

test('routing distinguishes private whole-chat replies from directed and mixed-thread replies', () => {
  const owner = { id: '1', handle: 'primary' }, bot = { id: '2', handle: 'dev' };
  const roster = [owner, bot];
  const key = threadKey('telegram', 'key', { chatId: '123' });
  const first = { id: '1', reports: [{ status: 'question', at: 10 }], threads: [key] };
  const second = { ...first, id: '2' };
  const route = (subscribers, options = {}, text = 'hello') => routeInbound({ text, threadKey: key },
    { owner, roster, subscribers, ...options });
  assert.deepEqual(addressedBot('@DEV： 请继续', roster), { bot, text: '请继续' });
  assert.equal(route([first], {}, '@primary: hi').addressed, true);
  assert.equal(route([first], {}, '@dev: hi').to, 'bot-home');
  assert.equal(route([first, second]).to, 'router');
  assert.deepEqual(route([first, first]).tickets, [first]);
  first.lastHumanAt = 11;
  assert.deepEqual(route([first, second]).tickets, [second]);
  assert.equal(route([first]).to, 'router');
  assert.equal(route([first], { live: () => true }).to, 'tickets');
  const origins = createOrigins();
  origins.noteInput('a', { threadKey: key });
  assert.equal(origins.replyPlan('a').mode, 'thread');
  origins.noteInput('a');
  assert.equal(origins.replyPlan('a').mode, 'choose');
  assert.equal(origins.replyPlan('b').mode, 'panel');
});

test('discussion anchoring and topic rotation preserve the question and its response', () => {
  const events = [{ time: 100, type: 'user/message', seq: 1 }, { time: 5000, type: 'turn/end', seq: 4 }];
  assert.equal(seqByTime(events, { at: 100, fromPerson: true }), 4);
  assert.equal(seqByTime(events, { at: 100 }), 1);
  assert.deepEqual(forkPoint({ thread: { sessionId: 'x', seq: 0 }, fallback: 'y' }), { sessionId: 'x', seq: 0 });
  const topic = { tasks: 2, lastActiveAt: 100, lastPrompt: 2000 };
  const rules = { maxContextK: 2, idleHours: 1 };
  assert.equal(rotationReason(topic, rules, { now: 101, trigger: 'user' }), 'context');
  assert.equal(rotationReason(topic, rules, { now: 101, trigger: 'dm' }), '');
  assert.equal(rotationReason(topic, rules, { now: 3600100 }), 'idle');
});

test('retry, stall and requester grace policies cross the shipped bridge', () => {
  const error = new Error('nested', { cause: Object.assign(new Error('timeout'), { status: 503 }) });
  assert.equal(isTransient(error), true);
  error.cause = error;
  assert.equal(isTransient(error), false);
  assert.equal(isTransient({ status: 429, code: 'insufficient_quota' }), false);
  assert.deepEqual([0, 1, 2, 3].map(retryDelay), [15000, 30000, 60000, undefined]);
  const ticket = { id: 't12345678', startedAt: 10, requester: { kind: 'session', sessionId: 'ask' } };
  const item = { ticket, stage: 'working', agentStatus: 'idle' };
  assert.equal(checkTickets([item], {}, 1300000)[0].kind, 'nudge');
  assert.deepEqual(checkTickets([{ ...item, backgroundJobs: 1 }], {}, 1300000), []);
  ticket.nudgedAt = 1300000;
  assert.equal(checkTickets([item], {}, 2600000)[0].kind, 'stall');
  ticket.ended = { at: 2600000, outcome: 'done', by: 'worker' };
  item.stage = 'done';
  const facts = { ask: { status: 'idle' } };
  assert.deepEqual(requesterReminders([item], facts, 2600001), []);
  assert.deepEqual(requesterReminders([item], facts, 2700000)[0].ticketIds, [ticket.id]);
  facts.ask.remindedAt = 2700000;
  assert.deepEqual(requesterReminders([item], facts, 2800000), []);
});

test('recurring schedule, routing authority and dispatcher wait limits', async () => {
  const { timingFrom, noWaitReason } = await load('prompt');
  const timing = timingFrom({ kind: 'weekly', weekdays: [7, 3, 7, 9], time: '9:5' }, 'Asia/Shanghai');
  assert.deepEqual(timing.weekly, { weekdays: [3, 7], time: '09:05:00', time_zone: 'Asia/Shanghai' });
  assert.throws(() => timingFrom({ kind: 'daily', time: '24:00' }), /HH:MM/);
  assert.throws(() => timingFrom({ kind: 'every', every_minutes: 0 }), /at least/);
  assert.equal(noWaitReason({ name: 'pwsh', arguments: { timeoutMs: 30000 } }), undefined);
  assert.match(noWaitReason({ name: 'bash', arguments: { timeoutMs: 30001 } }), /Refused/);
  assert.match(noWaitReason({ name: 'job_output', arguments: { wait: true } }), /Refused/);
  assert.throws(() => rustCall('bots.scheduling.check', { actor: 'a', target: 'b', head: 'c' }), /dispatcher/);
  assert.equal(rustCall('bots.scheduling.check', { actor: 'a', target: 'b', head: 'b' }), null);
});

test('per-model pricing, previous period, missing prices and per-run aggregation', async () => {
  const { priceOf, compactPrices, costOf } = await load('prices');
  const { ticketUsage, report, todayByBot, rangeOf } = await load('usage');
  const entry = input => ({ input_cost_per_token: input, output_cost_per_token: 3e-6 });
  const catalog = compactPrices({ 'other/demo': entry(1e-6),
    'vendor/demo': { ...entry(2e-6), litellm_provider: 'anthropic' } });
  const price = model => priceOf(model, {}, catalog);
  assert.equal(price('demo').input, 2);
  assert.equal(price('demo-v1').approximate, true);
  assert.equal(priceOf('vendor/demo', { demo: { input: 10 } }, catalog).input, 10);
  assert.equal(costOf(price('demo'), { i: 10, o: 5 }).amount, 0.000035);
  const opts = { price, tz: 480, range: 'today', now: 1700000000000 };
  const { from } = rangeOf('today', opts.tz, opts.now);
  const row = { b: 'bot', p: 'vendor', m: 'demo', r: 'chat', k: 'run', tk: 'ticket', i: 10, o: 5, cr: 0, cw: 0 };
  const calls = [{ ...row, t: from - 1 }, { ...row, t: from }, { ...row, t: from + 1, m: 'unknown' }];
  const data = { calls, tasks: [{ b: 'bot', id: 'run', t: 'ticket', start: from, end: from + 2 }] };
  const result = report(data, opts);
  assert.equal(result.totals.tokens, 30);
  assert.equal(result.prev.tokens, 15);
  assert.equal(result.totals.unpriced, 15);
  assert.equal(result.series[0].tokens, 30);
  assert.equal(result.tickets[0].runs, 1);
  assert.equal(ticketUsage(data, 'ticket', price).runs[0].tokens, 45);
  assert.deepEqual(todayByBot(calls, opts.tz, opts.now), { bot: 30 });
});

test('memory edits protect pinned notes, normalize duplicates and expire unpinned entries', async t => {
  const { createMemory, applyOps, expired, searchTickets } = await load('memory');
  const cache = createMemory(fixture(t));
  const pin = cache.put('team', { text: 'Important', pinned: true, until: '2025-01-01' });
  assert.equal(expired(pin, '2025-01-02'), false);
  assert.equal(cache.put('team', { text: 'im-portant!' }).id, pin.id);
  const ops = [
    { op: 'add', text: '重要事項', until: '2025-01-01' },
    { op: 'add', text: '重要 事項!' },
    { op: 'add', text: 'Other' },
    { op: 'remove', id: pin.id },
  ];
  const first = applyOps([pin], ops, { now: 3 });
  assert.equal(first.added, 2);
  assert.equal(first.removed, 0);
  assert.equal(expired(first.notes[1], '2025-01-02'), true);
  const merged = applyOps(first.notes, [{ op: 'merge', ids: first.notes.map(n => n.id), text: 'Merged' }],
    { now: 4, source: 'dream' });
  assert.equal(merged.removed, 1);
  assert.equal(merged.notes[0].text, 'Important');
  assert.equal(merged.notes[1].text, 'Merged');
  assert.equal(merged.notes[1].source, 'dream');
  assert.deepEqual(applyOps(merged.notes, [], { cap: 1 }).notes, [pin]);
  const rows = [
    { id: 'a', updatedAt: 4, title: 'Q2 task' },
    { id: 'b', updatedAt: 7, reports: [
      { text: 'task Q2', status: 'question' }, { text: 'x'.repeat(16000), status: 'progress' },
      { text: 'Q2 TASK', status: 'done' },
    ] },
  ];
  const hits = searchTickets('task q2', rows);
  assert.deepEqual(hits.map(x => x.ticket.id), ['b', 'a']);
  assert.equal(hits[0].status, 'done');
  assert.equal(hits[1].where, 'title');
});

test('project key collisions and merged cards preserve ownership, order and earliest date', async t => {
  const { createProjects, normalizeProject } = await load('projects');
  const path = fixture(t);
  const projects = createProjects(path);
  assert.equal(normalizeProject({ id: 'bad' }), null);
  const project = projects.create({ name: 'Quality Analysis' });
  assert.equal(project.key, 'QA');
  assert.equal(projects.create({ name: 'Quick Audit' }).key, 'QA2');
  assert.throws(() => projects.create({ name: 'duplicate', key: 'q-a' }), /taken/);
  const board = createNeeds(path);
  const first = board.create({ title: 'A', tickets: ['t12345678'], asks: [{ id: 'unique', at: 3, text: 'first' }] });
  const second = board.create({ title: 'B', todo: true, asks: [{ at: 7, text: 'second' }] });
  board.addAsks(first.id, [{ id: 'unique', at: 9, text: 'duplicate' }]);
  const into = board.merge(first.id, second.id);
  assert.deepEqual(into.asks.map(a => a.text), ['first', 'second']);
  assert.deepEqual(into.tickets, ['t12345678']);
  assert.equal(into.todo, undefined);
  assert.equal(board.byTicket('t12345678').id, second.id);
  assert.equal(into.createdAt, first.createdAt);
});

test('generated 31 and 32 byte handles stay unique after reload and the tenth duplicate', t => {
  for (const name of ['a'.repeat(31), 'b'.repeat(32), 'c'.repeat(29) + '-ab']) {
    const folder = fixture(t);
    const db = createStore(folder);
    const people = Array.from({ length: 11 }, () => db.save({ name }));
    const handles = people.map(b => b.handle);
    assert.equal(handles[1], name.slice(0, 30).replace(/-+$/, '') + '-2');
    assert.equal(handles[8], name.slice(0, 30).replace(/-+$/, '') + '-9');
    assert.equal(handles[9], name.slice(0, 29) + '-10');
    assert.equal(new Set(handles).size, people.length);
    assert.ok(handles.every(h => h.length <= 32));
    const reopened = createStore(folder);
    assert.deepEqual(people.map(b => reopened.get(b.id).handle), handles);
    assert.throws(() => reopened.save({ name, handle: handles[10] }), /taken/);
  }
});

test('memory instruction limits, manual pinning, expiration, deletion and split emoji', async t => {
  const { createMemory, normalizeOps } = await load('memory');
  const cache = createMemory(fixture(t));
  const a = cache.put('team', { text: 'a'.repeat(399) + '🙂', kind: 'fact', pinned: true, until: '2026-06-01' });
  assert.equal(a.text, 'a'.repeat(399));
  assert.equal(cache.edit('team', [{ op: 'forget', id: a.id }]).removed, 0);
  const b = cache.put('team', { id: a.id, pinned: false, until: '', kind: 'project' });
  assert.equal(b.kind, 'project');
  assert.equal(b.until, undefined);
  assert.equal(b.pinned, undefined);
  assert.equal(cache.remove('team', a.id), true);
  assert.equal(cache.remove('team', a.id), false);
  assert.throws(() => cache.put('team', { id: a.id }), /no such/);
  assert.deepEqual(normalizeOps([{ id: 'a', op: 'DELETE' }, { id: 'b', text: 'update', until: null },
    { text: 'add' }, { op: 'unsupported' }]), [
    { id: 'a', op: 'remove' }, { id: 'b', text: 'update', op: 'update', until: '' }, { op: 'add', text: 'add' }]);
  assert.equal(normalizeOps(Array(65).fill({ text: 'hi' })).length, 60);
  const { checkAnswers } = await load('bot-permissions');
  const answer = custom => checkAnswers([{ id: 'q' }], [{ id: 'q', selected: [], custom }])[0].custom;
  assert.equal(answer('题'.repeat(3999) + '🙂'), '题'.repeat(3999));
  assert.equal(answer('题'.repeat(3998) + '🙂'), '题'.repeat(3998) + '🙂');
});

test('repository addresses, folder roots and malformed authorization fields fail closed', async t => {
  const { cleanRepo, cleanDir } = await load('projects');
  const { parse } = await import('node:path');
  const folder = fixture(t);
  assert.equal(cleanDir(folder, folder), folder);
  assert.throws(() => cleanDir(parse(folder).root, folder), /whole disk/);
  assert.throws(() => cleanDir('relative', folder), /full path/);
  assert.throws(() => cleanDir(folder + '\ud800', folder), /invalid/);
  for (const url of ['owner/repo', 'git@github.com:owner/repo.git', 'https://www.github.com/owner/repo/issues/42',
    'ssh://git@github.com:22/owner/repo.git']) assert.equal(cleanRepo(url), 'owner/repo');
  assert.equal(cleanRepo('https://git.company.org:8443/a/b'), 'git.company.org:8443/a/b');
  for (const url of ['../repo','a/b/c','host:65536/a/b','https://foo@evil.example/a/b','org/x\ud800','https://host.example/../r']) {
    assert.equal(cleanRepo(url), '');
  }
  for (const tool of ['', null, 'screenshot', 'desktop', 'desktop\ufffd']) {
    assert.equal(rustCall('bots.governance.approval', { tool, enabled: true, interactive: ['desktop', 'screenshot'] }), 'ask');
  }
});

test('GitHub delegates only issues to a distinct verified labeler, never comments', async () => {
  const { createConnector, MARKER } = await load('channels/github');
  const issue = (number, login, association, body = '') => ({
    id: number, number, user: { login }, author_association: association, body,
  });
  const event = (login, name = 'bOtS') => ({ event: 'labeled', actor: { login }, label: { name } });
  const issues = [
    issue(1, 'owner', 'OWNER'), issue(2, 'visitor', 'NONE'),
    issue(3, 'guest', 'CONTRIBUTOR'), issue(4, 'outside', 'NONE'),
    issue(5, 'external', 'NONE'), issue(6, undefined, 'OWNER'),
    issue(7, 'agent', 'MEMBER'), issue(8, 'member', 'MEMBER', MARKER),
    issue(9, 'external2', 'NONE'), issue(10, 'guest2', 'NONE'),
  ];
  const events = {
    1: [event('other')], 2: [event('old'), event('team'), event('another', 'other')],
    3: [event('Guest')], 4: [event('denied')], 5: [event('team'), event(undefined)],
    9: [event('unknown')], 10: [event('failed')],
  };
  const comments = [
    issue(21, 'visitor', 'NONE'), issue(22, 'member', 'MEMBER'),
    issue(23, 'agent', 'OWNER'), issue(24, '', 'COLLABORATOR'),
    issue(25, 'writer', 'COLLABORATOR'), issue(26, 'owner', 'OWNER', MARKER),
  ].map(row => ({ ...row, issue_url: 'https://example.invalid/issues/2' }));
  const calls = [];
  const messages = [];
  const response = (body, status = 200) => ({ status, json: async () => body });
  const connector = createConnector({
    loop: false, token: 'synthetic', values: { repos: 'owner/repo' }, apiBase: 'https://example.invalid/',
    onMessage: m => messages.push([m.messageId, m.userId, m.trusted]),
    fetchImpl: async (url, opts) => {
      assert.equal(opts.method, 'GET');
      const route = new URL(url).pathname;
      if (route === '/user') return response({ id: 7, login: 'Agent' });
      if (route === '/repos/owner/repo') return response({});
      if (route.endsWith('/issues')) return response(issues);
      if (route.endsWith('/issues/comments')) return response(comments);
      const id = route.match(/issues\/(\d+)\/events$/)?.[1];
      if (id) return response(events[id] ?? []);
      const user = route.split('/collaborators/')[1];
      calls.push(user);
      if (user === 'failed') throw new Error('offline');
      return response({}, { team: 204, denied: 404, unknown: 200 }[user]);
    },
  });
  await connector.start();
  await connector.pollNow();
  await connector.pollNow();
  await connector.stop();
  assert.deepEqual(calls, ['team', 'denied', 'unknown', 'failed']);
  assert.deepEqual(messages, [
    ['i1', 'owner', true], ['i2', 'team', true], ['i3', 'guest', false],
    ['i4', 'outside', false], ['i5', 'external', false], ['i6', '', false],
    ['i9', 'external2', false], ['i10', 'guest2', false], ['c21', 'visitor', false],
    ['c22', 'member', true], ['c24', '', false], ['c25', 'writer', true],
  ]);
});

test('GitHub resolves the last label change across pages and rejects incomplete event history', async () => {
  const { createConnector } = await load('channels/github');
  const mark = login => ({ event: 'labeled', label: { name: 'bots' }, actor: { login } });
  const revoke = { event: 'unlabeled', label: { name: 'BoTs' }, actor: { login: 'operator' } };
  const filler = { event: 'commented' };
  const full = [mark('operator'), ...Array(99).fill(filler)];
  const revoked = [...full.slice(0, 99), revoke];
  const issues = Array.from({ length: 10 }, (_, i) => ({
    number: i + 1, user: { login: 'visitor' }, author_association: 'NONE',
  }));
  const response = (body, status = 200, link = '') => ({
    status, json: async () => body, headers: { get: key => key === 'link' ? link : null },
  });
  const checks = [];
  const pages = new Map();
  const received = [];
  const connector = createConnector({
    loop: false, token: 'synthetic', values: { repos: 'owner/repo' }, apiBase: 'https://example.invalid/',
    onMessage: m => received.push([m.issue.number, m.trusted, m.userId, m.issue.labeledBy ?? '']),
    fetchImpl: async url => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/user') return response({ id: 12, login: 'agent' });
      if (pathname === '/repos/owner/repo') return response({});
      if (pathname.endsWith('/issues')) return response(issues);
      if (pathname.endsWith('/issues/comments')) return response([]);
      if (pathname.includes('/collaborators/')) {
        const actor = pathname.split('/').at(-1);
        checks.push(actor);
        return response({}, actor === 'guest' ? 404 : 204);
      }
      const n = Number(pathname.match(/issues\/(\d+)\/events$/)?.[1]);
      const page = Number(searchParams.get('page'));
      pages.set(n, [...(pages.get(n) ?? []), page]);
      if (n === 1) return response(page === 1 ? revoked : [mark('guest')]);
      if (n === 2) return response([mark('operator'), revoke]);
      if (n === 3 && page === 2) throw new Error('simulated page failure');
      if (n === 4) return response(full); // Still full at the page limit.
      if (n === 5) return response([mark('operator'), mark(undefined)]);
      if (n === 6) return response(page === 1 ? revoked : [mark('maintainer')]);
      if (n === 7 && page === 2) return response(null);
      if (n === 8) return page === 1
        ? response([mark('operator')], 200, '<https://example.invalid/page/2>; rel="next"')
        : response([revoke]);
      if (n === 9) return response([mark('operator'), mark('bad/login')]);
      if (n === 10 && page === 2) return response([]);
      return response(full);
    },
  });
  await connector.start();
  await connector.pollNow();
  await connector.stop();
  assert.deepEqual(checks, ['guest', 'maintainer', 'operator']);
  for (const n of [1, 3, 6, 7, 8, 10]) assert.deepEqual(pages.get(n), [1, 2]);
  assert.deepEqual(pages.get(4), [1, 2, 3, 4, 5]);
  assert.equal(received.length, 10);
  assert.deepEqual(received[0], [1, false, 'visitor', 'guest']);
  for (const n of [2, 3, 4, 5, 7, 8, 9]) assert.deepEqual(received[n - 1], [n, false, 'visitor', '']);
  assert.deepEqual(received[5], [6, true, 'maintainer', 'maintainer']);
  assert.deepEqual(received[9], [10, true, 'operator', 'operator']);
});
