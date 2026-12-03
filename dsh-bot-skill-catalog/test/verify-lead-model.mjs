import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { createStore } = await import(pathToFileURL(resolve(process.argv[2], 'lib/store.mjs')));
const dir = mkdtempSync(join(tmpdir(), 'lead-model-'));
const assigned = { provider: 'codex-cli-fast', model: 'gpt-6.2-sol', reasoningEffort: 'high' };
const specialist = { provider: 'codex-cli', model: 'gpt-6.2-astra', reasoningEffort: 'high' };
try {
  let store = createStore(dir);
  store.save({ name: 'Manager', role: 'primary' });
  const worker = store.save({ name: 'Engineer', handle: 'engineer', team: 'dev', model: specialist });
  assert.deepEqual(worker.model, specialist);
  assert.deepEqual(store.save({ id: worker.id, lead: true }).model, assigned);
  const head = store.save({ name: 'Office head', team: 'office', lead: true });
  assert.deepEqual(head.model, assigned);
  store = createStore(dir);
  assert.deepEqual(store.get(head.id).model, assigned);
  assert.deepEqual(store.save({ id: head.id, model: specialist }).model, specialist);
  assert.deepEqual(store.save({ id: head.id, bio: 'Revised office duties' }).model, specialist);
  console.log('Department head creation, promotion, reload and explicit later model edits passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
