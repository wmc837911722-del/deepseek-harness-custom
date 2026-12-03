import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionBridge } from '../session-bridge.mjs'

const normal = { provider: 'codex-cli', model: 'model-a', reasoningEffort: 'high' }
const fast = { ...normal, provider: 'codex-cli-fast' }
const user = id => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
const assistant = id => ({ id, role: 'assistant', content: [{ type: 'text', text: id }] })
const tool = id => ({ id, role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: id }] })

function fixture(rows = new Map()) {
  const started = [], resumed = [], calls = []
  const connection = {
    async startThread(request) { started.push(request); return { threadId: `fixture-${rows.size + 1}` } },
    async resumeThread(request) { resumed.push(request); return { threadId: request.threadId } },
    async injectItems() {},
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
  const bridge = createSessionBridge({ connect: async () => connection, get, save })
  return { bridge, rows, started, resumed, calls }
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

test('a bound model step submits the accepted schema and preserves Harness tool execution ownership', async () => {
  const { streamCodex } = await import('../transport.mjs')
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
