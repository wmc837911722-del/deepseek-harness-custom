import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installSkillEvidence } from '../skill-evidence.mjs'

function fixture() {
  const handlers = new Map()
  const assigned = new Set(['review-skill'])
  const agent = { session: { id: 'review' } }
  const tool = {
    name: 'skill',
    output: {
      render: (_args, value) => [{ type: 'text', text: 'Loaded policy: ' + value.content }],
    },
  }
  const tools = {
    get() { return tool },
  }
  const value = { name: 'review-skill', provider: 'fixture-native', content: 'Do the required checks.' }
  const registry = {
    async get(name) { return name === value.name ? value : undefined },
  }
  const ctx = {
    on: (event, callback) => handlers.set(event, callback),
    get: name => name === 'tools' ? tools
      : name === 'botSkillCatalog' ? { namesFor: sid => sid === agent.session.id ? assigned : undefined }
      : undefined,
  }
  installSkillEvidence(ctx)
  const caller = { fiber: { entry: { options: { name: '@deepseek-ai/dsh-tool-skill' } } } }
  const native = handlers.get('internal/get')(caller, 'skills', null, () => registry)
  const unrelated = handlers.get('internal/get')({ fiber: {} }, 'skills', null, () => registry)
  assert.equal(unrelated, registry)
  const exec = {
    name: 'skill',
    agent,
    arguments: { name: 'review-skill' },
    toolSet: { view: scope => scope === agent ? new Map([['skill', tool]]) : new Map() },
  }
  const result = { isError: false, value, content: tool.output.render(exec.arguments, value) }
  const during = (run, resolver = native, scope = run.agent, name = run.arguments?.name) =>
    handlers.get('tools/execute')(run, async () => resolver.get(name, { scope }))
  const complete = (run, response, decision) => handlers.get('tools/post-execute')(run, response, async () => decision)
  const after = async (run = exec, response = result, decision = { kind: 'accept' }) => {
    await during(run)
    return complete(run, response, decision)
  }
  return { assigned, native, unrelated, exec, result, after, during, complete }
}

test('a successful assigned native skill attaches one typed context to its accepted result', async () => {
  const { exec, result, after } = fixture()
  const previous = { id: 'previous', role: 'user', source: { kind: 'runtime-context', form: 'snapshot' } }
  const decision = await after(exec, result, { kind: 'accept', additionalContexts: [previous] })
  assert.equal(decision.additionalContexts[0], previous)
  const [{ role, source, content, id }] = decision.additionalContexts.slice(1)
  assert.equal(role, 'user')
  assert.ok(id)
  assert.deepEqual(source, { kind: 'skill-invocation', form: 'instructions', name: 'review-skill' })
  assert.deepEqual(content, result.content)
  assert.equal((await after(exec, { ...result, additionalContexts: decision.additionalContexts })).additionalContexts, undefined)
  assert.deepEqual(await after(exec, result, decision), decision)
})

test('lookalike, failed, stale, blocked and changed tool results cannot acquire instruction provenance', async () => {
  const { assigned, native, unrelated, exec, result, after, during, complete } = fixture()
  const redacted = { kind: 'accept', content: [{ type: 'text', text: 'Redacted by policy.' }] }
  const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'Denied by policy.' }] }
  for (const [resolver, scope, name] of [[unrelated, exec.agent], [native, {}], [native, exec.agent, 'other']]) {
    await during(exec, resolver, scope, name)
    assert.deepEqual(await complete(exec, result, { kind: 'accept' }), { kind: 'accept' })
  }
  for (const [run, response] of [
    [{ ...exec, agent: { session: { id: 'other' } } }, result],
    [{ ...exec, name: 'mcp__fixture__skill' }, result],
    [{ ...exec, signal: AbortSignal.abort() }, result],
    [exec, { ...result, isError: true }],
    [exec, { ...result, value: { ...result.value, name: 'another-skill' } }],
    [exec, { ...result, value: { ...result.value, content: 'Changed body' } }],
    [exec, { ...result, content: redacted.content }],
  ]) assert.deepEqual(await after(run, response), { kind: 'accept' })
  assert.equal(await after(exec, result, redacted), redacted)
  assert.equal(await after(exec, result, blocked), blocked)
  assigned.clear()
  assert.deepEqual(await after(), { kind: 'accept' })
})

test('overlapping calls cannot reuse another execution’s native lookup', async () => {
  const { native, unrelated, exec, result, during, complete } = fixture()
  const other = { ...exec }
  const decision = { kind: 'accept' }
  await Promise.all([during(exec, native), during(other, unrelated)])
  assert.deepEqual(await complete(other, result, decision), decision)
  assert.equal((await complete(exec, result, decision)).additionalContexts.length, 1)
  // A replayed result is not an invocation and may not promote itself.
  assert.deepEqual(await complete(exec, result, decision), decision)
})

test('JSON-equivalent values cannot substitute for the exact native provider object', async () => {
  const { exec, result, after } = fixture()
  const impostor = { ...result, value: { ...result.value, provider: { toJSON: () => result.value.provider } } }
  assert.deepEqual(await after(exec, impostor), { kind: 'accept' })
})
