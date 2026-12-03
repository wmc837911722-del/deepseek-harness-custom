import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { streamCodex } from '../transport.mjs'

const modelEntry = { slug: 'fixture', tool_mode: 'direct', shell_type: 'disabled', experimental_supported_tools: [] }
const secret = 'credential-placeholder-that-must-not-surface'
const request = { model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] }

function warning(wait, reason = 'exceeded retry limit, last status: 429 Too Many Requests') {
  return '2026-12-01T15:42:21.627521Z  WARN codex_core::responses_retry: stream disconnected - retrying sampling request ' +
    `(1/5 in ${wait})... turn_id=01a23245-708c-79f3-a420-8722574ab301 retries=1 max_retries=5 sampling_error=${reason}`
}

const finish = `
  console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:JSON.stringify({text:'ok',toolCalls:[]})}}));
  console.log(JSON.stringify({type:'turn.completed'}));
`
const start = "console.log(JSON.stringify({type:'turn.started'}));"
const stderr = text => `process.stderr.write(${JSON.stringify(text)});`

async function run(t, script, { signal, turnIdleMs = 360 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-verified-backoff-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'fixture.cjs')
  await writeFile(executable, [
    '#!' + process.execPath,
    "process.stdin.resume(); console.log(JSON.stringify({type:'thread.started'}));",
    start, script,
  ].join('\n'), { mode: 0o700 })
  return Array.fromAsync(streamCodex({ ...request, signal }, { modelEntry, executable, turnIdleMs }))
}

for (const [status, reason] of [
  [429, undefined],
  [503, 'unexpected status 503 Service Unavailable: fixture, url: ws://127.0.0.1/fixture'],
]) {
  test(`one silent exec can finish after its confirmed native ${status} retry`, async t => {
    const line = warning('0.600001s', reason)
    const events = await run(t, [
      stderr(line.slice(0, 78)),
      `setTimeout(() => { ${stderr(line.slice(78) + '\n')} }, 20);`,
      `setTimeout(() => { ${finish} }, 610);`,
    ].join('\n'))
    assert.equal(events.at(-1).type, 'finish')
  })
}

test('untrusted or oversized stderr cannot postpone a silent turn', async t => {
  const fake = warning('2s').replace('codex_core::responses_retry', 'fixture::responses_retry')
  const overlong = warning('2s', 'unexpected status 503 Service Unavailable: ' + secret.repeat(180))
  const events = run(t, [stderr(fake + '\n' + overlong + '\n'), `setTimeout(() => { ${finish} }, 800);`].join('\n'))
  await assert.rejects(events, error => {
    assert.equal(error.code, 'CODEX_CLI_STALLED')
    assert.equal(error.failure.diagnostics.lastRetryStatus, undefined)
    assert.ok(!JSON.stringify(error.failure).includes(secret))
    return true
  })
})

test('duplicate warnings cannot continually renew an otherwise silent turn', async t => {
  const repeat = stderr(warning('10ms') + '\n')
  const events = run(t, `const timer=setInterval(() => { ${repeat} }, 30); setTimeout(() => {clearInterval(timer); ${finish}}, 900);`)
  await assert.rejects(events, error => error.code === 'CODEX_CLI_STALLED' && error.failure.diagnostics.lastRetryWaitMs === 10)
})

test('over-budget native wait finishes within a short fixed terminal grace, even after late start notices', async t => {
  const events = run(t, [
    stderr(warning('604800s') + '\n'),
    `const timer=setInterval(() => { ${start} }, 80);`,
    `setTimeout(() => { clearInterval(timer); ${finish} }, 2500);`,
  ].join('\n'), { turnIdleMs: 2000 })
  await assert.rejects(events, error => {
    assert.equal(error.code, 'CODEX_CLI_THROTTLED')
    assert.equal(error.failure.diagnostics.lastRetryWaitMs, 604800000)
    assert.equal(error.failure.status, undefined)
    assert.match(error.message, /429.*604800 seconds/)
    assert.ok(error.failure.diagnostics.elapsedMs < 1500)
    return true
  })
})

test('a known backoff cannot override terminal quota or explicit cancellation', async t => {
  const quota = JSON.stringify({ type: 'turn.failed', error: { code: 'insufficient_quota', message: secret } })
  // Terminal evidence supersedes a previous retry even when the latter exceeds the budget.
  await assert.rejects(run(t, stderr(warning('604800s') + '\n') +
    `setTimeout(() => console.log(${JSON.stringify(quota)}), 50);`),
  error => error.code === 'CODEX_CLI_QUOTA' && !JSON.stringify(error.failure).includes(secret))
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('fixture cancelled')), 200)
  await assert.rejects(run(t, stderr(warning('1.5s') + '\n') + 'setTimeout(() => {}, 2000);',
    { signal: controller.signal }), /fixture cancelled/)
})
