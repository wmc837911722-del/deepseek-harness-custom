import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate as nextTick } from 'node:timers/promises';

const home = mkdtempSync(join(tmpdir(), 'dsh-memory-model-'));
process.env.DSH_HOME = home;
const cache = join(home, 'cache/bots');
const first = { provider: 'fixture', model: 'one', reasoningEffort: 'low' };
const second = { provider: 'codex-cli-fast', model: 'two', reasoningEffort: 'high' };
const fallback = { provider: 'other', model: 'three', reasoningEffort: 'medium' };
try {
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'seeded'), '');
  const { apply } = await import(pathToFileURL(resolve(process.argv[2], 'index.js')));
  const calls = [];
  let onCall;
  const services = {
    agentDefaultModel: { currentSelection: () => fallback },
    agents: new Map([['inherited', { model: { current: () => second } }]]),
    llm: {
      async *stream({ provider, model, reasoningEffort, sessionId, purpose }) {
        const selection = { provider, model, ...(reasoningEffort && { reasoningEffort }) };
        calls.push({ selection, sessionId, purpose });
        onCall?.(sessionId);
        yield { type: 'text-delta', index: 0, text: '{"summary":"fixture","notes":[],"team":[]}' };
      },
    },
  };
  const ctx = { get: key => services[key], on() {}, effect() {} };
  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  const lead = api.store.save({ name: 'Lead', role: 'primary', model: first });
  const worker = api.store.save({ name: 'Worker', sessionId: 'worker', model: first });
  const inherited = api.store.save({ name: 'Inherited', sessionId: 'inherited', model: null });
  const fresh = api.store.save({ name: 'Fresh', sessionId: 'fresh' });
  function finish(bot, sessionId = bot.sessionId) {
    const task = {
      id: 'fixture-' + bot.id, s: sessionId, b: bot.id, start: Date.now(),
      trigger: 'schedule', title: 'Fixture', log: ['[assistant] ' + 'x'.repeat(400)],
    };
    api.openTasks.set(task.s, task);
    api.finishTask(task, 'done');
  }
  finish(worker);
  // Change only the stored profile before the queued job takes its turn.
  api.store.save({ id: worker.id, model: second });
  finish(inherited);
  finish(fresh);
  await nextTick();
  assert.deepEqual(calls.map(c => c.selection), [second, second, fallback]);
  assert.ok(calls.every(c => c.purpose === 'bots-memory'));
  // A queued task belongs to its ticket / discussion, even after a topic change.
  calls.length = 0;
  services.agents.set('ticket-memory', { model: { current: () => first } });
  finish(inherited, 'ticket-memory');
  finish(inherited, 'discussion-unloaded');
  api.store.patch(inherited.id, { sessionId: 'changed-home' });
  services.agents.set('changed-home', { model: { current: () => second } });
  await nextTick();
  assert.deepEqual(calls.map(c => c.selection), [first, fallback]);
  for (const bot of [lead, worker]) api.memory.addJournal({ bot: bot.id, summary: 'test' });
  onCall = sid => {
    if (sid === 'bots-dream-' + lead.id) api.store.save({ id: worker.id, model: fallback });
  };
  calls.length = 0;
  const result = await api.dream({ reason: 'manual' });
  assert.deepEqual(result.errors, []);
  const modelFor = id => calls.find(c => c.sessionId === 'bots-dream-' + id)?.selection;
  assert.deepEqual(modelFor(lead.id), first);
  assert.deepEqual(modelFor(worker.id), fallback);
  assert.deepEqual(modelFor('team'), first);
  const explicit = { provider: 'memory-only', model: 'override' };
  api.settings.save({ memory: { model: explicit } });
  calls.length = 0;
  finish(worker);
  await nextTick();
  assert.deepEqual(calls.map(c => c.selection), [explicit]);
  assert.deepEqual(api.store.get(worker.id).model, fallback);
  // Only a successful reset can consume the intent. Profile edits and a
  // failed selection leave it pending. Removed provider routes use the same path.
  const removed = { provider: 'bots-local', model: 'local' };
  const bot = api.store.save({ name: 'Reset', model: removed, sessionId: 'retry' });
  const selected = [];
  services.agents.set('retry', { model: { select() { throw Error('temporary failure'); } } });
  services.settings = {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers: { 'openai-codex': {} } } }],
    mutate: async () => {},
  };
  services.credentials = { unset() {}, deleteRecord() {} };
  await api.routes['models/custom/delete'].post({ route: removed.provider });
  assert.equal(api.store.get(bot.id).model, null);
  assert.deepEqual(api.store.pendingModelResets(bot.id), ['retry']);
  assert.deepEqual(api.store.get(worker.id).model, fallback);
  services.agents.set('retry', { model: { select: value => selected.push(value) } });
  const save = fields => api.routes.save.post({ bot: { id: bot.id, ...fields } });
  await save({ bio: 'retry' });
  await save({ name: 'No repeated reset' });
  assert.deepEqual(selected, [fallback]);
  assert.deepEqual(api.store.pendingModelResets(bot.id), []);
  api.settings.save({ codex: { sync: true, route: true } });
  await save({ model: { provider: 'openai-codex', model: 'example' } });
  selected.length = 0;
  await api.routes['models/login/disconnect'].post({ id: 'codex' });
  assert.deepEqual(selected, [fallback]);
  assert.equal(api.store.get(bot.id).model, null);
  services.agents.delete('retry');
  await save({ model: first });
  assert.equal((await save({ model: null })).pending, true);
  api.store.saveModels([{ id: bot.id, model: second }]);
  assert.deepEqual(api.store.pendingModelResets(bot.id), []);
  console.log('PASS queued memory, session/default inheritance, per-bot consolidation, team digest and explicit memory setting');
} finally {
  rmSync(home, { recursive: true, force: true });
}
