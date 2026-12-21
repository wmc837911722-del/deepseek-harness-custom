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
    assert.equal(row.transport, 'exec')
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


for (const outcome of ['completed', 'failed', 'cancelled', 'correction']) {
  test('native timing emits one sanitized row per sample on ' + outcome, async () => {
    const secret = 'secret-fixture-value'
    const seen = []
    const controller = new AbortController()
    let calls = 0
    const native = {
      threadId: 'thread-' + secret,
      open() {}, accept() {}, markSent() {},
      connection: {
        injectItems() {},
        async *streamTurn() {
          calls++
          yield { method: 'turn/started', params: { turn: { id: secret } } }
          yield { method: 'error', params: { willRetry: true, message: secret } }
          if (outcome === 'failed') throw new Error(secret)
          if (outcome === 'cancelled') { controller.abort(); throw controller.signal.reason }
          const toolCalls = outcome === 'correction' && calls === 1 ? [{ name: 'sample', arguments: '{' }] : []
          yield { method: 'item/agentMessage/delta', params: { delta: secret } }
          yield { method: 'item/completed', params: { item: { type: 'agentMessage', text: JSON.stringify({ text: secret, toolCalls }) } } }
          yield { method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: calls * 100, cachedInputTokens: 10, outputTokens: 5 } } } }
          yield { method: 'turn/completed', params: { turn: { status: 'completed' } } }
        },
      },
    }
    const work = Array.fromAsync(streamCodex({
      model: 'fixture', signal: controller.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: secret }] }],
      tools: [{ name: 'sample', parameters: { type: 'object' } }],
    }, {
      executable: process.execPath, modelEntry: { slug: 'fixture' }, native,
      onTurnTiming(row) { seen.push(row); throw new Error('synthetic storage failure') },
    }))
    if (outcome === 'cancelled' || outcome === 'failed') await assert.rejects(work)
    else assert.equal((await work).at(-1).reason.kind, 'stop')
    assert.equal(seen.length, calls)
    assert.equal(JSON.stringify(seen).includes(secret), false)
    assert.deepEqual(seen.map(r => r.outcome), outcome === 'correction' ? ['invalid-tool-arguments', 'completed'] : [outcome])
    for (const [index, row] of seen.entries()) {
      assert.equal(row.transport, 'app-server')
      assert.equal(row.reconnectNotices, 1)
      assert.equal(row.events, row.outcome === 'failed' || row.outcome === 'cancelled' ? 2 : 6)
      assert.equal(typeof row.firstEventMs, 'number')
      if (row.events === 6) {
        assert.equal(typeof row.firstModelItemMs, 'number')
        assert.equal(row.totalInputTokens, (index + 1) * 100)
        assert.equal(row.cachedInputTokens, 10)
        assert.equal(row.outputTokens, 5)
      }
    }
    if (outcome === 'correction') assert.equal(seen[1].argumentCorrection, true)
  })
}

test('a transient process-group cleanup error preserves turn.failed and still reaps the CLI', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cli-exit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'fixture.cjs')
  await writeFile(executable, '#!' + process.execPath + '\nprocess.stdin.resume();\n' +
    'console.log(JSON.stringify({type:"turn.failed"})); setTimeout(() => {}, 100);', { mode: 0o700 })
  const original = process.kill
  const groups = []
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0 && signal === 'SIGKILL' && groups.push(pid) === 1) {
      throw Object.assign(new Error('fixture exit race'), { code: 'EPERM' })
    }
    return original.call(process, pid, signal)
  })
  await assert.rejects(Array.fromAsync(streamCodex({
    model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
  }, { executable, modelEntry: { slug: 'fixture', tool_mode: 'direct', shell_type: 'disabled',
    experimental_supported_tools: [] } })), { code: 'CODEX_CLI_TURN_FAILED' })
  assert.equal(groups.length, 2)
  assert.equal(groups[0], groups[1])
  assert.throws(() => original.call(process, groups[0], 0), { code: 'ESRCH' })
})

test('bounded timing batches retain the earliest model item and flush repeated labels before retry', () => {
  let now=0
  const timer=turnTimer(0,()=>++now)
  for(let i=0;i<200;i++) timer.event(i%2 ? 'item.started' : 'turn.started','command_execution')
  timer.reconnect()
  timer.event('item.started','reasoning')
  timer.retry({status:503,waitMs:60})
  timer.event('item.started','reasoning')
  for(let i=0;i<500;i++) timer.event('item.started','reasoning')
  assert.equal(timer.events,702)
  assert.equal(timer.reconnects,1)
  const result=timer.finish('completed',timer.events,timer.reconnects)
  assert.equal(result.firstEventMs,1)
  assert.equal(result.firstModelItemMs,201)
  assert.equal(result.elapsedMs,704)
  assert.equal(result.observedRetryWindowMs,1)
  assert.equal(result.announcedRetryMs,60)
})

test('timing snapshots isolate turns and distinguish absent, zero and invalid token counts', () => {
  let now = 20
  const first = turnTimer(20, () => now)
  const second = turnTimer(20, () => now)
  const usage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }
  first.event('item/agentMessage/delta')
  first.retry({ status: 429, waitMs: 12 })
  now = 22
  const snapshot = first.finish('cancelled', 1, 0, usage)
  assert.equal(snapshot.firstEventMs, 0)
  assert.equal(snapshot.firstModelItemMs, 0)
  assert.equal(snapshot.observedRetryWindowMs, 2)
  assert.equal(snapshot.cachedInputTokens, 0)
  snapshot.firstEventMs = 99
  usage.cached_input_tokens = 1
  const idle = second.finish('failed', 0, 0, usage)
  assert.equal(idle.firstEventMs, undefined)
  assert.equal(idle.firstModelItemMs, undefined)
  assert.equal(idle.observed429Retries, 0)
  assert.equal(idle.totalInputTokens, 0)
  assert.ok(!Object.hasOwn(idle, 'cachedInputTokens'))
  now = 24
  first.event('item/agentMessage/delta')
  usage.output_tokens = -1
  now = 30
  const next = first.finish('completed', 2, 1, usage)
  assert.equal(next.firstEventMs, 0)
  assert.equal(next.observedRetryWindowMs, 4)
  assert.equal(next.reconnectNotices, 1)
  assert.ok(!Object.hasOwn(next, 'totalInputTokens'))
  assert.ok(!Object.hasOwn(next, 'outputTokens'))
})

test('distinct event labels cross the batch boundary without losing first timestamps', () => {
  let now = 0
  const timer = turnTimer(0, () => ++now)
  for (let i = 0; i < 130; i++) timer.event('进度' + i + '中'.repeat(90))
  timer.event('item/reasoning/delta')
  const result = timer.finish('completed', timer.events, timer.reconnects)
  assert.equal(result.firstEventMs, 1)
  assert.equal(result.firstModelItemMs, 131)
  assert.equal(result.elapsedMs, 132)
  assert.equal(result.events, 131)
})
