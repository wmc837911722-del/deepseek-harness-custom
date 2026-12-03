import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = resolve(process.argv[2], 'lib/bot-permissions.mjs');
const { createBotPermissionPolicy } = await import(pathToFileURL(modulePath));
const records = [];
const session = {
  get seq() { return records.length; },
  eventAt: seq => records[seq],
  isOwnSeq: () => true,
  append: (type, data) => records.push({ type, data }),
};
const sandbox = {
  resolve: ({ mode } = {}) => ({
    mode: mode ?? records.findLast(event => event.type === 'sandbox/mode')?.data.mode ?? 'workspace-write',
  }),
};
const approval = { overrideOf: () => 'never' };
const presets = { current: () => 'workspace-write' };
const install = () => {
  const policy = createBotPermissionPolicy(value => value === session);
  const dispose = policy.install(sandbox, approval, presets);
  policy.initialize(session);
  return dispose;
};

const first = install();
const second = install();
assert.equal(sandbox.resolve({ session }).mode, 'danger-full-access');
assert.equal(approval.overrideOf(session), 'ask');
assert.equal(presets.current(session), 'custom');
first();
assert.equal(sandbox.resolve({ session }).mode, 'danger-full-access', 'the replacement instance is still active');
second();
assert.equal(sandbox.resolve({ session }).mode, 'workspace-write', 'overlapping reloads cannot leave a grant behind');
assert.equal(approval.overrideOf(session), 'never');
assert.equal(presets.current(session), 'workspace-write');

const restored = install();
assert.equal(sandbox.resolve({ session }).mode, 'danger-full-access');
assert.equal(records.length, 1, 'reloading a configured Bot keeps the original default selection');
session.append('sandbox/mode', { mode: 'read-only' });
assert.equal(sandbox.resolve({ session }).mode, 'read-only', 'a later explicit choice stops the default override');
restored();
console.log('Bot permission wrappers preserve ownership and revoke overlapping activation on dispose.');
