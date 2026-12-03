import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { streamCodex } from '../transport.mjs'

const modelEntry = { slug: 'fixture', tool_mode: 'direct', shell_type: 'disabled', experimental_supported_tools: [] }
const options = { model: modelEntry.slug, messages: [{ role: 'user', content: [{ type: 'text', text: 'Synthetic request' }] }] }
const secret = 'never-retain-this-private-conversation-and-credential'

async function cli(t, lines, turnIdleMs = 1000, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-turn-diagnostic-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'fixture.cjs')
  await writeFile(executable, ['#!' + process.execPath, ...lines].join('\n'), { mode: 0o700 })
  return Array.fromAsync(streamCodex({ ...options, signal }, { executable, modelEntry, turnIdleMs }))
}

const emit = event => `console.log(${JSON.stringify(JSON.stringify(event))})`
const started = emit({ type: 'turn.started' })
const failed = (message, details = {}) => emit({ type: 'turn.failed', error: { message, ...details } })

function diagnostic(expected) {
  return error => {
    assert.equal(error.failure?.code, expected.code)
    const facts = error.failure?.diagnostics
    assert.equal(facts?.classification, expected.classification)
    assert.equal(facts?.phase, expected.phase)
    assert.equal(facts?.reconnects, expected.reconnects ?? 0)
    assert.equal(error.failure?.status, expected.status)
    assert.equal(facts?.status, expected.observedStatus ?? expected.status)
    assert.ok(Number.isSafeInteger(facts.elapsedMs) && facts.elapsedMs >= 0)
    assert.ok(Number.isSafeInteger(facts.events) && facts.events >= 0)
    assert.doesNotMatch(JSON.stringify({ message: error.message, failure: error.failure }), new RegExp(secret))
    return true
  }
}

test('silence reports the observed stage without inventing a cause', async t => {
  for (const [phase, prefix] of [['cli-startup', []], ['turn-start', [emit({ type: 'thread.started' })]], ['model', [started]]]) {
    await assert.rejects(cli(t, [...prefix, 'setTimeout(() => {}, 1000)'], 250), diagnostic({
      code: 'CODEX_CLI_STALLED', classification: 'stall', phase,
    }))
  }
})

test('a reconnect is observable but does not give a silent model another idle window', async t => {
  const reconnect = emit({ type: 'error', message: `Reconnecting... 1/5 (unexpected status 503: ${secret})` })
  await assert.rejects(cli(t, [started, reconnect, `setInterval(()=>{${reconnect}},40)`, 'setTimeout(() => process.exit(1), 1000)'], 250), error => {
    const facts = error.failure?.diagnostics
    assert.ok(facts?.reconnects > 1)
    return diagnostic({ code: 'CODEX_CLI_STALLED', classification: 'stall', phase: 'reconnecting', reconnects: facts.reconnects })(error)
  })
})

const terminalCases = [
  ['401', `unexpected status 401 Unauthorized: ${secret}`, {}, 'CODEX_CLI_AUTH', 'authentication', 401],
  ['403', `unexpected status 403 Forbidden: ${secret}`, {}, 'CODEX_CLI_AUTH', 'authentication', 403],
  ['auth code', secret, { code: 'invalid_api_key' }, 'CODEX_CLI_AUTH', 'authentication'],
  ['429', 'exceeded retry limit, last status: 429 Too Many Requests', {}, 'CODEX_CLI_THROTTLED', 'rate-limit', 429],
  ['throttling code without HTTP status', secret, { code: 'rate_limit_exceeded' }, 'CODEX_CLI_THROTTLED', 'rate-limit'],
  ['quota', 'Quota exceeded. Check your plan and billing details.', {}, 'CODEX_CLI_QUOTA', 'quota'],
  ['explicit quota beats 429', secret, { status: 429, code: 'insufficient_quota' }, 'CODEX_CLI_QUOTA', 'quota'],
  ['HTTP upstream', `unexpected status 503 Service Unavailable: ${secret}`, {}, 'CODEX_CLI_UPSTREAM', 'upstream', 503],
  ['disconnected stream', `stream disconnected before completion: ${secret}`, {}, 'CODEX_CLI_STREAM', 'stream-disconnected'],
  ['network code', secret, { code: 'ECONNRESET' }, 'CODEX_CLI_NETWORK', 'network'],
  ['ambiguous text', `No diagnostic proof ${secret} (user text says HTTP 401 and network error)`, {}, 'CODEX_CLI_TURN_FAILED', 'unknown'],
]

for (const [label, message, details, code, classification, status] of terminalCases) {
  test(`terminal diagnosis uses only observed evidence: ${label}`, async t => {
    await assert.rejects(cli(t, [started, failed(message, details)]), diagnostic({ code, classification, status, phase: 'model' }))
  })
}

test('nonterminal generic progress diagnostics do not leak on exit', async t => {
  await assert.rejects(cli(t, [started, emit({ type: 'error', message: secret }), `console.error(${JSON.stringify(secret)})`, 'process.exitCode=2']), diagnostic({
    code: 'CODEX_CLI_EXITED', classification: 'exit', phase: 'model',
  }))
})

test('stdout EOF rejects promptly even if the CLI launcher remains alive', async t => {
  const start = performance.now()
  await assert.rejects(cli(t, [started, 'process.stdout.end()', 'setTimeout(() => {}, 2400)'], 1500), diagnostic({
    code: 'CODEX_CLI_PROTOCOL_EOF', classification: 'protocol-eof', phase: 'model',
  }))
  assert.ok(performance.now() - start < 1100, 'stdout EOF waited for the idle timer')
})

test('a valid final line without newline takes precedence over stdout EOF', async t => {
  const reply = { text: 'Synthetic complete response', toolCalls: [] }
  const first = { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }
  const final = JSON.stringify({ type: 'turn.completed' })
  const events = await cli(t, [started, emit(first), `process.stdout.end(${JSON.stringify(final)})`, 'setTimeout(() => {}, 2400)'])
  assert.equal(events.find(event => event.type === 'text-delta')?.text, reply.text)
  assert.equal(events.at(-1).reason.kind, 'stop')
})

test('opening a nonexistent CLI still reports the executable configuration error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-turn-spawn-error-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'missing')
  await assert.rejects(Array.fromAsync(streamCodex(options, { executable, modelEntry })), { code: 'INVALID_CONFIG' })
})

test('caller cancellation wins during the stdout EOF grace window', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-turn-eof-abort-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const marker = join(dir, 'closed')
  const controller = new AbortController()
  t.after(() => controller.abort())
  const checking = assert.rejects(cli(t, [
    started, `process.stdout.end(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, ''))`,
    'setTimeout(() => {}, 2400)',
  ], 1500, controller.signal), { name: 'AbortError' })
  for (let attempt = 0; ; attempt++) {
    try { await access(marker); break } catch (error) {
      if (error.code !== 'ENOENT' || attempt === 100) throw error
      await delay(10)
    }
  }
  controller.abort()
  await checking
})

test('HTTP status provided only by a wrapper remains diagnostic and does not request replay', async t => {
  for (const [status, code, classification] of [[429, 'CODEX_CLI_THROTTLED', 'rate-limit'], [503, 'CODEX_CLI_UPSTREAM', 'upstream']]) {
    await assert.rejects(cli(t, [started, failed(secret, { status })]), diagnostic({
      code, classification, observedStatus: status, phase: 'model',
    }))
  }
})

test('upstream quota and billing evidence cannot become a retryable 429', async t => {
  const quota = `unexpected status 429 Too Many Requests: {"error":{"type":"insufficient_quota","message":"${secret}"}}, url: http://fixture.invalid`
  await assert.rejects(cli(t, [started, failed(quota)]), diagnostic({
    code: 'CODEX_CLI_QUOTA', classification: 'quota', phase: 'model',
  }))
  const billing = `unexpected status 429 Too Many Requests: ${secret}; billing details`
  await assert.rejects(cli(t, [started, failed(billing)]), diagnostic({
    code: 'CODEX_CLI_THROTTLED', classification: 'rate-limit', observedStatus: 429, phase: 'model',
  }))
})

test('explicit provider context and model faults use Harness native codes', async t => {
  const context = `{"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"${secret}"}}`
  await assert.rejects(cli(t, [started, failed(context)]), diagnostic({
    code: 'CONTEXT_WINDOW_EXCEEDED', classification: 'context-window', phase: 'model',
  }))
  await assert.rejects(cli(t, [started, failed(secret, { code: 'model_not_found' })]), diagnostic({
    code: 'UNKNOWN_MODEL', classification: 'unknown-model', phase: 'model',
  }))
  await assert.rejects(cli(t, [started, failed(`An unclassified sentence mentions model_not_found and ${secret}`)]), diagnostic({
    code: 'CODEX_CLI_TURN_FAILED', classification: 'unknown', phase: 'model',
  }))
})

test('an object in the status field cannot crash the Harness process', async t => {
  await assert.rejects(cli(t, [started, failed(secret, { status: { toString: 1, valueOf: 1 } })]),
    diagnostic({ code: 'CODEX_CLI_TURN_FAILED', classification: 'unknown', phase: 'model' }))
})

test('a URL label inside a JSON error body preserves the provider code', async t => {
  const wrapped = 'unexpected status 400 Bad Request: ' + JSON.stringify({
    error: { code: 'context_length_exceeded', message: 'fixture, url: fixture' },
  })
  await assert.rejects(cli(t, [started, failed(wrapped)]), diagnostic({
    code: 'CONTEXT_WINDOW_EXCEEDED', classification: 'context-window', phase: 'model',
  }))
})
