const compactId = '@deepseek-ai/dsh-command-compact'
const goalId = '@deepseek-ai/dsh-command-goal'
const commandOrigin = '@local/dsh-plugin-codex-cli'
const commandTitles = { compact: '压缩', goal: '目标', status: '状态' }
const codexUnavailable = {
  compact: { kind: 'success', text: '当前没有可压缩的 Codex 对话记录。' },
  goal: { kind: 'error', text: '当前会话暂时无法使用 Codex 目标。' },
  status: { kind: 'error', text: '当前会话暂时无法读取 Codex 状态。' },
}

function isCodex(selection) {
  return selection?.provider === 'codex-cli' || selection?.provider === 'codex-cli-fast'
}

function payloadOf({ agent, rawInput, attachments, signal }, selection) {
  return { sessionId: agent.session.id, selection, rawInput, attachments, signal }
}

async function runCodex(name, operation, invocation, selection) {
  try {
    return await operation?.(payloadOf(invocation, selection)) ?? codexUnavailable[name]
  } catch {
    invocation.signal.throwIfAborted()
    return { kind: 'error', text: `Codex「/${commandTitles[name]}」命令未能完成。` }
  }
}

function wrapNative(definition, operation) {
  const name = definition.name
  return {
    ...definition,
    handler(invocation) {
      const selection = invocation.agent.model.current()
      if (!isCodex(selection)) return definition.handler(invocation)
      if (name === 'compact' && invocation.rawInput.trim()) return { kind: 'error', text: '「/压缩」无需参数。' }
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
        if (!isCodex(selection)) return { kind: 'error', text: '当前会话已切换到非 Codex 模型。' }
        if (invocation.rawInput.trim()) return { kind: 'error', text: '「/状态」无需参数。' }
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
      if (invocation.rawInput.trim()) return { kind: 'error', text: '「/归档」无需参数。' }
      const selection = invocation.agent.model.current()
      const payload = payloadOf(invocation, selection)
      invocation.signal.throwIfAborted()
      try {
        // Native workspace policy refuses an active session. Never pass the
        // separate stopActivity option from a slash command.
        await scope.workspaceRegistry.archiveSession(payload.sessionId)
      } catch (error) {
        const text = error?.name === 'WorkspaceActiveSessionError'
          ? '当前会话仍在执行任务。请等任务结束后再归档。'
          : '无法归档当前 Harness 会话。'
        return { kind: 'error', text }
      }
      if (isCodex(selection) && operation) {
        try {
          const result = await operation({ ...payload, signal: undefined })
          if (result?.kind !== 'error') return { kind: 'success', text: '当前 Harness 会话已归档。' }
        } catch {
          // Harness has committed. Report the partial outcome without echoing
          // an external account or service error into the transcript.
        }
        return { kind: 'error', text: 'Harness 会话已归档。关联的 Codex 会话归档失败。' }
      }
      return { kind: 'success', text: '当前 Harness 会话已归档。' }
    },
  })
}

/** Install into the optional desktop Host services without replacing any global native command. */
export function installSlashHost(ctx, operations = {}) {
  ctx.inject?.(['commands', 'agents'], scope => installAgentCommands(scope, operations))
  ctx.inject?.(['commands', 'workspaceRegistry'], scope => installArchive(scope, operations.archive))
}
