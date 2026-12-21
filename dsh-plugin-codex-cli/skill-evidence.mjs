import { codex } from './core.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

const nativeSkillPlugin = '@deepseek-ai/dsh-tool-skill'

export function installSkillEvidence(ctx) {
  if (typeof ctx.on !== 'function') return
  const active = new AsyncLocalStorage()
  const observed = new WeakMap()
  // Prove that the actual native loader read this definition during this
  // execution. A lookalike or same-name tool result cannot supply that proof.
  ctx.on('internal/get', (caller, property, _error, next) => {
    const registry = next()
    if (property !== 'skills' || caller?.fiber?.entry?.options?.name !== nativeSkillPlugin ||
        typeof registry?.get !== 'function') return registry
    return new Proxy(registry, {
      get(target, key) {
        if (key === 'get') return async (name, options) => {
          const execution = active.getStore()
          const definition = await target.get(name, options)
          if (execution && options?.scope === execution.agent && name === execution.arguments?.name &&
              definition?.name === name) observed.set(execution, definition)
          return definition
        }
        const member = Reflect.get(target, key, target)
        return typeof member === 'function' && key !== 'constructor' ? member.bind(target) : member
      },
    })
  })
  ctx.on('tools/execute', (exec, next) =>
    exec.name === 'skill' && exec.agent ? active.run(exec, next) : next())
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const definition = observed.get(exec)
    observed.delete(exec)
    if (!definition || exec.signal?.aborted) return decision
    try {
      const { name, provider, content, resourceBase } = definition
      const skills = ctx.get?.('botSkillCatalog')?.namesFor(exec.agent.session?.id)
      const value = result.value
      const context = codex('skillEvidence', {
        name, assigned: !!skills?.has(name), isError: result.isError, kind: decision.kind,
        // Object identity and property presence are lost when crossing a JSON boundary.
        sameName: value?.name === name, sameProvider: value?.provider === provider, sameContent: value?.content === content,
        sameBase: JSON.stringify(value?.resourceBase) === JSON.stringify(resourceBase),
        modified: Object.hasOwn(decision, 'content') || Object.hasOwn(decision, 'value'),
        blocks: result.content?.map(block => block.type),
        contexts: [...(result.additionalContexts ?? []), ...(decision.additionalContexts ?? [])]
          .map(({ role, source }) => ({ role, source: { kind: source?.kind, form: source?.form, name: source?.name } })),
      })
      if (!context) return decision
      const tool = exec.toolSet
        ? exec.toolSet.view(exec.agent).get('skill')
        : ctx.get?.('tools')?.get('skill', exec.agent)
      if (!tool) return decision
      const [original] = tool.output.render(exec.arguments, value)
      if (!original || original.type !== 'text' || !original.text || original.text !== result.content[0].text) return decision
      return {
        ...decision,
        additionalContexts: [
          ...(decision.additionalContexts ?? []),
          {
            id: randomUUID(),
            ...context,
            content: [original],
          },
        ],
      }
    } catch {
      // Failure to prove a result's origin must not change native tool behavior.
      return decision
    }
  })
}
