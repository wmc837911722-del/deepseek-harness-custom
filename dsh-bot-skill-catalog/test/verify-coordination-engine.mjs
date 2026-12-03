import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'dsh-coordinator-fixture-'));
process.env.DSH_HOME = home;
const data = join(home, 'cache/bots');
mkdirSync(data, { recursive: true });
writeFileSync(join(data, 'seeded'), '');
const pkg = resolve(process.argv[2]);
const { apply } = await import(pathToFileURL(join(pkg, 'index.js')));
const { createImages } = await import(pathToFileURL(join(pkg, 'lib/images.mjs')));
const { createTickets } = await import(pathToFileURL(join(pkg, 'lib/tickets.mjs')));
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const hooks = new Map();
  const tools = new Map();
  const live = new Map();
  const background = new Set();
  const archived = [];
  const violations = [];
  let api;
  const fire = (name, ...args) => (hooks.get(name) ?? []).forEach(fn => fn(...args));
  function agent(id) {
    if (live.has(id)) return live.get(id);
    const events = [];
    const a = { session: { id, snapshotEvents: () => events }, ctx: { get: () => null }, status: 'idle', inbox: [] };
    const receive = message => {
      const e = { type: 'user/message', seq: events.length + 1, data: message };
      events.push(e);
      fire('session/event', a.session, e);
    };
    a.steer = a.followup = message => {
      const t = api.tickets.bySession(id);
      if (t && !api.slots.holds(t.id)) violations.push(message.id);
      a.status = 'running';
      receive(message);
    };
    a.inject = receive;
    live.set(id, a);
    return a;
  }
  const services = {
    agents: { get: id => live.get(id), list: () => [...live.values()] },
    sessionController: { resolveAgent: async id => ({ agent: agent(id) }) },
    workspaceRegistry: { archivedSessionIds: archived },
    jobs: { list: id => background.has(id) ? [{ owner: id, status: 'running' }] : [] },
    sessions: { flush: async () => {} }
  };
  const ctx = {
    get: name => services[name],
    on: (name, fn) => { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
    effect: (fn, label) => { if (label === 'bots: tools') fn(); },
    tools: { register: tool => tools.set(tool.name, tool) }
  };
  api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout: () => {} });
  const make = (name, role = 'worker') => api.store.save({ name, handle: name, role, sessionId: 'home-' + name });
  const head = name => api.store.save({ name, handle: name, team: name, lead: true, sessionId: 'home-' + name });
  const send = (a, args) => tools.get('bot_send_message').execute({ text: 'Fixture assignment', ...args }, { agent: a });
  const idle = t => {
    const a = agent(t.sessionId);
    a.status = 'idle';
    fire('agent/status', { agent: a, status: 'idle' });
  };
  const settle = async () => { await nextTurn(); await Promise.all([api.pump(), api.pump()]); await nextTurn(); };
  const post = (t, action, body = {}) => api.request('POST', '/tickets/' + t.id + '/' + action, body);
  const receipts = (t, prefix) => agent(t.sessionId).session.snapshotEvents().filter(e => e.data.id?.startsWith('bots:' + prefix));
  return { api, background, archived, agent, send, make, head, idle, settle, services, post, receipts, violations, fire, reportTool: tools.get('bot_send_message'), ticketTool: tools.get('bot_ticket') };
}

async function assign(f, from, to) {
  const r = await f.send(from, { to: to.handle });
  return f.api.tickets.get(r.ticket.id);
}

// Each recovery pass runs in a fresh process, with only the captured store and session journal.
if (process.argv[3] === '--recover-terminal') {
  try {
    const { crashImage, parent, childId, result, imageId, first } = JSON.parse(process.argv[4]);
    process.env.DSH_HOME = crashImage;
    const w = fixture();
    const journalFile = join(crashImage, 'parent-session-journal.json');
    const journal = existsSync(journalFile) ? JSON.parse(readFileSync(journalFile, 'utf8')) : null;
    if (journal) w.services.sessionPersistence = {
      open: async id => ({ read: async () => ({ events: id === parent.sessionId ? journal : [] }) }),
    };
    await w.api.startup();
    if (!first) await w.api.ticketUpkeep();
    await w.settle();
    const receipts = w.receipts(parent, 'report:' + childId + ':');
    assert.equal(receipts.length, first ? 1 : 0, first ? 'cold startup recovers the missing terminal wake' : 'restarts must not re-deliver the result');
    if (first) {
      assert.ok(receipts[0].data.content.some(block => block.text?.includes(result)), 'full result reached original A');
      assert.ok(receipts[0].data.content.some(block => block.type === 'image' && block.attachment.attachmentId === imageId));
      const events = w.agent(parent.sessionId).session.snapshotEvents();
      writeFileSync(journalFile, JSON.stringify([...events, { type: 'turn/end', data: { reason: { kind: 'completed' } } }]));
    }
    assert.deepEqual(w.violations, [], 'delivery reacquired a worker slot');
  } finally { rmSync(home, { recursive: true, force: true }); }
  process.exit(0);
}

try {
  let f = fixture();
  const router = f.make('router', 'primary');
  const homeAgent = f.agent(router.sessionId);
  const parents = [], children = [];
  for (let i = 0; i < 4; i++) parents.push(await assign(f, homeAgent, f.head('lead-' + i)));
  for (const [i, parent] of parents.entries()) children.push(await assign(f, f.agent(parent.sessionId), f.make('worker-' + i)));
  assert.equal(f.api.slots.count(), 4);
  assert.equal(children.filter(t => t.startedAt).length, 0);
  // A native job or pending input keeps a real parent busy even after its own model turn ends.
  f.background.add(parents[0].sessionId);
  f.agent(parents[1].sessionId).inbox.push({ id: 'pending' });
  parents.forEach(f.idle);
  await f.settle();
  assert.equal(children.filter(t => t.startedAt).length, 2, 'only genuinely idle coordinators yield');
  f.background.clear();
  f.agent(parents[1].sessionId).inbox = [];
  f.idle(parents[0]);
  f.idle(parents[1]);
  await f.settle();
  assert.equal(children.filter(t => t.startedAt).length, 4, 'all waiting parents allow dependent workers to start');
  assert.equal(f.api.slots.count(), 4);
  assert.ok(children.every(t => f.receipts(t, 'assign:').length === 1), 'repeat pump never dispatches twice');
  // Two reports addressed to the same parent must survive both a full pool and a concurrent flush.
  const child = f.agent(children[0].sessionId);
  await f.send(child, { status: 'question', text: 'first' });
  assert.equal(f.receipts(parents[0], 'report:').length, 0);
  assert.equal(createTickets(data).get(parents[0].id).parked.length, 1, 'relay is durable');
  let entered, release;
  const begun = new Promise(ok => { entered = ok; });
  const pause = new Promise(ok => { release = ok; });
  f.services.sessions.flush = async session => {
    if (session.id === parents[0].sessionId) { entered(); await pause; }
  };
  f.idle(children[0]);
  await begun;
  const second = f.send(child, { status: 'question', text: 'second' });
  await nextTurn();
  assert.equal(createTickets(data).get(parents[0].id).parked.length, 2);
  release();
  await second;
  await f.settle();
  assert.equal(f.receipts(parents[0], 'report:').length, 2);
  assert.equal(new Set(f.receipts(parents[0], 'report:').map(e => e.data.id)).size, 2);
  assert.equal(f.api.slots.count(), 4);
  // A user's follow-up, including its media, retains the original single extra admission.
  createImages(data).remember([{ attachmentId: 'fixture-image', mediaType: 'image/png', bytes: 8, width: 1, height: 1 }]);
  await f.post(parents[1], 'message', { text: 'first human', images: ['fixture-image'] });
  assert.equal(f.api.slots.count(), 5);
  const human = f.agent(parents[1].sessionId).session.snapshotEvents().at(-1).data;
  assert.ok(human.content.some(x => x.type === 'image' && x.attachment?.attachmentId === 'fixture-image'));
  await f.post(parents[2], 'message', { text: 'second human' });
  assert.equal(f.api.slots.count(), 5);
  assert.ok(parents[2].parked?.some(x => x.human));
  f.idle(parents[1]);
  await f.settle();
  assert.equal(f.api.slots.count(), 5);
  assert.equal(parents[2].parked, undefined);
  assert.ok(f.api.slots.holds(parents[2].id));
  // Archive, reroute and cancellation between queueing a report and waking its parent.
  await f.send(f.agent(children[3].sessionId), { status: 'question', text: 'private report' });
  assert.ok(parents[3].parked?.length);
  f.archived.push(parents[3].sessionId);
  await f.post(parents[2], 'stop');
  await f.post(parents[0], 'stop');
  await f.settle();
  assert.equal(f.receipts(parents[3], 'report:').length, 0);
  assert.equal(parents[3].parked, undefined);
  assert.equal(f.api.slots.holds(parents[3].id), false);
  const late = await f.send(f.agent(children[2].sessionId), { status: 'done', text: 'late report' });
  assert.equal(late.ticket.stage, 'done');
  assert.equal(f.receipts(parents[2], 'report:').length, 0);
  assert.deepEqual(f.violations, []);
  // Start a fresh queue, then stop before idle callbacks arrive and restore from disk.
  for (const t of f.api.tickets.open()) await f.post(t, 'stop');
  await f.settle();
  const restoredParents = [], restoredChildren = [];
  for (let i = 0; i < 4; i++) restoredParents.push(await assign(f, homeAgent, f.head('restored-lead-' + i)));
  for (const [i, p] of restoredParents.entries()) restoredChildren.push(await assign(f, f.agent(p.sessionId), f.make('restored-worker-' + i)));
  assert.equal(restoredChildren.filter(t => t.startedAt).length, 0);
  f = fixture();
  await f.api.recoverTickets();
  await f.settle();
  assert.equal(restoredChildren.filter(t => f.api.tickets.get(t.id).startedAt).length, 4);
  assert.equal(f.api.slots.count(), 4);
  assert.deepEqual(f.violations, []);
  // Max=1, arbitrary positions three levels deep: exactly one handoff in each direction.
  for (const t of f.api.tickets.open()) await f.post(t, 'stop');
  await f.settle();
  f.api.slots.setMax(1);
  const root = f.agent(router.sessionId);
  const director = await assign(f, root, f.head('new-director'));
  const manager = await assign(f, f.agent(director.sessionId), f.make('new-manager'));
  assert.equal(manager.startedAt, undefined);
  f.idle(director);
  await f.settle();
  const developer = await assign(f, f.agent(manager.sessionId), f.make('new-developer'));
  assert.equal(developer.startedAt, undefined);
  f.idle(manager);
  await f.settle();
  assert.ok(f.api.slots.holds(developer.id));
  await f.send(f.agent(developer.sessionId), { status: 'done' });
  await f.settle();
  assert.ok(f.api.slots.holds(manager.id));
  assert.equal(f.receipts(manager, 'report:').length, 1);
  assert.equal(f.receipts(director, 'report:').length, 0);
  await f.send(f.agent(manager.sessionId), { status: 'done' });
  await f.settle();
  assert.equal(f.receipts(director, 'report:').length, 1);
  assert.ok(f.api.slots.holds(director.id));
  assert.equal(f.api.slots.count(), 1);
  await f.post(director, 'close');
  // A queued child which cannot start wakes its requester with failure; a cancelled sibling stays stopped.
  const boss = await assign(f, root, f.head('batch-parent'));
  const failed = await assign(f, f.agent(boss.sessionId), f.make('failing-child'));
  const stopped = await assign(f, f.agent(boss.sessionId), f.make('stopped-child'));
  await f.post(stopped, 'stop');
  const resolveNormally = f.services.sessionController.resolveAgent;
  const { sessionIdOf } = await import(pathToFileURL(join(pkg, 'lib/tickets.mjs')));
  f.services.sessionController.resolveAgent = id => id === sessionIdOf(failed.id) ? Promise.resolve({ error: new Error('start failed') }) : resolveNormally(id);
  f.idle(boss);
  await f.settle();
  assert.equal(failed.ended?.outcome, 'failed');
  assert.equal(stopped.ended?.outcome, 'stopped');
  assert.equal(stopped.startedAt, undefined);
  assert.equal(f.receipts(boss, 'failed:').length, 1);
  assert.ok(f.api.slots.holds(boss.id));
  await f.post(boss, 'close');
  // Changing or archiving the target during asynchronous lookup must not move its original report.
  for (const change of ['reroute', 'archive']) {
    const receiver = await assign(f, root, f.head(change + '-parent'));
    const sender = await assign(f, f.agent(receiver.sessionId), f.make(change + '-child'));
    f.idle(receiver);
    await f.settle();
    await f.send(f.agent(sender.sessionId), { status: 'question' });
    const sid = receiver.sessionId;
    let entered, release;
    const entering = new Promise(ok => { entered = ok; });
    const pause = new Promise(ok => { release = ok; });
    f.services.sessionController.resolveAgent = async id => {
      if (id === sid) { entered(); await pause; }
      return resolveNormally(id);
    };
    f.idle(sender);
    await entering;
    if (change === 'archive') f.archived.push(sid);
    else f.api.tickets.patch(receiver.id, { sessionId: sid + '-new' });
    release();
    await f.settle();
    assert.ok(!f.agent(sid).session.snapshotEvents().some(e => e.data.id?.startsWith('bots:report:')));
    assert.equal(f.receipts(receiver, 'report:').length, 0);
    assert.ok(!f.api.slots.holds(receiver.id));
    f.services.sessionController.resolveAgent = resolveNormally;
    await f.post(receiver, 'close');
    await f.post(sender, 'close');
    await f.settle();
  }
  {
    const w = fixture();
    const boss = w.make('wait-boss', 'primary');
    const lead = await assign(w, w.agent(boss.sessionId), w.head('wait-lead'));
    const a = w.agent(lead.sessionId);
    const childBot = w.make('wait-child');
    let n = 0;
    function calls(list = ['bot_send_message']) {
      const items = list.map(name => ({ type: 'tool-call', id: 'call-' + ++n, name }));
      w.fire('session/event', a.session, { type: 'assistant/message', data: { message: { role: 'assistant', content: items } } });
      return items;
    }
    async function report(id, opts = {}, extra = {}) {
      let concluded = false;
      await w.reportTool.execute({ status: 'progress', text: 'Waiting for delegated work.', wait_for_reports: true, ...opts },
        { agent: a, callId: id, concludeTurn: () => { concluded = true }, ...extra });
      return concluded;
    }
    const sole = () => calls()[0].id;
    assert.equal(await report(sole()), false, 'no child');
    const child = await assign(w, a, childBot);
    assert.equal(await report(sole()), true, 'working child wakes parent with ordinary report');
    assert.equal(createTickets(data).get(lead.id).reports.at(-1).text, 'Waiting for delegated work.');
    assert.equal(await report(sole(), { wait_for_reports: false }), false);
    assert.equal(await report(sole(), {}, { parent: {} }), false, 'nested tool');
    assert.equal(await report(calls(['bot_ticket', 'bot_send_message'])[1].id), false, 'unconfirmed sibling');
    assert.equal(await report(calls(['read', 'bot_send_message'])[1].id), false, 'other sibling');
    const normal = w.services.jobs.list;
    w.services.jobs.list = () => { throw Error('job registry unavailable') };
    assert.equal(await report(sole()), false, 'unknown background state');
    w.services.jobs.list = normal;
    const brokenWrite = join(data, 'tickets.json.tmp');
    mkdirSync(brokenWrite);
    try { assert.equal(await report(sole()), false, 'in-memory-only progress must not conclude'); }
    finally { rmSync(brokenWrite, { recursive: true }); }
    for (const change of ['human', 'parked child', 'new job', 'child stopped', 'rebound session', 'archived session']) {
      const started = Promise.withResolvers(), gate = Promise.withResolvers();
      w.services.subagents = { listChildren: async () => { started.resolve(); await gate.promise; return []; } };
      const waiting = report(sole());
      await started.promise;
      if (change === 'human') a.inbox.push({ source: { kind: 'user' } });
      if (change === 'parked child') w.api.tickets.patch(lead.id, { parked: [{ key: 'relay', content: [], source: { kind: 'agent-message' } }] });
      if (change === 'new job') w.background.add(lead.sessionId);
      if (change === 'child stopped') w.api.tickets.end(child.id, { by: 'user', outcome: 'stopped' });
      if (change === 'rebound session') w.api.tickets.patch(lead.id, { sessionId: lead.sessionId + '-rebound' });
      if (change === 'archived session') w.archived.push(a.session.id);
      gate.resolve();
      assert.equal(await waiting, false, change);
      a.inbox.length = 0; w.background.clear(); w.archived.length = 0;
      w.api.tickets.patch(lead.id, { sessionId: a.session.id, parked: undefined });
      if (change === 'child stopped') w.api.tickets.resume(child.id, { force: true });
    }
    delete w.services.subagents;
    const bogus = await assign(w, a, w.make('non-returning-child'));
    const originalRequester = bogus.requester;
    w.api.tickets.patch(bogus.id, { requester: { kind: 'session', sessionId: 'other' } });
    assert.equal(await report(sole()), false, 'a child reporting elsewhere makes the awaited set ambiguous');
    w.api.tickets.patch(bogus.id, { requester: originalRequester });
    for (const mode of ['committed', 'unfinished', 'failed', 'unrelated', 'nested']) {
      // Restore this synthetic failure via the real retry handler.
      w.api.tickets.end(child.id, { by: 'system', outcome: 'failed' });
      const [retry, send] = calls(['bot_ticket', 'bot_send_message']);
      await w.ticketTool.execute({ action: 'retry', id: child.id }, { agent: a, callId: retry.id, ...(mode === 'nested' ? { parent: {} } : {}) });
      if (mode !== 'unfinished') w.fire('session/event', a.session, {
        type: 'tool/result', data: { message: { role: 'tool', toolCallId: mode === 'unrelated' ? 'other' : retry.id, isError: mode === 'failed' } },
      });
      assert.equal(await report(send.id), mode === 'committed', 'retry pair ' + mode);
    }
    console.log('PASS explicit wait, durable progress, confirmed ordered retry, races and fail-open continuation');
    // A dispatch may finish while a person steers the requester or the ticket file becomes unwritable.
    // It must remain an ordinary successful handoff in these cases without prematurely ending the model turn.
    for (const mode of ['normal', 'write failure', 'arriving input', 'background', 'nested']) {
      const recipient = w.make('guard-worker-' + n);
      const id = sole();
      let concluded = false;
      const busy = mode === 'arriving input' ? Promise.withResolvers() : null;
      const release = busy && Promise.withResolvers();
      if (busy) w.services.subagents = { listChildren: async () => { busy.resolve(); await release.promise; return []; } };
      if (mode === 'write failure') mkdirSync(brokenWrite);
      if (mode === 'background') w.background.add(lead.sessionId);
      try {
        const result = w.reportTool.execute({ to: recipient.handle, text: 'Handoff guard ' + mode }, {
          agent: a, callId: id, concludeTurn: () => { concluded = true; }, ...(mode === 'nested' ? { parent: {} } : {}),
        });
        if (busy) {
          await busy.promise;
          a.inbox.push({ source: { kind: 'user' } });
          release.resolve();
        }
        const sent = await result;
        assert.ok(sent.ok && sent.ticket.id, 'the assignment itself was accepted: ' + mode);
        assert.equal(concluded, mode === 'normal', 'handoff conclusion: ' + mode);
        const actual = w.api.tickets.get(sent.ticket.id);
        assert.equal(Boolean(actual.wakeRequesterOnEnd), concluded, 'no orphan wake marker: ' + mode);
        if (concluded) assert.ok(createTickets(data).get(actual.id).wakeRequesterOnEnd, 'restart can find the committed wait');
      } finally {
        if (mode === 'write failure') rmSync(brokenWrite, { recursive: true });
        if (busy) { release.resolve(); delete w.services.subagents; }
        a.inbox.length = 0;
        w.background.clear();
      }
    }
    console.log('PASS atomic handoff guards for persistence, incoming input, background work and nested tools');
  }
  assert.deepEqual(f.violations, []);
  {
    process.env.DSH_HOME = join(home, 'exact-home-recovery');
    const cache = join(process.env.DSH_HOME, 'cache/bots');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'seeded'), '');
    let w = fixture();
    const original = w.make('pinned-report-home', 'primary');
    const sid = original.sessionId;
    const worker = w.head('pinned-report-worker');
    const child = await assign(w, w.agent(sid), worker);
    w.api.tickets.patch(child.id, { relay: true, wakeRequesterOnEnd: true });
    // The home rotates while resolveAgent is suspended. Neither the old nor new conversation
    // may consume this report now, even though the resolver returned the old Agent successfully.
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const resolveNormally = w.services.sessionController.resolveAgent;
    w.services.sessionController.resolveAgent = async id => {
      if (id === sid) { entered.resolve(); await resume.promise; }
      return resolveNormally(id);
    };
    const done = w.send(w.agent(child.sessionId), { status: 'done', text: 'For original home only' });
    await entered.promise;
    w.api.store.patch(original.id, { sessionId: sid + '-new' });
    resume.resolve();
    await done;
    const received = sessionId => w.receipts({ sessionId }, 'report:' + child.id).length;
    assert.equal(received(sid), 0);
    assert.equal(received(sid + '-new'), 0);
    assert.ok(createTickets(cache).get(child.id).reports.some(r => r.text === 'For original home only'));
    // Reopen the original session after restarting the runtime. A failed session flush after
    // steering may be retried without a second model wake, even if the worker was archived meanwhile.
    w = fixture();
    w.archived.push(sid);
    w.api.store.patch(original.id, { sessionId: sid });
    w.api.tickets.archive(child.id);
    await w.api.startup();
    assert.equal(received(sid), 0);
    assert.equal(received(sid + '-new'), 0);
    w.archived.length = 0;
    let failedFlush = false;
    const flush = w.services.sessions.flush;
    w.services.sessions.flush = async session => {
      if (session.id === sid && !failedFlush) {
        failedFlush = true;
        throw new Error('fixture session journal temporarily unavailable');
      }
      return flush(session);
    };
    await w.api.ticketUpkeep();
    assert.ok(failedFlush);
    assert.equal(received(sid), 1);
    await w.api.ticketUpkeep();
    assert.equal(received(sid), 1);
    assert.equal(received(sid + '-new'), 0);
    console.log('PASS original home identity, durable recovery after worker archival and session-write retry without double wake');
  }
  {
    const original = join(home, 'before-terminal-send');
    const crashImage = join(home, 'after-terminal-commit');
    process.env.DSH_HOME = original;
    mkdirSync(join(original, 'cache/bots'), { recursive: true });
    writeFileSync(join(original, 'cache/bots/seeded'), '');
    const w = fixture();
    const boss = w.make('terminal-recovery-boss', 'primary');
    const parent = await assign(w, w.agent(boss.sessionId), w.head('terminal-recovery-a'));
    const coordinator = w.agent(parent.sessionId);
    const childBot = w.make('terminal-recovery-b');
    const call = { type: 'tool-call', name: 'bot_send_message', id: 'delegate-for-recovery' };
    w.fire('session/event', coordinator.session, { type: 'assistant/message', data: { message: { content: [call] } } });
    let sleeping = false;
    const opened = await w.reportTool.execute({ to: childBot.handle, text: 'Recover my actual output' },
      { agent: coordinator, callId: call.id, concludeTurn: () => { sleeping = true; } });
    assert.ok(sleeping);
    const child = w.api.tickets.get(opened.ticket.id);
    w.idle(parent);
    await w.settle();
    const image = { attachmentId: 'terminal-result-image', mediaType: 'image/png', bytes: 27, width: 1, height: 1 };
    const worker = w.agent(child.sessionId);
    worker.inject({ id: 'worker-input', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: image }] });
    // Capture the first real disk write containing B's terminal result, before any subsequent memory or disk operations.
    const stop = w.api.tickets.onChange(t => {
      if (t?.id === child.id && t.ended && !existsSync(crashImage)) cpSync(original, crashImage, { recursive: true });
    });
    const result = 'Worker completed the requested export.\nRecord count: 127.';
    await w.send(worker, { status: 'done', text: result, images: [image.attachmentId] });
    stop();
    const disk = createTickets(join(crashImage, 'cache/bots'));
    assert.equal(disk.get(child.id).reports.at(-1).text, result);
    assert.deepEqual(disk.get(child.id).reports.at(-1).images, [image.attachmentId]);

    for (const first of [true, false]) {
      const state = { crashImage, parent: { sessionId: parent.sessionId }, childId: child.id, result, imageId: image.attachmentId, first };
      const boot = spawnSync(process.execPath, [process.argv[1], pkg, '--recover-terminal', JSON.stringify(state)], { encoding: 'utf8', timeout: 8000 });
      assert.equal(boot.status, 0, boot.error?.message ?? boot.stderr);
    }
    console.log('PASS cold restart between worker terminal commit and requester delivery, original text/image, and repeated startup');
  }
  console.log('PASS nested coordination, bounded slots, concurrent reports, human/media input, recovery, three levels, failed/cancelled children and session identity');
} finally {
  rmSync(home, { recursive: true, force: true });
}
