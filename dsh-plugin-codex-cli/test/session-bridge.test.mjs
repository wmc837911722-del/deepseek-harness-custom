import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionBridge, createRoutedSessionBridge } from '../session-bridge.mjs'
import { failure, streamCodex } from '../transport.mjs'

const normal = { provider: 'codex-cli', model: 'model-a', reasoningEffort: 'high' }
const fast = { ...normal, provider: 'codex-cli-fast' }
const user = id => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
const assistant = id => ({ id, role: 'assistant', content: [{ type: 'text', text: id }] })
const tool = id => ({ id, role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: id }] })

function fixture(rows = new Map(), nativeTurn, overrides = {}) {
  const started = [], resumed = [], calls = []
  const injected = [], dispatched = []
  const connection = {
    async startThread(request) { started.push(request); return { threadId: `fixture-${rows.size + 1}` } },
    async resumeThread(request) { resumed.push(request); return { threadId: request.threadId } },
    async injectItems(request) { injected.push(request) },
    async *streamTurn(request) {
      await request.beforeDispatch()
      dispatched.push(request)
      yield* nativeTurn(request)
    },
    async getGoal({ threadId }) { return { goal: calls.findLast(c => c.threadId === threadId)?.goal ?? null } },
    async setGoal({ threadId, objective, status }) { const goal = { objective, status }; calls.push({ threadId, goal }); return { goal } },
    async clearGoal({ threadId }) { calls.push({ threadId, goal: null }); return { cleared: true } },
    async compactThread({ threadId }) { calls.push({ threadId, compact: true }) },
    async archiveThread({ threadId }) { calls.push({ threadId, archived: true }) },
    async readThread({ threadId }) { return { thread: { id: threadId, status: { type: 'idle' } } } },
    async rateLimits() { return { rateLimits: null } },
    allowGoalContinuation() {},
    subscribe() { return () => {} },
    async close() {},
  }
  const get = id => rows.get(id)
  const save = async (id, row) => { rows.set(id, { ...row }); return row }
  const bridge = createSessionBridge({ connect: async () => connection, get, save, ...overrides })
  return { bridge, rows, started, resumed, calls, injected, dispatched }
}

async function sample(bridge, selection, messages, sessionId = 'host-1') {
  return bridge.withTurn({ sessionId, selection, messages }, async turn => {
    await turn.open({ baseInstructions: 'host policy' })
    await turn.accept()
    return { threadId: turn.threadId, inputs: turn.messages.map(item => item.id) }
  })
}

test('uses only the new conversation tail and resumes the exact backend thread after restart', async () => {
  const first = fixture()
  const messages = [user('historical'), assistant('old-response'), user('new-request')]
  const call = await sample(first.bridge, normal, messages)
  assert.deepEqual(call.inputs, ['new-request'])
  assert.equal(first.started.length, 1)
  await first.bridge.close()
  const second = fixture(first.rows)
  const next = await sample(second.bridge, fast, [...messages, assistant('native-response'), tool('new-tool-output')])
  assert.deepEqual(next, { threadId: call.threadId, inputs: ['new-tool-output'] })
  assert.deepEqual(second.resumed.map(row => row.threadId), [call.threadId])
  assert.equal(second.resumed[0].serviceTier, 'default')
})

test('injects current trusted system context once per native model step, separate from the conversation tail', async () => {
  const sessionId = 'policy-host'
  const initialPolicy = 'Trusted duty policy: coordinate work among the eligible bots.'
  const updatedPolicy = 'Updated duty policy: use the new roster when coordinating work.'
  const system = text => ({ role: 'system', content: [{ type: 'text', text }] })
  const firstInput = 'first-live-request'
  const nextInput = 'next-live-request'
  const toolOutput = 'read-result-for-first-request'
  const options = { model: normal.model, tools: [{ name: 'read_workspace', parameters: { type: 'object' } }] }
  const config = { executable: '/nonexistent/codex', modelEntry: { slug: normal.model } }
  const history = [user('previous-request'), assistant('previous-answer')]
  const toolCall = { type: 'tool-call', id: 'call-1', name: 'read_workspace', arguments: '{}' }
  const assistantStep = { id: 'native-tool-call', role: 'assistant', content: [toolCall] }
  function* nativeTurn(request) {
    const isFirst = request.input.some(item => item.text?.includes(firstInput))
    const result = isFirst ? { text: '', toolCalls: [{ name: 'read_workspace', arguments: '{}' }] } : { text: 'answer', toolCalls: [] }
    yield { method: 'item/completed', params: { item: { type: 'agentMessage', text: JSON.stringify(result) } } }
    yield { method: 'turn/completed', params: { turn: { status: 'completed' } } }
  }
  function run(bridge, selection, messages) {
    return bridge.withTurn({ sessionId, selection, messages }, native =>
      Array.fromAsync(streamCodex({ ...options, messages: native.messages }, { ...config, native })))
  }

  const first = fixture(new Map(), nativeTurn)
  const firstEvents = await run(first.bridge, normal, [system(initialPolicy), ...history, user(firstInput)])
  assert.equal(firstEvents.at(-1).reason.kind, 'tool-calls')
  assert.equal(first.rows.get(sessionId).cursor, firstInput)
  const toolHistory = [...history, user(firstInput), assistantStep, tool(toolOutput)]
  await run(first.bridge, normal, [system(initialPolicy), ...toolHistory])
  assert.equal(first.rows.get(sessionId).cursor, toolOutput)
  await first.bridge.close()

  const second = fixture(first.rows, nativeTurn)
  await run(second.bridge, normal, [system(updatedPolicy), ...toolHistory, assistant('completed-answer'), user(nextInput)])
  assert.equal(second.rows.get(sessionId).cursor, nextInput)
  const threadId = second.rows.get(sessionId).threadId
  assert.deepEqual(second.resumed.map(request => request.threadId), [threadId])

  const [binding, ...firstInstructions] = first.injected
  assert.match(binding.items[0].content[0].text, /persistent Codex thread belongs to a DeepSeek Harness conversation/)
  const developerItems = [...firstInstructions, ...second.injected].map(request => {
    assert.equal(request.threadId, threadId)
    assert.equal(request.items.length, 1)
    assert.equal(request.items[0].role, 'developer')
    return request.items[0].content[0].text
  })
  assert.equal(developerItems.length, 3)
  assert.deepEqual(developerItems.map(text => [initialPolicy, updatedPolicy].map(policy => text.split(policy).length - 1)), [[1, 0], [1, 0], [0, 1]])
  const conversations = [...first.dispatched, ...second.dispatched].map(request => {
    assert.equal(request.threadId, threadId)
    assert.equal(request.serviceTier, 'default')
    return JSON.parse(request.input[0].text).conversation
  })
  assert.deepEqual(conversations, [
    [{ role: 'user', content: user(firstInput).content }],
    [{ role: 'assistant', content: [toolCall] }, { role: 'tool', content: tool(toolOutput).content, toolCallId: 'call-1', isError: false }],
    [{ role: 'user', content: user(nextInput).content }],
  ])
  await second.bridge.close()
})

test('keeps commands scoped to the selected session/route and never forwards goal attachment data', async () => {
  const { bridge, calls } = fixture()
  assert.equal(await bridge.goal({ sessionId: 'host-1', selection: { provider: 'deepseek' }, rawInput: 'private goal' }), undefined)
  const unset = await bridge.goal({ sessionId: 'host-1', selection: normal, rawInput: '' })
  assert.equal(unset.kind, 'success')
  const bad = await bridge.goal({ sessionId: 'host-1', selection: normal, rawInput: 'use attachment', attachments: ['attachment'] })
  assert.match(bad.text, /附件/)
  const active = await bridge.goal({ sessionId: 'host-1', selection: normal, rawInput: 'keep going' })
  assert.match(active.text, /keep going/)
  const empty = await bridge.compact({ sessionId: 'different', selection: normal })
  assert.match(empty.text, /上下文/)
  await bridge.archive({ sessionId: 'different', selection: normal })
  assert.equal(calls.length, 1)
  await bridge.archive({ sessionId: 'host-1', selection: normal })
  assert.equal(calls.at(-1).threadId, calls[0].threadId)
  assert.equal(calls.at(-1).archived, true)
})

test('detects an ambiguous native request and refuses to send it twice after reopening', async () => {
  const { bridge, rows } = fixture()
  const messages = [user('maybe-sent')]
  await assert.rejects(bridge.withTurn({ sessionId: 'host-1', selection: normal, messages }, async turn => {
    await turn.open({})
    await turn.markSent()
    throw Error('synthetic disconnect')
  }), /disconnect/)
  const next = fixture(rows)
  await assert.rejects(sample(next.bridge, normal, messages), /无法确认|状态/)
  assert.equal(next.started.length, 0)
  const delivered = await sample(next.bridge, normal, [...messages, user('deliberate-next')])
  assert.deepEqual(delivered.inputs, ['deliberate-next'])
})

function* nativeReply(text, toolCalls = []) {
  yield { method: 'item/completed', params: { item: { type: 'agentMessage', text: JSON.stringify({ text, toolCalls }) } } }
  yield { method: 'turn/completed', params: { turn: { status: 'completed' } } }
}

function runNative(bridge, messages) {
  return bridge.withTurn({ sessionId: 'host-1', selection: fast, messages }, native =>
    Array.fromAsync(streamCodex({
      model: fast.model, messages: native.messages,
      tools: [{ name: 'read_workspace', parameters: { type: 'object' } }],
    }, { executable: '/nonexistent/codex', modelEntry: { slug: fast.model, service_tiers: [{ id: 'priority' }] }, fast: true, native })))
}

test('a bound Codex turn regenerates malformed tool JSON before handing any calls to Harness', async () => {
  const invalid = '{"path":"before\nafter"}'
  const valid = JSON.stringify({ path: 'before\nafter' })
  let samples = 0
  const { bridge, dispatched } = fixture(new Map(), function* () {
    if (++samples === 1) {
      yield* nativeReply('discarded', [{ name: 'read_workspace', arguments: invalid }])
    } else {
      yield* nativeReply('', [{ name: 'read_workspace', arguments: valid }])
    }
  })
  const events = await runNative(bridge, [user('example request')])
  assert.equal(dispatched.length, 2)
  const retry = JSON.parse(dispatched[1].input[0].text)
  assert.match(retry.toolCallCorrection.reason, /unescaped control character/)
  assert.deepEqual(events.filter(event => event.type === 'tool-call-delta').map(event => event.argumentsDelta), [valid])
  assert.ok(events.every(event => event.type !== 'text-delta'))
  await bridge.close()
})

for (const cause of ['empty reply', 'missing reply', 'confirmed idle interruption']) {
  test(`continues after ${cause} without resending the original native input or yielding discarded work`, async () => {
    let calls = 0
    const { bridge, rows, dispatched } = fixture(new Map(), function* (request) {
      if (++calls === 1) {
        if (cause === 'empty reply') yield* nativeReply('')
        else if (cause === 'missing reply') yield { method: 'turn/completed', params: { turn: { status: 'completed' } } }
        else throw Object.assign(failure('CODEX_TURN_IDLE_INTERRUPTED', 'idle limit'), { threadId: request.threadId, turnId: 'turn-1' })
      } else {
        yield* nativeReply('', [{ name: 'read_workspace', arguments: '{}' }])
      }
    })
    const first = await sample(bridge, fast, [user('previous-batch')])
    const events = await runNative(bridge, [user('previous-batch'), tool('latest-tool-result')])
    assert.equal(events.filter(event => event.type === 'tool-call-delta').length, 1)
    assert.equal(dispatched.length, 2)
    assert.deepEqual(dispatched.map(request => request.threadId), [first.threadId, first.threadId])
    assert.deepEqual(dispatched.map(request => request.serviceTier), ['priority', 'priority'])
    assert.match(dispatched[0].input[0].text, /latest-tool-result/)
    const retry = JSON.parse(dispatched[1].input[0].text)
    assert.deepEqual(retry.conversation, [])
    assert.equal(typeof retry.retryPreviousModelStep, 'string')
    assert.equal(rows.get('host-1').cursor, 'latest-tool-result')
    assert.equal(rows.get('host-1').pending, undefined)
    await bridge.close()
  })
}

test('stops after a single continuation and preserves the exhausted empty-response cause', async () => {
  const { bridge, dispatched } = fixture(new Map(), function* () { yield* nativeReply('') })
  await assert.rejects(runNative(bridge, [user('input')]), { code: 'INVALID_RESPONSE', message: /空回复/ })
  assert.equal(dispatched.length, 2)
  await bridge.close()
})

test('does not start a continuation on a timeout if the original native turn remains unconfirmed', async () => {
  const { bridge, dispatched, rows } = fixture(new Map(), function* () { throw failure('TIMEOUT', 'unknown turn state') })
  await assert.rejects(runNative(bridge, [user('input')]), { code: 'TIMEOUT' })
  assert.equal(dispatched.length, 1)
  assert.equal(rows.get('host-1').pending, 'input')
  await bridge.close()
})

test('a bound model step submits the accepted schema and preserves Harness tool execution ownership', async () => {
  const mutations = []
  const native = {
    threadId: 'bound-native',
    async open(params) { mutations.push(['open', params]) },
    async markSent() { mutations.push(['sent']) },
    async accept() { mutations.push(['accept']) },
    connection: {
      async injectItems(params) { mutations.push(['instruction', params]) },
      async *streamTurn(params) {
        await params.beforeDispatch()
        mutations.push(['turn', params])
        yield { method: 'item/completed', params: { item: { type: 'agentMessage', text: JSON.stringify({ text: 'answer', toolCalls: [{ name: 'read_workspace', arguments: '{}' }] }) } } }
        yield { method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 90, cachedInputTokens: 35, outputTokens: 20, reasoningOutputTokens: 4 } } } }
        yield { method: 'turn/completed', params: { turn: { id: 'native-turn', status: 'completed' } } }
      },
    },
  }
  const rows = await Array.fromAsync(streamCodex({
    model: 'model-a', messages: [user('new-request')],
    tools: [{ name: 'read_workspace', parameters: { type: 'object' } }],
  }, { executable: '/nonexistent/codex', modelEntry: { slug: 'model-a' }, native }))
  assert.equal(mutations.find(entry => entry[0] === 'turn')[1].threadId, 'bound-native')
  assert.equal(mutations.find(entry => entry[0] === 'turn')[1].serviceTier, 'default')
  assert.deepEqual(mutations.map(m => m[0]), ['open', 'instruction', 'sent', 'turn', 'accept'])
  assert.ok(rows.some(row => row.type === 'tool-call-delta' && row.name === 'read_workspace'))
  assert.ok(rows.some(row => row.type === 'usage' && row.usage.cacheReadTokens === 35))
  assert.equal(rows.at(-1).reason.kind, 'tool-calls')
})

test('ticket and chat sessions use two lazy isolated connections, pinned across model and command changes', async () => {
  const rows = new Map()
  const connections = []
  const bridge = createRoutedSessionBridge({
    get: id => rows.get(id),
    save: (id, row) => rows.set(id, row),
    async connect() {
      const lane = {
        requests: [],
        async startThread() { return { threadId: 'thread-' + rows.size } },
        async injectItems() {},
        async getGoal({ threadId }) { this.requests.push(threadId); return {} },
        async allowGoalContinuation({ threadId }) { this.requests.push(threadId) },
        subscribe(fn) { this.emit = fn; return () => { this.emit = undefined } },
        async close() { this.closed = true },
      }
      connections.push(lane)
      return lane
    },
  })
  assert.equal(connections.length, 0)
  const chat = await sample(bridge, normal, [user('one')], 'chat')
  await sample(bridge, fast, [user('two')], 'chat')
  assert.equal(connections.length, 1)
  const task = await sample(bridge, normal, [user('three')], 'ticket-abc')
  await sample(bridge, fast, [user('four')], 'ticket-another')
  assert.equal(connections.length, 2)
  rows.set('ticket-corrupt', rows.get('chat'))
  await assert.rejects(sample(bridge, normal, [user('duplicate')], 'ticket-corrupt'), { code: 'INVALID_CONFIG' })
  const emit = (method, id) => connections[1].emit({ method, params: { threadId: task.threadId, turn: { id } } })
  emit('turn/started', 'current')
  emit('turn/completed', 'older')
  assert.equal(bridge.hasActivity('ticket-abc'), true)
  assert.equal(bridge.hasActivity('chat'), false)
  await bridge.stopActivity('ticket-abc')
  emit('turn/completed', 'current')
  assert.equal(bridge.hasActivity('ticket-abc'), false)
  await bridge.goal({ sessionId: 'chat', selection: normal })
  assert.deepEqual(connections.map(c => c.requests), [[chat.threadId], [task.threadId]])
  await bridge.close()
  assert.equal(connections.every(c => c.closed && !c.emit), true)
})

test('legacy default selections resolve per route on cold /goal and /compact without changing the alias', async () => {
  for (const route of [normal.provider, fast.provider]) {
    const selection = { provider: route, model: 'default' }
    const options = { resolveDefault: async provider => provider + '-recommended', resolveSelection: () => selection }
    const rows = new Map()
    const first = fixture(rows, undefined, options)
    await first.bridge.goal({ sessionId: 'old', selection, rawInput: 'fixture' })
    assert.equal(first.started[0].model, route + '-recommended')
    await first.bridge.close()
    rows.get('old').hasContext = true
    const second = fixture(rows, undefined, options)
    await second.bridge.compact({ sessionId: 'old', selection })
    assert.equal(second.resumed[0].model, route + '-recommended')
    assert.equal(selection.model, 'default')
    await second.bridge.close()
  }
})

test('a model change during alias lookup prevents stale goal creation', async () => {
  const selection = { provider: normal.provider, model: 'default' }
  let current = selection
  const m = fixture(new Map(), undefined, { resolveSelection: () => current,
    resolveDefault: async () => { current = fast; return normal.model } })
  await assert.rejects(m.bridge.goal({ sessionId: 'old', selection, rawInput: 'fixture' }), { code: 'INVALID_REQUEST' })
  assert.equal(m.started.length, 0)
  await m.bridge.close()
})

test('cancelling a queued caller returns before its predecessor without letting a third write overtake', {timeout:3000}, async () => {
  const {bridge} = fixture()
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), controller=new AbortController()
  const request={sessionId:'ticket-queue',selection:normal,messages:[user('one')]}
  const order=[]
  const running=bridge.withTurn(request,async()=>{ entered.resolve(); await release.promise; order.push('first') })
  await entered.promise
  const waiting=bridge.withTurn({...request,signal:controller.signal},async()=>order.push('cancelled'))
  const third=bridge.withTurn(request,async()=>order.push('last'))
  controller.abort()
  try {
    await assert.rejects(waiting,{name:'AbortError'})
    assert.deepEqual(order,[])
  } finally { release.resolve() }
  await Promise.all([running,third])
  await bridge.close()
  assert.deepEqual(order,['first','last'])
})
