import { codex } from './core.mjs'
import { isCodexSelection as isCodex } from './session-bridge.mjs'
const compactId = '@deepseek-ai/dsh-command-compact'
const goalId = '@deepseek-ai/dsh-command-goal'
const commandOrigin = '@local/dsh-plugin-codex-cli'
const slash = (name, stage, args = {}) => codex('session', { op: 'slash', name, stage, ...args })

function payloadOf({ agent, rawInput, attachments, signal }, selection) {
  return { sessionId: agent.session.id, selection, rawInput, attachments, signal }
}

async function runCodex(name, operation, invocation, selection) {
  const problem = slash(name, 'validate', { input: invocation.rawInput, provider: selection?.provider })
  if (problem) return problem
  try {
    return await operation?.(payloadOf(invocation, selection)) ?? slash(name, 'unavailable')
  } catch {
    invocation.signal.throwIfAborted()
    return slash(name, 'failed')
  }
}

function wrapNative(definition, operation) {
  const name = definition.name
  return {
    ...definition,
    handler(invocation) {
      const selection = invocation.agent.model.current()
      if (!isCodex(selection)) return definition.handler(invocation)
      return runCodex(name, operation, invocation, selection)
    },
  }
}

function installAgentCommands(scope, operations) {
  const mounted = new Map()

  function refresh(agent) {
    const entry = mounted.get(agent)
    if (!entry) return
    // Preserve the native definition IDs so the stock picker keeps its labels,
    // argument handling and attachments for the same two command names.
    for (const [name, id] of [['goal', goalId], ['compact', compactId]]) {
      if (entry.native.has(name)) continue
      const definition = scope.commands.find(agent, name)
      if (definition?.definitionId === id) {
        entry.native.set(name, entry.commands.register(wrapNative(definition, operations[name])))
      }
    }
    if (!isCodex(agent.model.current())) {
      entry.status?.()
      entry.status = undefined
      return
    }
    if (entry.status || scope.commands.find(agent, 'status')) return
    entry.status = entry.commands.register({
      name: 'status', definitionId: `${commandOrigin}/status`, description: '查看 Codex 会话 ID、上下文用量和速率限制',
      handler(invocation) {
        const selection = invocation.agent.model.current()
        return runCodex('status', operations.status, invocation, selection)
      },
    })
  }

  function mount(agent) {
    if (mounted.has(agent)) return
    const commands = agent.ctx.get('commands')
    if (!commands || !agent.model) return
    mounted.set(agent, { commands, native: new Map(), status: undefined })
    refresh(agent)
  }

  function unmount(agent) {
    const entry = mounted.get(agent)
    if (!entry) return
    mounted.delete(agent)
    entry.status?.()
    for (const dispose of entry.native.values()) dispose()
  }

  const refreshAll = () => {
    for (const agent of mounted.keys()) refresh(agent)
  }
  scope.on('agent/created', ({ agent }) => mount(agent))
  scope.on('agent/disposed', ({ agent }) => unmount(agent))
  scope.on('session/event', (session, event) => {
    if (event.type === 'model/selection' || event.type === 'request/header') {
      const agent = scope.agents.get?.(session.id) ?? scope.agents.list().find(item => item.session === session)
      if (agent) queueMicrotask(() => refresh(agent))
    }
  })
  // Native definitions may be ready after this plugin. Do not refresh inside
  // the registry notification while our own definition is still registering.
  scope.on('commands/change', () => queueMicrotask(refreshAll))
  scope.on('settings/document-updated', () => queueMicrotask(refreshAll))
  for (const agent of scope.agents.list()) mount(agent)
  scope.effect(() => () => {
    for (const agent of mounted.keys()) unmount(agent)
  })
}

function installArchive(scope, operation) {
  scope.commands.register({
    name: 'archive', definitionId: `${commandOrigin}/archive`, description: '归档当前会话',
    async handler(invocation) {
      const problem = slash('archive', 'validate', { input: invocation.rawInput })
      if (problem) return problem
      const selection = invocation.agent.model.current()
      const payload = payloadOf(invocation, selection)
      invocation.signal.throwIfAborted()
      try {
        // Native workspace policy refuses an active session. Never pass the
        // separate stopActivity option from a slash command.
        await scope.workspaceRegistry.archiveSession(payload.sessionId)
      } catch (error) {
        return slash('archive', 'failed', { error: error?.name })
      }
      if (isCodex(selection) && operation) {
        try {
          const result = await operation({ ...payload, signal: undefined })
          if (result?.kind !== 'error') return slash('archive', 'complete')
        } catch {
          // Harness has committed. Report the partial outcome without echoing
          // an external account or service error into the transcript.
        }
        return slash('archive', 'partial')
      }
      return slash('archive', 'complete')
    },
  })
}

/** Install into the optional desktop Host services without replacing any global native command. */
export function installSlashHost(ctx, operations = {}) {
  ctx.inject?.(['commands', 'agents'], scope => installAgentCommands(scope, operations))
  ctx.inject?.(['commands', 'workspaceRegistry'], scope => installArchive(scope, operations.archive))
}
