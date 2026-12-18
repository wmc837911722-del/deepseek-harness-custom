import { createHash } from 'node:crypto'
import { failure } from './transport.mjs'

const codexProvider = 'codex-cli'
const codexFastProvider = 'codex-cli-fast'
const language = {
  active: '进行中', paused: '已暂停', complete: '已完成', blocked: '受阻',
  usageLimited: '达到用量限制', budgetLimited: '达到目标预算',
}
const note = text => ({ kind: 'success', text })
const invalid = text => ({ kind: 'error', text })

export function isCodexSelection(selection) {
  return selection?.provider === codexProvider || selection?.provider === codexFastProvider
}

function fingerprint(message) {
  const id = message?.id
  return typeof id === 'string' && id ? id : createHash('sha256').update(JSON.stringify(message)).digest('hex')
}

function taskStart(message) {
  const kind = message.source?.kind
  return message.role === 'user' && (!kind || kind === 'user' || kind === 'schedule' || kind === 'retry' ||
    (kind === 'agent-message' && !/^bots:(?:shown|receipt|followup):/.test(message.id ?? '')))
}

function newInputs(messages, cursor, eligible, floor = 0) {
  const seen = cursor === undefined ? -1 : messages.findLastIndex(message => fingerprint(message) === cursor)
  // A replaced or compacted Harness surface cannot serve as an old Codex
  // transcript. Codex keeps its own history and receives only the live task.
  let start = seen + 1
  if (seen < 0) {
    start = messages.findLastIndex(taskStart)
    for (let index = start - 1; index >= floor; index--) {
      const prior = messages[index]
      if (prior.role === 'assistant' || prior.role === 'tool' || (taskStart(prior) && eligible && !eligible.has(prior.id))) break
      if (taskStart(prior)) start = index
    }
  }
  if (start < 0) return []
  return messages.slice(start).filter(message => message.role !== 'assistant' || message.content.some(block => block.type === 'tool-call'))
}

function visibleGoal(goal) {
  if (!goal) return note('当前 Codex 会话还没有目标。输入 /goal 加目标内容即可设置。')
  const details = [language[goal.status] ?? goal.status]
  if (Number.isSafeInteger(goal.tokensUsed) && goal.tokenBudget) details.push(`${goal.tokensUsed} / ${goal.tokenBudget} tokens`)
  return note(`Codex 目标 ${details.filter(Boolean).join(' · ')}\n${goal.objective}`)
}

function modelParams(selection) {
  // Foreground requests carry the selected tier. Native idle continuations
  // must not inherit a priority tier from an earlier Fast request.
  return { model: selection.model, serviceTier: 'default' }
}

export function createSessionBridge({ connect, get: load, save, resolveSelection, resolveDefault, goalInstructions, threadOwners = new Map() }) {
  // All lanes share this index. A duplicate stored binding must never attach
  // a native thread to a second Harness session, even on another process.
  function claim(sessionId, threadId) {
    if (threadOwners.has(threadId) && threadOwners.get(threadId) !== sessionId) {
      throw failure('INVALID_CONFIG', '同一个 Codex 线程不能绑定到多个 Harness 会话。')
    }
    threadOwners.set(threadId, sessionId)
  }

  async function get(sessionId) {
    const row = await load(sessionId)
    if (row) claim(sessionId, row.threadId)
    return row
  }

  const locks = new Map()
  const attached = new Map()
  const owners = new Map()
  const activity = new Map()
  const disabledFor = new Set()
  let live, connecting, unsubscribe
  let closed = false

  async function server() {
    if (closed) throw failure('INVALID_CONFIG', 'Codex 会话服务已停止。')
    if (live && !live.closed) return live
    connecting ??= Promise.resolve().then(async () => {
      if (live) {
        unsubscribe?.()
        await live.close()
        live = undefined
        attached.clear()
        owners.clear()
        activity.clear()
      }
      return connect()
    }).then(connection => {
      live = connection
      unsubscribe = connection.subscribe?.(({ method, params, background }) => {
        if (!params?.threadId || !['thread/tokenUsage/updated', 'turn/started', 'turn/completed', 'item/completed'].includes(method)) return
        const row = activity.get(params.threadId) ?? {}
        if (method === 'thread/tokenUsage/updated') {
          row.usage = params.tokenUsage
          const owner = background && owners.get(params.threadId)
          const inputTokens = params.tokenUsage?.last?.inputTokens
          const size = params.tokenUsage?.modelContextWindow
          if (owner && Number.isSafeInteger(inputTokens) && inputTokens > 0) {
            void serialized(owner, undefined, async () => {
              const binding = await get(owner)
              if (binding?.threadId === params.threadId && !binding.archived) {
                await save(owner, { ...binding, hasContext: true, contextUsage: { inputTokens, size } })
              }
            }).catch(() => {})
          }
        }
        if (method === 'turn/started') row.activeTurn = params.turn?.id
        if (method === 'turn/completed' && row.activeTurn === params.turn?.id) delete row.activeTurn
        if (method === 'item/completed' && background && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
          row.latest = params.item.text.slice(-3000)
        }
        activity.set(params.threadId, row)
      })
      return connection
    }).finally(() => { connecting = undefined })
    return connecting
  }

  function serialized(id, signal, task) {
    const run = (locks.get(id) ?? Promise.resolve()).then(async () => {
      signal?.throwIfAborted()
      if (closed) throw failure('INVALID_CONFIG', 'Codex 会话服务已停止。')
      // Keep the connection until every draft in this logical operation settles.
      let release
      const acquire = async () => {
        const connection = await server()
        release = connection.retain?.()
        return connection
      }
      try { return await task(acquire) } finally { release?.() }
    })
    const next = run.catch(() => {})
    locks.set(id, next)
    void next.then(() => { if (locks.get(id) === next) locks.delete(id) })
    return run
  }

  function stillCodex(sessionId, expected) {
    if (!isCodexSelection(expected)) return false
    if (!resolveSelection) return true
    const selected = resolveSelection(sessionId)
    return isCodexSelection(selected) && selected.provider === expected.provider && selected.model === expected.model
  }

  function assertIdentity(connection, row) {
    if (row && row.identity !== connection.identity) {
      throw failure('INVALID_CONFIG', '当前 Codex 登录与该会话绑定的账号不同。')
    }
  }

  async function binding(connection, sessionId, selection, existing, instructions, signal, create) {
    assertIdentity(connection, existing)
    const params = { ...modelParams(selection), ...instructions, signal }
    if (params.model === 'default') {
      params.model = await resolveDefault?.(selection.provider, signal)
      if (!params.model || params.model === 'default') throw failure('UNKNOWN_MODEL', 'Codex 推荐型号暂不可用。')
      if (!stillCodex(sessionId, selection)) throw failure('INVALID_REQUEST', '当前会话已切换模型，请重新执行命令。')
    }
    if (!existing) {
      if (!create) return undefined
      const { threadId } = await connection.startThread(params)
      if (typeof threadId !== 'string' || !threadId) throw failure('INVALID_RESPONSE', 'Codex 未返回会话 ID。')
      claim(sessionId, threadId)
      // The native server does not persist an empty thread on start alone.
      await connection.injectItems({ threadId, signal, items: [{ type: 'message', role: 'developer',
        content: [{ type: 'input_text', text: 'This persistent Codex thread belongs to a DeepSeek Harness conversation.' }] }] })
      const row = { threadId, identity: connection.identity }
      await save(sessionId, row)
      attached.set(sessionId, threadId)
      owners.set(threadId, sessionId)
      return row
    }
    if (existing.archived) {
      await connection.unarchiveThread({ threadId: existing.threadId, signal })
      existing = { ...existing, archived: false }
      await save(sessionId, existing)
    }
    if (attached.get(sessionId) !== existing.threadId) {
      const { threadId } = await connection.resumeThread({ ...params, threadId: existing.threadId })
      if (threadId !== existing.threadId) throw failure('INVALID_RESPONSE', 'Codex 返回了不同的会话。')
      attached.set(sessionId, threadId)
      owners.set(threadId, sessionId)
    }
    return existing
  }

  async function withTurn({ sessionId, selection, messages, eligible, signal }, run) {
    return serialized(sessionId, signal, async acquire => {
      const starting = await get(sessionId)
      const connection = await acquire()
      assertIdentity(connection, starting)
      const seen = starting?.pending
      let boundary = starting?.cursor
      let floor = 0
      if (seen) {
        const at = messages.findLastIndex(message => fingerprint(message) === seen)
        if (at >= messages.findLastIndex(taskStart)) {
          throw failure('INVALID_RESPONSE', '上一次 Codex 请求的提交状态无法确认。请发送一条新消息再继续。')
        }
        // A deliberate later user message starts a fresh batch. Never replay
        // either the ambiguous request or corrections from the earlier batch.
        boundary = undefined
        floor = at + 1
      }
      const visible = newInputs(messages, boundary, eligible, floor)
      if (!visible.length) throw failure('INVALID_REQUEST', '没有可发送给 Codex 的新消息。')
      const cursor = fingerprint(visible.at(-1))
      // Harness replaces its active system prompt in the transcript prefix.
      // Project it from the full snapshot, independently of the native input cursor.
      const instructions = messages.filter(message => message.role === 'system')
      let row = starting
      return run({
        connection,
        get threadId() { return row?.threadId },
        messages: [...instructions, ...visible.filter(message => message.role !== 'system')],
        inputFingerprint: cursor,
        async open(instructions) {
          row = await binding(connection, sessionId, selection, row, instructions, signal, true)
        },
        async markSent() {
          row = { ...row, pending: cursor }
          await save(sessionId, row)
        },
        async accept(contextUsage) {
          row = { ...row, cursor, pending: undefined, hasContext: true, contextUsage: contextUsage ?? row.contextUsage }
          await save(sessionId, row)
        },
      })
    })
  }

  async function goal({ sessionId, selection, rawInput = '', attachments = [], signal }) {
    if (!isCodexSelection(selection)) return
    if (attachments?.length) return invalid('Codex 目标支持纯文本。请先移除目标命令中的附件。')
    const input = rawInput.trim()
    const [verb] = input.split(/\s+/, 1)
    return serialized(sessionId, signal, async acquire => {
      if (!stillCodex(sessionId, selection)) return invalid('当前会话已切换模型，请重新执行命令。')
      const existing = await get(sessionId)
      const creates = input && !['pause', 'resume', 'clear', 'edit', 'budget', 'status'].includes(verb)
      if (!existing && !creates) return visibleGoal(null)
      const connection = await acquire()
      assertIdentity(connection, existing)
      let row = existing
      if (creates || verb === 'resume') row = await binding(connection, sessionId, selection, existing, { baseInstructions: goalInstructions }, signal, true)
      const request = { threadId: row.threadId, signal }
      if (verb === 'clear' && input === verb) {
        await connection.allowGoalContinuation?.({ threadId: row.threadId, allowed: false })
        await connection.clearGoal(request)
        activity.delete(row.threadId)
        return note('已清除当前 Codex 会话的目标。')
      }
      if (!input || input === 'status') {
        const result = visibleGoal((await connection.getGoal(request)).goal)
        const latest = activity.get(row.threadId)?.latest
        return latest ? note(`${result.text}\n\n最近一次目标进展\n${latest}`) : result
      }
      const prior = (await connection.getGoal(request)).goal
      if (verb === 'edit' && !input.slice(verb.length).trim()) return invalid('请在 /goal edit 后填写目标内容。')
      if ((verb === 'pause' || verb === 'resume') && input !== verb) return invalid(`请单独使用 /goal ${verb}。`)
      if (!prior && ['pause', 'resume', 'edit', 'budget'].includes(verb)) return visibleGoal(null)
      const budget = verb === 'budget' ? Number(input.slice(verb.length).trim()) : undefined
      if (verb === 'budget' && (!Number.isSafeInteger(budget) || budget < 1)) return invalid('请输入大于零的目标 token 预算。')
      const objective = verb === 'edit' ? input.slice(verb.length).trim() : creates ? input : undefined
      if (objective && [...objective].length > 4000) return invalid('Codex 目标最多可输入 4000 个字符。')
      const status = verb === 'pause' ? 'paused' : verb === 'resume' || creates ? 'active' : undefined
      if (status === 'paused') await connection.allowGoalContinuation?.({ threadId: row.threadId, allowed: false })
      const allowContinuation = status === 'active' && !disabledFor.has(sessionId) && stillCodex(sessionId, selection)
      const latest = activity.get(row.threadId) ?? {}
      if (objective) delete latest.latest
      activity.set(row.threadId, latest)
      const result = await connection.setGoal({ ...request, objective, status, tokenBudget: budget, allowContinuation })
      return visibleGoal(result.goal)
    })
  }

  async function compact({ sessionId, selection, signal }) {
    if (!isCodexSelection(selection)) return
    return serialized(sessionId, signal, async acquire => {
      if (!stillCodex(sessionId, selection)) return invalid('当前会话已切换模型，请重新执行命令。')
      const existing = await get(sessionId)
      if (!existing) return note('当前会话还没有可压缩的 Codex 上下文。')
      const connection = await acquire()
      const row = await binding(connection, sessionId, selection, existing, {}, signal, false)
      if (!row.hasContext && !row.cursor && !(activity.get(row.threadId)?.usage?.last?.inputTokens > 0)) {
        const { goal } = await connection.getGoal({ threadId: row.threadId, signal })
        if (!(goal?.tokensUsed > 0)) return note('当前会话还没有可压缩的 Codex 上下文。')
      }
      await connection.compactThread({ threadId: row.threadId, signal })
      const usage = activity.get(row.threadId)
      if (usage) delete usage.usage
      await save(sessionId, { ...row, hasContext: true, contextUsage: undefined })
      return note('已压缩当前 Codex 会话的上下文。')
    })
  }

  async function status({ sessionId, selection, signal }) {
    if (!isCodexSelection(selection)) return
    return serialized(sessionId, signal, async acquire => {
      if (!stillCodex(sessionId, selection)) return invalid('当前会话已切换模型，请重新执行命令。')
      const row = await get(sessionId)
      const connection = await acquire()
      assertIdentity(connection, row)
      const stats = row ? activity.get(row.threadId) : undefined
      const fields = [
        `模型 ${selection.model}${selection.reasoningEffort ? ` · ${selection.reasoningEffort}` : ''}${selection.provider === codexFastProvider ? ' · 快速' : ''}`,
        `Harness 会话 ${sessionId}`,
        row ? `Codex 会话 ${row.threadId}` : '此会话将在首个 Codex 请求时绑定。',
      ]
      const inputTokens = stats?.usage?.last?.inputTokens ?? row?.contextUsage?.inputTokens
      const size = stats?.usage?.modelContextWindow ?? row?.contextUsage?.size
      if (Number.isSafeInteger(inputTokens)) fields.push(size ? `最近上下文 ${inputTokens} / ${size} tokens` : `最近上下文 ${inputTokens} tokens`)
      else fields.push('当前还没有可显示的 Codex 上下文用量。')
      let limits
      try { limits = (await connection.rateLimits({ signal })).rateLimits } catch { signal?.throwIfAborted() }
      for (const [name, window] of [['主用量窗口', limits?.primary], ['次用量窗口', limits?.secondary]]) {
        if (Number.isFinite(window?.usedPercent)) fields.push(`${name}已使用 ${window.usedPercent}%`)
      }
      if (!limits) fields.push('当前登录方式的 Codex 限额暂不可用。')
      return note(fields.join('\n'))
    })
  }

  async function archive({ sessionId, signal }) {
    return serialized(sessionId, signal, async acquire => {
      const row = await get(sessionId)
      if (!row || row.archived) return
      const connection = await acquire()
      assertIdentity(connection, row)
      await connection.allowGoalContinuation?.({ threadId: row.threadId, allowed: false })
      const active = (await connection.getGoal({ threadId: row.threadId, signal })).goal
      if (active?.status === 'active') await connection.setGoal({ threadId: row.threadId, status: 'paused', signal })
      await connection.archiveThread({ threadId: row.threadId, signal })
      await save(sessionId, { ...row, archived: true })
      attached.delete(sessionId)
      owners.delete(row.threadId)
      activity.delete(row.threadId)
    })
  }

  function hasActivity(sessionId) {
    return !!live && !live.closed && !!activity.get(attached.get(sessionId))?.activeTurn
  }

  async function stopActivity(sessionId) {
    const threadId = attached.get(sessionId)
    if (threadId && live) await live.allowGoalContinuation?.({ threadId, allowed: false })
  }

  function selectionChanged(sessionId, selection) {
    if (isCodexSelection(selection)) { disabledFor.delete(sessionId); return }
    disabledFor.add(sessionId)
    const threadId = attached.get(sessionId)
    if (threadId && live) void live.allowGoalContinuation?.({ threadId, allowed: false })?.catch?.(() => {})
    if (closed) return
    void serialized(sessionId, undefined, async () => {
      const row = await get(sessionId)
      if (row?.cursor) await save(sessionId, { ...row, cursor: undefined })
    }).catch(() => {})
  }

  async function close() {
    closed = true
    await connecting?.catch(() => {})
    unsubscribe?.()
    await live?.close()
    await Promise.allSettled(locks.values())
  }

  return { withTurn, goal, compact, archive, status, selectionChanged, hasActivity, stopActivity, close }
}

// Session IDs are stable across Fast/standard switches, slash commands and restart.
// Separate long-running Bot tickets from interactive chats. Each lane starts at
// first use, reuses its single process, and is disposed with the plugin.
export function createRoutedSessionBridge(options) {
  const shared = { ...options, threadOwners: new Map() }
  const interactive = createSessionBridge(shared)
  const tickets = createSessionBridge(shared)
  const route = sessionId => sessionId?.startsWith('ticket-') ? tickets : interactive
  return {
    withTurn: (request, run) => route(request.sessionId).withTurn(request, run),
    goal: request => route(request.sessionId).goal(request),
    compact: request => route(request.sessionId).compact(request),
    archive: request => route(request.sessionId).archive(request),
    status: request => route(request.sessionId).status(request),
    selectionChanged: (id, selection) => route(id).selectionChanged(id, selection),
    hasActivity: id => route(id).hasActivity(id),
    stopActivity: id => route(id).stopActivity(id),
    async close() { await Promise.all([interactive.close(), tickets.close()]) },
  }
}
