import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const resolveBundled = createRequire(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json')).resolve;
const { Context } = await import(pathToFileURL(resolveBundled('@deepseek-ai/cordis')));
const Provider = process.argv.includes('--baseline')
  ? (await import(pathToFileURL(resolveBundled('@deepseek-ai/dsh-subprocess-local')))).LocalSubprocessRuntime
  : (await import('../index.mjs')).default;

const dir = mkdtempSync(join(tmpdir(), 'dsh-git-provider-'));
let fiber;
try {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_CONFIG_')));
  assert.equal(spawnSync('/usr/bin/git', ['init', '-q', dir], { env: clean }).status, 0);
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.bare',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'test.dummy',
    GIT_CONFIG_VALUE_1: '<synthetic-ambient-only>',
    DUMMY_API_KEY: '<synthetic-key>',
  });
  const ctx = new Context();
  fiber = ctx.plugin(Provider);
  await fiber;
  const command = [
    'git rev-parse --is-inside-work-tree || exit "$?"',
    'test -z "${GIT_CONFIG_COUNT+x}" && test -z "${GIT_CONFIG_KEY_0+x}" && test -z "${GIT_CONFIG_VALUE_1+x}" && test -z "${DUMMY_API_KEY+x}"',
  ].join('; ');
  const run = (argv, env) => ctx.subprocess.spawn({
    argv, cwd: dir, env, graceMs: 1000,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4000 }, stderr: { maxBytes: 4000 } },
  });
  const fixture = run(['/bin/bash', '-c', command]);
  const outcome = await fixture.done;
  const errors = fixture.collected.stderr.readFrom(0).text.trim();
  if (process.argv.includes('--baseline')) {
    assert.equal(outcome.exitCode, 128);
    assert.match(errors, /missing config key GIT_CONFIG_KEY_0/);
    console.log('Baseline reproduced: stock subprocess Git exits 128 after dropping the indexed key.');
  } else {
    assert.equal(outcome.exitCode, 0, JSON.stringify({outcome, errors}));
    assert.equal(fixture.collected.stdout.readFrom(0).text.trim(), 'true');
    const explicit = run(['/usr/bin/git', 'config', '--get', 'test.dummy'], {
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'test.dummy', GIT_CONFIG_VALUE_0: 'explicit-override',
    });
    assert.equal((await explicit.done).exitCode, 0);
    assert.equal(explicit.collected.stdout.readFrom(0).text.trim(), 'explicit-override');
    assert.equal(process.env.GIT_CONFIG_COUNT, '2');
    assert.equal(process.env.GIT_CONFIG_VALUE_1, '<synthetic-ambient-only>');
    console.log('Fixed provider preserves the parent and explicit Git config. Child env has no ambient Git group or dummy credential.');
  }
} finally {
  await fiber?.dispose();
  rmSync(dir, { recursive: true, force: true });
}
