import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeAcp } from '../engines/account-acp.mjs'

async function workDir(t) {
  const cwd = await mkdtemp(join(tmpdir(), '工作台 acp & '))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

const fake = String.raw`
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const env = process.env
  const mode = process.argv[1]
  assert.deepEqual(process.argv.slice(2), ['fixed launcher', '--version'])
  assert.equal(env.HTTPS_PROXY, undefined)
  assert.equal(env.SSH_AUTH_SOCK, undefined)
  assert.equal(fs.realpathSync(env.HOME), fs.realpathSync(process.cwd()))
  for (const key of ['TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
    'GEMINI_CLI_HOME', 'CODEBUDDY_CONFIG_DIR', 'WORKBUDDY_CONFIG_DIR']) assert.equal(env[key], env.HOME)
  if (process.platform === 'win32') {
    for (const key of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) assert.equal(env[key], env.HOME)
  }
  assert.equal(env.OPENCODE_DISABLE_MODELS_FETCH, '1')
  assert.equal(env.OPENCODE_DISABLE_AUTOUPDATE, '1')
  assert.equal(env.GEMINI_FORCE_FILE_STORAGE, 'true')
  fs.writeFileSync('startup-cache', 'fixture')
  console.error('private-stderr')
  if (mode === 'malformed') console.log('private-stdout 2.3.4')
  else console.log('1.2.3-rc.1')
  if (mode === 'failed') process.exitCode = 1
  if (mode === 'slow') setInterval(() => {}, 1000)
`

function fixture(id, mode = 'ok') {
  return {
    id, command: process.execPath, args: ['-e', fake, '--', mode, 'fixed launcher'],
    env: { HOME: 'original', GEMINI_CLI_HOME: 'original', CODEBUDDY_CONFIG_DIR: 'original',
      HTTPS_PROXY: 'private-proxy', SSH_AUTH_SOCK: 'private-socket',
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }) },
  }
}

test('ACP version probes run in private homes and do not claim login or usage', async t => {
  const cwd = await workDir(t)
  const hints = { gemini: '/auth', opencode: '/connect', codebuddy: '/login', workbuddy: 'WorkBuddy 桌面版' }
  for (const [id, hint] of Object.entries(hints)) {
    const entry = fixture(id)
    const result = await probeAcp(entry, { cwd, usage: true })
    assert.equal(result.state, 'unknown')
    assert.ok(result.detail.includes(hint))
    assert.deepEqual(Object.keys(result).sort(), ['detail', 'state'])
    assert.doesNotMatch(result.detail, /private-|1\.2\.3/)
    assert.equal(entry.env.HOME, 'original')
    assert.equal(entry.env.CODEBUDDY_CONFIG_DIR, 'original')
    assert.deepEqual(await readdir(cwd), [])
  }
})

test('cancelling a running version probe cannot report success or leave probe data', async t => {
  const cwd = await workDir(t)
  const result = await probeAcp(fixture('gemini', 'slow'), { cwd, signal: AbortSignal.timeout(120) })
  assert.equal(result.state, 'error')
  assert.deepEqual(await readdir(cwd), [])
})

test('ACP failures, cancellation and unrecognized providers expose no raw output', async t => {
  const cwd = await workDir(t)
  for (const [entry, signal] of [
    [fixture('gemini', 'failed')], [fixture('opencode', 'malformed')],
    [{ ...fixture('workbuddy'), command: join(cwd, 'private-missing.exe') }],
    [fixture('codebuddy'), AbortSignal.abort()], [fixture('constructor')],
  ]) {
    const result = await probeAcp(entry, { cwd, signal })
    assert.equal(result.state, 'error')
    assert.doesNotMatch(JSON.stringify(result), /private-|1\.2\.3/)
    assert.deepEqual(await readdir(cwd), [])
  }
})
