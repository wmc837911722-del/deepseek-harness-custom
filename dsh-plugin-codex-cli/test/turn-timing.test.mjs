import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { turnTimer, turnTimingSink } from '../timing.mjs'
import { streamCodex } from '../transport.mjs'

test('retry windows count only evidenced, non-overlapping time before progress or cancellation', () => {
  let now = 100
  const timer = turnTimer(now, () => now)
  now = 104
  timer.event('turn.started')
  now = 110
  timer.retry({ status: 429, waitMs: 40 })
  now = 130
  timer.retry({ status: 503, waitMs: 60 })
  now = 150
  timer.event('item.started', 'reasoning')
  now = 170
  timer.retry({ status: 429, waitMs: 10 })
  now = 200
  assert.deepEqual(timer.finish('cancelled', 2, 1), {
    outcome: 'cancelled', elapsedMs: 100, firstEventMs: 4, firstModelItemMs: 50,
    events: 2, reconnectNotices: 1, observed429Retries: 2, observed503Retries: 1,
    announcedRetryMs: 110, observedRetryWindowMs: 50,
  })
})

test('desktop storage coalesces concurrent model steps, retains the latest 64, and drains on disposal', async () => {
  const gate = Promise.withResolvers()
  let rows, descriptor, closed = false, dispose, writes = 0
  const logs = []
  const secretPath = '/synthetic/private/profile'
  const secretSession = 'synthetic-private-session'
  const unit = {
    loadAll: async () => ({ global: [{ at: 42 }] }),
    async setGlobal(value) { writes++; await gate.promise; rows = value },
    async close() { closed = true },
  }
  const kv = { async open(input) { descriptor = input; return unit } }
  const record = turnTimingSink({
    get(key) { return key === 'profileContext' ? { dir: secretPath } : { backend: { get: () => ({ kv }) } } },
    effect(fn) { dispose = fn() }, logger: { info: (_, row) => logs.push(row) },
  })
  record({ elapsedMs: 0 }, secretSession, true)
  await new Promise(resolve => setImmediate(resolve))
  for (let i = 1; i < 80; i++) record({ elapsedMs: i }, secretSession, true)
  const finishing = dispose()
  gate.resolve()
  await finishing
  assert.deepEqual(writes, 2)
  assert.equal(closed, true)
  assert.deepEqual(rows.map(x => x.elapsedMs), Array.from({ length: 64 }, (_, i) => i + 16))
  assert.equal(logs.length, 80)
  assert.match(descriptor.name, /^codex_timing_[a-f0-9]{16}$/)
  assert.ok(!JSON.stringify([descriptor, logs, rows]).includes(secretPath))
  assert.ok(!JSON.stringify([descriptor, logs, rows]).includes(secretSession))
})

for (const fail of [false, true]) {
  test('CLI terminal timing is safe on ' + (fail ? 'failure' : 'success'), async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-cli-timing-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const secret = 'SYNTHETIC_PRIVATE_INPUT_OUTPUT'
    const events = [{ type: 'turn.started' }, ...(fail
      ? [{ type: 'turn.failed', error: { message: secret } }]
      : [{ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ text: secret, toolCalls: [] }) } },
        { type: 'turn.completed', usage: { input_tokens: 270, cached_input_tokens: 30, output_tokens: 7 } }])]
    const executable = join(dir, 'fixture.cjs')
    await writeFile(executable, '#!' + process.execPath + '\nprocess.stdin.resume();\n' +
      events.map(event => 'console.log(' + JSON.stringify(JSON.stringify(event)) + ');').join('\n'), { mode: 0o700 })
    const results = []
    const run = Array.fromAsync(streamCodex({ model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: secret }] }] }, {
      executable, modelEntry: { slug: 'fixture', tool_mode: 'direct', shell_type: 'disabled', experimental_supported_tools: [] },
      onTurnTiming(row) { results.push(row); throw new Error('synthetic broken diagnostic sink') },
    }))
    if (fail) await assert.rejects(run, error => error.code === 'CODEX_CLI_TURN_FAILED')
    else assert.equal((await run).at(-1).type, 'finish')
    assert.equal(results.length, 1)
    const [row] = results
    assert.equal(row.outcome, fail ? 'failed' : 'completed')
    assert.equal(row.totalInputTokens, fail ? undefined : 270)
    assert.equal(row.cachedInputTokens, fail ? undefined : 30)
    assert.equal(row.outputTokens, fail ? undefined : 7)
    assert.equal(typeof row.firstEventMs, 'number')
    assert.equal(typeof row.firstModelItemMs, fail ? 'undefined' : 'number')
    assert.equal(row.observed429Retries + row.observed503Retries, 0)
    assert.equal(row.observedRetryWindowMs, 0)
    assert.ok(row.elapsedMs >= row.firstEventMs)
    assert.ok(!JSON.stringify(row).includes(secret))
  })
}
