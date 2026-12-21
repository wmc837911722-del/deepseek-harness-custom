import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { createStore } = await import(pathToFileURL(resolve(process.argv[2], 'lib/store.mjs')));
const dir = mkdtempSync(join(tmpdir(), 'lead-model-'));
const custom = { provider: 'fixture-provider', model: 'custom-model', reasoningEffort: 'medium' };
const specialist = { provider: 'codex-cli-fast', model: 'fixture-model', reasoningEffort: 'high' };
try {
  let store = createStore(dir);
  store.save({ name: 'Manager', role: 'primary' });
  const worker = store.save({ name: 'Engineer', handle: 'engineer', team: 'dev', model: specialist });
  assert.deepEqual(worker.model, specialist);
  assert.deepEqual(store.save({ id: worker.id, lead: true }).model, specialist);
  const head = store.save({ name: 'Office head', team: 'office', lead: true });
  assert.deepEqual(head.model, null);
  store = createStore(dir);
  assert.deepEqual(store.get(head.id).model, null);
  assert.deepEqual(store.save({ id: head.id, model: specialist }).model, specialist);
  assert.deepEqual(store.save({ id: head.id, bio: 'Revised office duties' }).model, specialist);
  assert.deepEqual(store.save({ id: head.id, team: 'research', lead: true }).model, specialist);
  assert.deepEqual(store.save({ id: worker.id, team: 'research', lead: true, model: custom }).model, custom);
  assert.equal(store.get(head.id).lead, undefined);
  assert.deepEqual(store.get(head.id).model, specialist, 'the former lead keeps its model');
  assert.ok(store.setPrimary(worker.id));
  assert.deepEqual(createStore(dir).get(worker.id).model, custom);
  console.log('Department head creation, promotion, reload and explicit later model edits passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
