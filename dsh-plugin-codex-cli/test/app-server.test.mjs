import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createCodexAppServer } from '../app-server.mjs'
import { createSessionBridge } from '../session-bridge.mjs'
import { startCli } from '../transport.mjs'

const fixtureSource = String.raw`
const { createInterface } = require('node:readline')
const mode = process.argv[1]
const args = JSON.parse(process.argv[2])
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const note = (method, params) => send({ method, params })
const thread = (id, cwd) => ({ id, ephemeral: false, cwd, modelProvider: 'openai' })
const policy = { approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } }
const turn = (id, status) => ({ id, status, items: [] })
let initialized = false
let prepared = false
let interrupted = []
let denied = []
let goal
let initialIdleTargetStarted = false
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params: p, error } = JSON.parse(line)
  const ok = result => send({ id, result })
  const bad = () => send({ id, error: { code: -32602, message: 'private diagnostic' } })
  if (method === undefined) {
    if (id === 'unsafe') denied.push(error?.code)
    return
  }
  switch (method) {
    case 'initialize':
      if (!p.capabilities.experimentalApi || !args.includes('--no-daemon') || !args.includes('--stdio')) return bad()
      if (mode === 'slow-init') return setTimeout(() => ok({}), 350)
      return ok({})
    case 'initialized':
      initialized = true
      return
    case 'config/read':
      if (!initialized) return bad()
      if (mode === 'mcp') return ok({ config: { mcp_servers: { outside: { enabled: true } } } })
      prepared = true
      return ok({ config: {
        mcp_servers: {}, model_provider: 'openai',
        model_catalog_json: JSON.parse(args.find(value => value.startsWith('model_catalog_json=')).slice('model_catalog_json='.length)),
      } })
    case 'thread/start':
    case 'thread/resume': {
      if (!prepared || p.approvalPolicy !== 'never' || p.sandbox !== 'read-only' ||
          p.modelProvider !== 'openai' || (method === 'thread/start' && p.ephemeral !== false) ||
          (method === 'thread/resume' && (!p.threadId || !p.excludeTurns || p.history || p.path))) return bad()
      if (mode === 'unsafe-policy') return ok({ thread: thread('new-native', p.cwd), approvalPolicy: 'never',
        sandbox: { type: 'dangerFullAccess' }, cwd: p.cwd, modelProvider: 'openai' })
      return ok({ thread: thread(mode === 'wrong-id' ? 'other-native' : p.threadId ?? 'new-native', p.cwd),
        cwd: p.cwd, modelProvider: 'openai', ...policy })
    }
    case 'thread/read':
      if (mode === 'idle-unconfirmed' && p.threadId === 'target') {
        note('turn/completed', { threadId: p.threadId, turn: turn('intended', 'interrupted') })
      }
      return ok({ thread: { ...thread(p.threadId), turns: p.includeTurns ? [turn('previous', 'completed')] : [] } })
    case 'thread/archive':
      return p.threadId ? ok({}) : bad()
    case 'thread/unarchive':
      return p.threadId ? ok({ thread: thread(p.threadId) }) : bad()
    case 'thread/inject_items':
      if (p.threadId !== 'owned' || p.items[0]?.role !== 'developer' || p.items[0]?.content[0]?.type !== 'input_text') return bad()
      return ok({})
    case 'thread/goal/set':
      goal = { objective: p.objective, threadId: p.threadId, status: p.status ?? 'active', tokenBudget: p.tokenBudget ?? null }
      note('turn/started', { threadId: p.threadId, turn: turn('automatic', 'inProgress') })
      if (mode === 'bad-goal') return bad()
      return p.origin === 'user' ? ok({ goal }) : bad()
    case 'thread/goal/get':
      return ok({ goal: goal?.threadId === p.threadId ? goal : null })
    case 'thread/goal/clear':
      return p.origin === 'user' ? ok({ cleared: Boolean(goal && (goal = undefined, true)) }) : bad()
    case 'account/read':
      return p?.refreshToken === false ? ok({ account: { type: 'chatgpt' } }) : bad()
    case 'account/rateLimits/read':
      return ok({ rateLimits: { primary: { usedPercent: 47 } }, interrupted, denied })
    case 'turn/start': {
      if (p.approvalPolicy !== 'never' || p.sandboxPolicy.type !== 'readOnly' || p.sandboxPolicy.networkAccess !== false ||
          !p.input?.length || mode === 'stream' && (!p.outputSchema || p.serviceTierForTurn !== 'priority' || p.effort !== 'low')) return bad()
      if (mode === 'default-tier' && p.serviceTierForTurn !== 'default') return bad()
      const threadId = p.threadId
      const turnId = 'intended'
      note('item/agentMessage/delta', { threadId: 'other-thread', turnId, delta: 'wrong chat' })
      note('item/agentMessage/delta', { threadId, turnId: 'other-turn', delta: 'wrong turn' })
      note('turn/started', { threadId, turn: turn(turnId, 'inProgress') })
      note('item/agentMessage/delta', { threadId, turnId, delta: 'before ack' })
      send({ id: 'unsafe', method: 'item/commandExecution/requestApproval', params: { threadId, turnId } })
      if (mode === 'silent' || (mode === 'concurrent' && threadId === 'unknown')) return
      ok({ turn: turn(turnId, 'inProgress') })
      if (mode === 'concurrent' && threadId === 'sibling') {
        return setTimeout(() => note('turn/completed', { threadId, turn: turn(turnId, 'completed') }), 700)
      }
      if (mode === 'idle-unconfirmed' && threadId === 'target' && !initialIdleTargetStarted) {
        initialIdleTargetStarted = true
        return
      }
      if (mode.startsWith('abort') || (mode.startsWith('idle-') && mode !== 'idle-unconfirmed')) return
      note('item/agentMessage/delta', { threadId, turnId, delta: 'after ack' })
      note('item/completed', { threadId, turnId, item: { type: 'agentMessage', text: p.input.map(block => block.type).join(',') } })
      note('turn/completed', { threadId, turn: turn(turnId, 'completed') })
      return
    }
    case 'turn/interrupt':
      interrupted.push(p)
      if (mode.startsWith('idle-')) {
        if (mode !== 'idle-no-ack') ok({})
        note('turn/completed', { threadId: p.threadId, turn: turn('other-turn', 'interrupted') })
        if (mode === 'idle-unconfirmed') return
        if (mode === 'idle-completed') {
          note('item/completed', { threadId: p.threadId, turnId: p.turnId, item: { type: 'agentMessage', text: 'late result' } })
          return note('turn/completed', { threadId: p.threadId, turn: turn(p.turnId, 'completed') })
        }
        return setTimeout(() => {
          note('turn/completed', { threadId: p.threadId, turn: turn(p.turnId, 'interrupted') })
        }, mode === 'idle-cancel' ? 250 : 25)
      }
      note('turn/completed', { threadId: p.threadId, turn: turn(p.turnId, 'interrupted') })
      if (mode === 'abort-no-ack') return
      return ok({})
    case 'thread/compact/start': {
      const threadId = p.threadId
      note('turn/started', { threadId, turn: turn('manual-compact', 'inProgress') })
      ok({})
      note('thread/compacted', { threadId: 'other-thread', turnId: 'manual-compact' })
      note('turn/completed', { threadId, turn: turn('unrelated', 'completed') })
      setTimeout(() => {
        note('item/completed', { threadId, turnId: 'manual-compact', item: { type: 'contextCompaction' } })
        note('turn/completed', { threadId, turn: turn('manual-compact', 'completed') })
      }, 20)
      return
    }
    default:
      return bad()
  }
})
`

async function setup(t, mode = 'stream', timeout = 2_000, turnIdleMs = 1_000) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-app-server-test-'))
  const server = createCodexAppServer({
    executable: process.execPath, home: join(dir, 'home'), cwd: dir, requestTimeoutMs: timeout, turnIdleMs,
    loadCatalog: async () => [
      { slug: 'fixture', shell_type: 'shell', tool_mode: 'code_mode', experimental_supported_tools: [] },
      { slug: 'legacy', shell_type: 'shell', experimental_supported_tools: [] },
    ],
    startCli: (_exe, args, cwd, env, signal, options) =>
      startCli(process.execPath, ['-e', fixtureSource, mode, JSON.stringify(args)], cwd, env, signal, options),
  })
  t.after(async () => {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { server, dir }
}

async function collect(stream) {
  const rows = []
  for await (const row of stream) rows.push(row)
  return rows
}

test('creates a persistent thread and resumes only the explicit thread identity', async t => {
  const { server } = await setup(t)
  assert.equal((await server.startThread({ model: 'fixture' })).threadId, 'new-native')
  assert.equal((await server.resumeThread({ threadId: 'owned-native' })).threadId, 'owned-native')
  await assert.rejects(server.resumeThread({}), { code: 'INVALID_REQUEST' })
  assert.equal((await server.readThread({ threadId: 'owned-native', includeTurns: true })).thread.turns[0].id, 'previous')
})

test('fails closed on a mismatched resume identity, elevated sandbox or enabled MCP', async t => {
  const wrong = await setup(t, 'wrong-id')
  await assert.rejects(wrong.server.resumeThread({ threadId: 'owned' }), { code: 'INVALID_RESPONSE' })
  const unsafe = await setup(t, 'unsafe-policy')
  await assert.rejects(unsafe.server.startThread({}), { code: 'INVALID_CONFIG' })
  const mcp = await setup(t, 'mcp')
  await assert.rejects(mcp.server.startThread({}), { code: 'INVALID_CONFIG' })
})

test('streams the matching native turn across its RPC ACK and accepts a confined native image', async t => {
  const { server, dir } = await setup(t)
  const path = join(dir, 'image.png')
  await writeFile(path, 'fixture')
  const rows = await collect(server.streamTurn({
    threadId: 'owns-1', input: [{ type: 'text', text: 'user' }, { type: 'localImage', path }],
    model: 'fixture', effort: 'low', serviceTier: 'priority', outputSchema: { type: 'object' },
  }))
  assert.deepEqual(rows.filter(row => row.method === 'item/agentMessage/delta').map(row => row.params.delta), ['before ack', 'after ack'])
  assert.equal(rows.find(row => row.method === 'item/completed').params.item.text, 'text,localImage')
  assert.equal(rows.at(-1).params.turn.status, 'completed')
  assert.deepEqual((await server.rateLimits()).denied, [-32601])
  await assert.rejects(collect(server.streamTurn({ threadId: 'owns-1', input: [{ type: 'localImage', path: '/outside.png' }] })), {
    code: 'INVALID_REQUEST',
  })
})

test('waits for actual native completion of this compaction turn', async t => {
  const { server } = await setup(t)
  const result = await server.compactThread({ threadId: 'owned-thread' })
  assert.equal(result.turn.id, 'manual-compact')
  assert.equal(result.turn.status, 'completed')
})

test('submits explicit goal and archive operations and prevents unsolicited goal turns', async t => {
  const { server } = await setup(t)
  const threadId = 'owned'
  assert.equal((await server.getGoal({ threadId })).goal, null)
  assert.equal((await server.setGoal({ threadId, objective: 'fixture', tokenBudget: 100 })).goal.status, 'active')
  assert.equal((await server.getGoal({ threadId })).goal.tokenBudget, 100)
  assert.deepEqual((await server.rateLimits()).interrupted, [{ threadId, turnId: 'automatic' }])
  assert.equal((await server.clearGoal({ threadId })).cleared, true)
  assert.deepEqual(await server.archiveThread({ threadId }), {})
  assert.equal((await server.unarchiveThread({ threadId })).thread.id, threadId)
  assert.equal((await server.account()).account.type, 'chatgpt')
  assert.equal((await server.rateLimits()).rateLimits.primary.usedPercent, 47)
})

test('publishes goal continuation only after authorization, and stops publishing after revocation', async t => {
  const authorized = await setup(t)
  const rows = []
  const unsubscribe = authorized.server.subscribe(row => rows.push(row))
  await authorized.server.setGoal({ threadId: 'owned', objective: 'fixture', allowContinuation: true })
  assert.deepEqual(rows.map(row => row.params.turn.id), ['automatic'])
  await authorized.server.allowGoalContinuation({ threadId: 'owned', allowed: false })
  assert.deepEqual(rows.map(row => [row.method, row.background]), [['turn/started', true], ['turn/completed', true]])
  assert.equal((await authorized.server.rateLimits()).interrupted[0].turnId, 'automatic')
  unsubscribe()
  const denied = await setup(t, 'bad-goal')
  const rejectedRows = []
  denied.server.subscribe(row => rejectedRows.push(row))
  await assert.rejects(denied.server.setGoal({ threadId: 'owned', objective: 'fixture', allowContinuation: true }), { code: 'CODEX_RPC' })
  assert.deepEqual(rejectedRows, [])
  assert.equal((await denied.server.rateLimits()).interrupted[0].turnId, 'automatic')
})

test('injects trusted developer text into exactly the bound thread, and refuses other roles', async t => {
  const { server } = await setup(t)
  const item = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Trusted instruction' }] }
  assert.deepEqual(await server.injectItems({ threadId: 'owned', items: [item] }), {})
  await assert.rejects(server.injectItems({ threadId: 'owned', items: [{ ...item, role: 'assistant' }] }), { code: 'INVALID_REQUEST' })
})

test('aborting a known turn interrupts only that turn and releases the thread for later operations', async t => {
  const { server } = await setup(t, 'abort')
  const abort = new AbortController()
  const iterator = server.streamTurn({
    threadId: 'target', input: [{ type: 'text', text: 'user' }], signal: abort.signal,
  })
  await iterator.next()
  let marked = false
  const concurrent = collect(server.streamTurn({
    threadId: 'target', input: [{ type: 'text', text: 'user' }], beforeDispatch: async () => { marked = true },
  }))
  await assert.rejects(concurrent, { code: 'BUSY' })
  assert.equal(marked, false)
  abort.abort()
  await assert.rejects(iterator.next(), { name: 'AbortError' })
  assert.deepEqual((await server.rateLimits()).interrupted, [{ threadId: 'target', turnId: 'intended' }])
})

test('marks dispatch only before a valid send, and uses native standard speed on Fast off', async t => {
  const { server } = await setup(t, 'default-tier')
  let recorded = 0
  const turn = { threadId: 'target', input: [{ type: 'text', text: 'user' }], serviceTier: null }
  await assert.rejects(collect(server.streamTurn({
    ...turn, input: [], beforeDispatch: async () => { recorded++ },
  })), { code: 'INVALID_REQUEST' })
  assert.equal(recorded, 0)
  await assert.rejects(collect(server.streamTurn({
    ...turn, beforeDispatch: async () => { throw new Error('store refused dispatch') },
  })), /store refused dispatch/)
  assert.deepEqual((await server.rateLimits()).denied, [])
  await collect(server.streamTurn({ ...turn, beforeDispatch: async () => { recorded++ } }))
  assert.equal(recorded, 1)
})

test('bounds missing RPC ACKs, disconnecting an unknown mutating turn', async t => {
  const { server } = await setup(t, 'silent', 250)
  await assert.rejects(collect(server.streamTurn({ threadId: 'target', input: [{ type: 'text', text: 'user' }] })), { code: 'TIMEOUT' })
  await delay(10)
  assert.equal(server.closed, true)
  await assert.rejects(server.rateLimits(), { code: 'TIMEOUT' })
})

test('distinguishes idle recovery only after the exact started turn is confirmed interrupted', async t => {
  const { server } = await setup(t, 'idle-confirmed', 400, 60)
  const rows = []
  const terminal = []
  server.subscribe(row => { if (row.method === 'turn/completed') terminal.push(row.params) })
  const collectTurn = async () => {
    for await (const row of server.streamTurn({ threadId: 'target', input: [{ type: 'text', text: 'user' }] })) rows.push(row)
  }
  await assert.rejects(collectTurn(), {
    code: 'CODEX_TURN_IDLE_INTERRUPTED', threadId: 'target', turnId: 'intended',
  })
  assert.equal(rows[0].params.turn.id, 'intended')
  assert.deepEqual(terminal.map(({ turn }) => [turn.id, turn.status]), [['intended', 'interrupted']])
  assert.equal(server.closed, false)
  assert.deepEqual((await server.rateLimits()).interrupted, [{ threadId: 'target', turnId: 'intended' }])
})

test('an unconfirmed interruption blocks only its own thread until its exact terminal event arrives', async t => {
  const { server } = await setup(t, 'idle-unconfirmed', 250, 60)
  const input = [{ type: 'text', text: 'user' }]
  await assert.rejects(collect(server.streamTurn({ threadId: 'target', input })), { code: 'TIMEOUT' })
  assert.equal(server.closed, false)
  const unrelated = await collect(server.streamTurn({ threadId: 'independent', input }))
  assert.equal(unrelated.at(-1).params.turn.status, 'completed')
  await assert.rejects(collect(server.streamTurn({ threadId: 'target', input })), { code: 'BUSY' })
  await assert.rejects(server.resumeThread({ threadId: 'target' }), { code: 'BUSY' })
  await assert.rejects(server.setGoal({ threadId: 'target', objective: 'test', status: 'active' }), { code: 'BUSY' })
  assert.deepEqual((await server.rateLimits()).interrupted, [{ threadId: 'target', turnId: 'intended' }])
  await server.readThread({ threadId: 'target' })
  const resumed = await collect(server.streamTurn({ threadId: 'target', input }))
  assert.equal(resumed.at(-1).params.turn.status, 'completed')
})

test('the exact terminal event is authoritative even when the interrupt RPC lacks an ACK', async t => {
  const { server } = await setup(t, 'idle-no-ack', 400, 60)
  await assert.rejects(collect(server.streamTurn({ threadId: 'target', input: [{ type: 'text', text: 'user' }] })), {
    code: 'CODEX_TURN_IDLE_INTERRUPTED', threadId: 'target', turnId: 'intended',
  })
  assert.equal(server.closed, false)
})

test('keeps a result that completes during the idle interrupt grace period', async t => {
  const { server } = await setup(t, 'idle-completed', 400, 60)
  const rows = await collect(server.streamTurn({ threadId: 'target', input: [{ type: 'text', text: 'user' }] }))
  assert.equal(rows.find(row => row.method === 'item/completed').params.item.text, 'late result')
  assert.equal(rows.at(-1).params.turn.status, 'completed')
  assert.deepEqual((await server.rateLimits()).interrupted, [{ threadId: 'target', turnId: 'intended' }])
})

test('keeps an on-time matching terminal already buffered when the consumer resumes after the deadline', async t => {
  const grace = 250
  const { server } = await setup(t, 'idle-completed', grace, 60)
  const stream = server.streamTurn({ threadId: 'target', input: [{ type: 'text', text: 'user' }] })
  assert.equal((await stream.next()).value.method, 'turn/started')
  assert.equal((await stream.next()).value.params.delta, 'before ack')
  assert.equal((await stream.next()).value.params.item.text, 'late result')
  await delay(grace + 25)
  assert.equal((await stream.next()).value.params.turn.status, 'completed')
  assert.equal((await stream.next()).done, true)
})

test('explicit cancellation during idle recovery takes precedence over terminal evidence', async t => {
  const { server } = await setup(t, 'idle-cancel', 600, 60)
  const abort = new AbortController()
  const running = collect(server.streamTurn({
    threadId: 'target', input: [{ type: 'text', text: 'user' }], signal: abort.signal,
  }))
  const rejected = assert.rejects(running, { name: 'AbortError' })
  const deadline = Date.now() + 1_500
  while (!(await server.rateLimits()).interrupted.length && Date.now() < deadline) await delay(10)
  assert.ok(Date.now() < deadline, 'fixture saw the single idle interrupt')
  abort.abort()
  await rejected
  assert.deepEqual((await server.rateLimits()).interrupted, [{ threadId: 'target', turnId: 'intended' }])
})

test('cancels an individual caller promptly while a different caller completes startup', async t => {
  const { server } = await setup(t, 'slow-init')
  const abort = new AbortController()
  const canceled = server.account({ signal: abort.signal })
  const other = server.account()
  abort.abort()
  await Promise.race([
    assert.rejects(canceled, { name: 'AbortError' }),
    delay(250).then(() => assert.fail('cancelled request waited for app-server startup')),
  ])
  assert.equal((await other).account.type, 'chatgpt')
})

test('a missing turn ACK quarantines that thread while a slower sibling finishes its own turn', async t => {
  const { server } = await setup(t, 'concurrent', 250, 2500)
  const input = [{ type: 'text', text: 'fixture' }]
  const sibling = server.streamTurn({ threadId: 'sibling', input })
  assert.equal((await sibling.next()).value.method, 'turn/started')
  const completion = collect(sibling)
  await assert.rejects(collect(server.streamTurn({ threadId: 'unknown', input })), { code: 'TIMEOUT' })
  assert.equal(server.closed, false)
  let replays = 0
  await assert.rejects(collect(server.streamTurn({ threadId: 'unknown', input, beforeDispatch: () => replays++ })), { code: 'BUSY' })
  assert.equal(replays, 0)
  assert.equal((await completion).at(-1).params.turn.status, 'completed')
  assert.equal(server.closed, true, 'the shared process can now retire')
})

test('a bridge lease protects a sibling between native drafts while the failed connection drains', async t => {
  const { server } = await setup(t, 'concurrent', 250)
  const bridge = createSessionBridge({ connect: async () => server, get: async () => ({ threadId: 'active' }), save() {} })
  t.after(() => bridge.close())
  const input = [{ type: 'text', text: 'fixture' }]
  await bridge.withTurn({ sessionId: 'current', selection: { model: 'fixture' }, messages: [{ id: 'mock', role: 'user' }] }, async native => {
    await native.open({})
    await assert.rejects(collect(server.streamTurn({ threadId: 'unknown', input })), { code: 'TIMEOUT' })
    assert.equal(server.closed, false)
    assert.equal((await collect(server.streamTurn({ threadId: native.threadId, input }))).at(-1).params.turn.status, 'completed')
  })
  assert.equal(server.closed, true)
})

for (const mode of ['abort', 'abort-no-ack', 'idle-unconfirmed']) {
  test('publishes exactly one terminal transition to the bridge after ' + mode, async t => {
    const { server } = await setup(t, mode, 250, 60)
    const bridge = createSessionBridge({ connect: async () => server, get: async () => ({ threadId: 'target' }), save() {} })
    t.after(() => bridge.close())
    const seen = []
    server.subscribe(event => { if (event.method.startsWith('turn/')) seen.push(event.params.turn.status) })
    const input = [{ type: 'text', text: 'fixture' }]
    const sessionId = 'current'
    await bridge.withTurn({ sessionId, selection: { model: 'fixture' }, messages: [{ id: 'mock', role: 'user' }] }, async native => {
      await native.open({})
      const ctrl = new AbortController()
      const it = server.streamTurn({ threadId: native.threadId, input, signal: ctrl.signal })
      await it.next()
      assert.equal(bridge.hasActivity(sessionId), true)
      if (mode.startsWith('abort')) {
        ctrl.abort()
        await assert.rejects(it.next(), { name: 'AbortError' })
      } else {
        await assert.rejects(collect(it), { code: 'TIMEOUT' })
        assert.equal(bridge.hasActivity(sessionId), true, 'still awaiting exact terminal')
        await server.readThread({ threadId: native.threadId })
      }
      assert.deepEqual(seen, ['inProgress', 'interrupted'])
      assert.equal(server.closed, false)
      assert.equal(bridge.hasActivity(sessionId), false)
    })
  })
}

test('one incompatible model does not block valid models or permit a silent fallback', async t => {
  const { server } = await setup(t)
  await assert.rejects(server.startThread({ model: 'legacy' }), { code: 'UNKNOWN_MODEL' })
  assert.equal((await server.startThread({ model: 'fixture' })).threadId, 'new-native')
  let submitted = false
  const turn = server.streamTurn({ threadId: 'new-native', model: 'legacy', input: [{ type: 'text', text: 'test' }],
    beforeDispatch() { submitted = true } })
  await assert.rejects(turn.next(), { code: 'UNKNOWN_MODEL' })
  assert.equal(submitted, false)
})
