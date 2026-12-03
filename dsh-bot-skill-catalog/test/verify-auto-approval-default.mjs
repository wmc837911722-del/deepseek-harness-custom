import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const folder = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const { createStore } = await import(pathToFileURL(join(folder, 'lib/store.mjs')));
const temp = mkdtempSync(join(tmpdir(), 'dsh-bot-approval-default-'));
try {
  const ordinary = createStore(join(temp, 'ordinary'));
  const legacy = ordinary.save({ name: 'Existing Bot', handle: 'existing' });
  assert.notEqual(legacy.autoApprove, true, 'Unconfigured installations keep their existing policy');
  const optIn = createStore(join(temp, 'ordinary'), { defaultAutoApprove: true });
  assert.notEqual(optIn.get(legacy.id).autoApprove, true, 'A creation default does not rewrite prior Bot preferences');
  const created = optIn.save({ name: 'Owner Opted In', handle: 'opted-in' });
  assert.equal(created.autoApprove, true);
  const explicitOff = optIn.save({ name: 'Explicit Off', handle: 'explicit-off', autoApprove: false });
  assert.notEqual(explicitOff.autoApprove, true);
  const child = optIn.save(
    { name: 'Child of an opted-out Bot', handle: 'child' },
    { createdBy: explicitOff.id, allowApprovalDefault: false },
  );
  assert.notEqual(child.autoApprove, true, 'An opted-out Bot cannot give a new Bot automatic approval');
  const noUpdate = optIn.save({ id: explicitOff.id, bio: 'A later edit' });
  assert.notEqual(noUpdate.autoApprove, true, 'An unrelated edit cannot turn a Bot back on');
  optIn.save({ id: created.id, autoApprove: false });
  const reopened = createStore(join(temp, 'ordinary'), { defaultAutoApprove: true });
  assert.notEqual(reopened.get(created.id).autoApprove, true, 'An explicit opt-out survives reload');
  const primary = createStore(join(temp, 'first'), { defaultAutoApprove: true }).save({ name: 'First Bot', handle: 'first' });
  assert.equal(primary.role, 'primary');
  assert.equal(primary.autoApprove, true);
  assert.notEqual(createStore(join(temp, 'no-string-opt-in'), { defaultAutoApprove: 'true' }).save({ name: 'Not opted in', handle: 'strict' }).autoApprove, true);
  console.log('Bot approval default, private opt-in, existing records and explicit opt-out verified.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
