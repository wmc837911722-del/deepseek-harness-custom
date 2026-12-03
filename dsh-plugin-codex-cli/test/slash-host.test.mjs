import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installSlashHost } from '../slash-host.mjs'

const stockGoal = { name: 'goal', definitionId: '@deepseek-ai/dsh-command-goal', description: 'Native goal',
  input: { hint: '[objective]', attachments: true } }
const stockCompact = { name: 'compact', definitionId: '@deepseek-ai/dsh-command-compact', description: 'Native compact' }
const fast = { provider: 'codex-cli-fast', model: 'codex-model', reasoningEffort: 'high' }
const deepseek = { provider: 'deepseek-official', model: 'deepseek-model' }

function fixture(operations = {}, options = {}) {
  const listeners = new Map()
  const cleanups = []
  const calls = []
  const agents = []
  const globals = new Map([stockGoal, stockCompact].map(definition => [definition.name, {
    ...definition,
    handler(invocation) {
      calls.push(['native-' + definition.name, invocation])
      return { kind: 'success', text: definition.description }
    },
  }]))
  const registration = layer => ({ register(definition) {
    assert.ok(!layer.has(definition.name), `duplicate ${definition.name}`)
    layer.set(definition.name, definition)
    return () => layer.delete(definition.name)
  } })
  const scoped = new WeakMap()
  const commands = { ...registration(globals), find: (agent, name) => scoped.get(agent)?.get(name) ?? globals.get(name) }
  const ctx = {
    commands,
    agents: { list: () => [...agents] },
    workspaceRegistry: { async archiveSession(sessionId, options) {
      calls.push(['native-archive', sessionId, options])
      if (fixtureError) throw fixtureError
    } },
    inject(names, run) { if (names.every(name => this[name])) run(this) },
    on(event, listener) {
      const handlers = listeners.get(event) ?? []
      listeners.set(event, handlers)
      handlers.push(listener)
    },
    effect(setup) { cleanups.push(setup()) },
  }
  let fixtureError
  const emit = (event, ...args) => listeners.get(event)?.forEach(handler => handler(...args))
  function addAgent(id, selected) {
    const layer = new Map()
    const agent = {
      session: { id }, selection: selected,
      model: { current: () => agent.selection },
      ctx: { get: name => name === 'commands' ? registration(layer) : undefined },
    }
    scoped.set(agent, layer)
    agents.push(agent)
    emit('agent/created', { agent })
    return agent
  }
  if (!options.noExisting) addAgent('existing', deepseek)
  installSlashHost(ctx, Object.fromEntries(Object.entries(operations).map(([name, run]) => [name, payload => {
    calls.push(['codex-' + name, payload])
    return run(payload)
  }])))
  function invocation(agent, rawInput = '', attachments = []) {
    return { commandId: 'opaque-command', agent, rawInput, attachments, signal: new AbortController().signal }
  }
  return { calls, addAgent, emit, find: commands.find, invocation, existing: agents[0],
    async call(name, agent, rawInput, attachments) { return commands.find(agent, name).handler(invocation(agent, rawInput, attachments)) },
    setArchiveError(error) { fixtureError = error }, dispose() { cleanups.forEach(cleanup => cleanup?.()) } }
}

test('goal and compact keep the native definitions and invoke stock handlers on non-Codex', async () => {
  const f = fixture({ goal: () => assert.fail('wrong provider'), compact: () => assert.fail('wrong provider') })
  const agent = f.existing
  const source = f.invocation(agent, 'existing native goal', [{ fixture: 'attachment' }])
  assert.deepEqual(f.find(agent, 'goal').input, stockGoal.input)
  assert.equal(f.find(agent, 'goal').definitionId, stockGoal.definitionId)
  assert.equal(f.find(agent, 'compact').definitionId, stockCompact.definitionId)
  assert.deepEqual(await f.find(agent, 'goal').handler(source), { kind: 'success', text: 'Native goal' })
  assert.equal(f.calls[0][1], source)
  assert.equal((await f.call('compact', agent)).text, 'Native compact')
})

test('the same goal and compact commands route to the current Codex session at invocation', async () => {
  const f = fixture({ goal: ({ rawInput }) => {
    if (rawInput === 'unsupported') return undefined
    if (rawInput === 'provider-error') throw new Error('private service detail')
    return { kind: 'success', text: 'Codex goal' }
  }, compact: () => undefined })
  const agent = f.addAgent('new', deepseek)
  const command = f.find(agent, 'goal')
  agent.selection = fast
  const inv = f.invocation(agent, 'pause')
  assert.equal((await command.handler(inv)).text, 'Codex goal')
  assert.deepEqual(f.calls[0], ['codex-goal', { sessionId: 'new', selection: fast, rawInput: 'pause', attachments: [], signal: inv.signal }])
  assert.equal((await f.call('compact', agent)).text, '当前没有可压缩的 Codex 对话记录。')
  assert.equal((await f.call('compact', agent, 'extra')).text, '「/压缩」无需参数。')
  assert.deepEqual(f.calls.map(([name]) => name), ['codex-goal', 'codex-compact'])
  assert.equal((await f.call('goal', agent, 'unsupported')).text, '当前会话暂时无法使用 Codex 目标。')
  assert.equal((await f.call('goal', agent, 'provider-error')).text, 'Codex「/目标」命令未能完成。')
  agent.selection = deepseek
  assert.equal((await command.handler(inv)).text, 'Native goal')
})

test('Codex status is only listed for Codex and an old status handler cannot run after a provider switch', async () => {
  const f = fixture({ status: () => ({ kind: 'success', text: 'Codex status' }) })
  const agent = f.existing
  assert.equal(f.find(agent, 'status'), undefined)
  agent.selection = fast
  f.emit('session/event', agent.session, { type: 'model/selection' })
  await Promise.resolve()
  const status = f.find(agent, 'status')
  assert.equal((await status.handler(f.invocation(agent))).text, 'Codex status')
  assert.equal((await status.handler(f.invocation(agent, 'extra'))).text, '「/状态」无需参数。')
  const providerCalls = f.calls.length
  agent.selection = deepseek
  assert.equal((await status.handler(f.invocation(agent))).text, '当前会话已切换到非 Codex 模型。')
  assert.equal(f.calls.length, providerCalls)
  f.emit('session/event', agent.session, { type: 'model/selection' })
  await Promise.resolve()
  assert.equal(f.find(agent, 'status'), undefined)
})

test('archive never stops active work or touches Codex before the exact Harness session is archived', async () => {
  const f = fixture({ archive: async () => ({ kind: 'success', text: 'Codex archived' }) })
  const agent = f.addAgent('archive-me', fast)
  const error = Object.assign(new Error('busy'), { name: 'WorkspaceActiveSessionError' })
  f.setArchiveError(error)
  assert.equal((await f.call('archive', agent)).text, '当前会话仍在执行任务。请等任务结束后再归档。')
  assert.deepEqual(f.calls, [['native-archive', 'archive-me', undefined]])
  f.setArchiveError(undefined)
  assert.equal((await f.call('archive', agent)).text, '当前 Harness 会话已归档。')
  assert.deepEqual(f.calls.map(([name]) => name), ['native-archive', 'native-archive', 'codex-archive'])
  assert.equal(f.calls[2][1].sessionId, 'archive-me')
  assert.equal(f.calls[2][1].selection.provider, 'codex-cli-fast')
  assert.equal((await f.call('archive', agent, 'other-session')).text, '「/归档」无需参数。')
  assert.equal(f.calls.length, 3)
})

test('archive reports an optional Codex failure separately and never sends a DeepSeek archive to Codex', async () => {
  const f = fixture({ archive: () => ({ kind: 'error', text: 'private service detail' }) })
  assert.equal((await f.call('archive', f.existing)).kind, 'success')
  const agent = f.addAgent('codex-session', fast)
  const result = await f.call('archive', agent)
  assert.equal(result.text, 'Harness 会话已归档。关联的 Codex 会话归档失败。')
  assert.doesNotMatch(result.text, /private service detail/)
})

test('disposed agents and plugin cleanup release scoped registrations', () => {
  const f = fixture({ status: () => undefined })
  const agent = f.addAgent('remove-me', fast)
  assert.ok(f.find(agent, 'status'))
  f.emit('agent/disposed', { agent })
  assert.equal(f.find(agent, 'status'), undefined)
  const another = f.addAgent('scope-live', fast)
  f.dispose()
  assert.equal(f.find(another, 'status'), undefined)
})
