import { createHash } from 'node:crypto'
import { codex, failure } from './core.mjs'

const note = text => ({ kind: 'success', text })
const invalid = text => ({ kind: 'error', text })

export function isCodexSelection(selection) {
  return codex('session', { op: 'selected', selection })
}

function fingerprint(message) {
  const id = message?.id
  return typeof id === 'string' && id ? id : createHash('sha256').update(JSON.stringify(message)).digest('hex')
}

function visibleGoal(goal, latest) {
  return codex('session', { op: 'visibleGoal', goal, latest })
}

export function createSessionBridge({ connect, get: load, save, resolveSelection, resolveDefault, goalInstructions, threadOwners = new Map() }) {
  // All lanes share this index. A duplicate stored binding must never attach
  // a native thread to a second Harness session, even on another process.
  function claim(sessionId, threadId) {
    codex('session', {
      op: 'ownership', claimed: threadOwners.has(threadId), owner: threadOwners.get(threadId), sessionId,
    })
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
        const threadId = params?.threadId
        const change = codex('session', {
          op: 'activity', method, params, background, row: activity.get(threadId) ?? {},
        })
        if (!change) return
        activity.set(threadId, change.row)
        const owner = change.contextUsage && owners.get(threadId)
        if (!owner) return
        void serialized(owner, undefined, async () => {
          const binding = await get(owner)
          if (binding?.threadId === threadId && !binding.archived) {
            await save(owner, { ...binding, hasContext: true, contextUsage: change.contextUsage })
          }
        }).catch(() => {})
      })
      return connection
    }).finally(() => { connecting = undefined })
    return connecting
  }

  function serialized(id, signal, task) {
    // Cancellation of a queued request should not wait for an unrelated long
    // turn. Its queue slot still follows the predecessor, so later writes
    // can never overtake the active operation.
    const prior = locks.get(id)
    let cancel
    const queued = signal && prior && new Promise((_,reject) => {
      cancel = () => reject(signal.reason)
      if (signal.aborted) cancel()
      else signal.addEventListener('abort',cancel,{once:true})
    })
    const run = (prior ?? Promise.resolve()).then(async () => {
      if (cancel) signal.removeEventListener('abort',cancel)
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
    return queued ? Promise.race([run, queued]) : run
  }

  function stillCodex(sessionId, expected) {
    const actual = resolveSelection ? resolveSelection(sessionId) : expected
    return codex('session', { op: 'stillSelected', actual, expected })
  }

  function assertIdentity(connection, row) {
    codex('session', { op: 'identity', bound: !!row, saved: row?.identity, current: connection.identity })
  }

  async function binding(connection, sessionId, selection, existing, instructions, signal, create) {
    assertIdentity(connection, existing)
    const params = { ...codex('session', { op: 'modelParams', selection }), ...instructions, signal }
    if (params.model === 'default') {
      params.model = await resolveDefault?.(selection.provider, signal)
      codex('session',{op:'default', model:params.model, selected:stillCodex(sessionId, selection)})
    }
    const plan = codex('session',{op:'attach',row:existing,attached:attached.get(sessionId),create})
    if (plan.start) {
      const { threadId } = await connection.startThread(params)
      codex('session',{op:'thread',id:threadId})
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
    if (plan.unarchive) {
      await connection.unarchiveThread({ threadId: existing.threadId, signal })
      existing = { ...existing, archived: false }
      await save(sessionId, existing)
    }
    if (plan.resume) {
      const { threadId } = await connection.resumeThread({ ...params, threadId: existing.threadId })
      codex('session',{op:'thread',id:threadId,expected:existing.threadId})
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
      const { cursor, indices } = codex('session', {
        op: 'inputs', pending: starting?.pending, cursor: starting?.cursor, eligible: eligible && [...eligible],
        messages: messages.map(message => ({
          id: message.id, role: message.role, source: { kind: message.source?.kind },
          fingerprint: fingerprint(message), content: message.content?.map(({ type }) => ({ type })),
        })),
      })
      let row = starting
      return run({
        connection,
        get threadId() { return row?.threadId },
        messages: indices.map(index => messages[index]),
        inputFingerprint: cursor,
        async open(instructions) {
          row = await binding(connection, sessionId, selection, row, instructions, signal, true)
        },
        async markSent() {
          row = { ...row, pending: cursor }
          await save(sessionId, row)
        },
        async accept(contextUsage) {
          row = codex('session',{op:'accepted',row,cursor,usage:contextUsage})
          await save(sessionId, row)
        },
      })
    })
  }

  async function goal({ sessionId, selection, rawInput = '', attachments = [], signal }) {
    if (!isCodexSelection(selection)) return
    const plan = codex('session', { op: 'goal', input: rawInput, attachments: attachments?.length })
    if (plan.message) return plan.message
    return serialized(sessionId, signal, async acquire => {
      if (!stillCodex(sessionId, selection)) return invalid('当前会话已切换模型，请重新执行命令。')
      const existing = await get(sessionId)
      if (!existing && !plan.creates) return visibleGoal(null)
      const connection = await acquire()
      assertIdentity(connection, existing)
      let row = existing
      if (plan.bind) row = await binding(connection, sessionId, selection, existing, { baseInstructions: goalInstructions }, signal, true)
      const request = { threadId: row.threadId, signal }
      if (plan.action === 'clear') {
        await connection.allowGoalContinuation?.({ threadId: row.threadId, allowed: false })
        await connection.clearGoal(request)
        activity.delete(row.threadId)
        return note('已清除当前 Codex 会话的目标。')
      }
      const prior = (await connection.getGoal(request)).goal
      if (plan.action === 'show') return visibleGoal(prior, activity.get(row.threadId)?.latest)
      const { message, objective, status, tokenBudget } = codex('session', {
        op: 'goal', input: rawInput, hasPrior: !!prior,
      })
      if (message) return message
      if (status === 'paused') await connection.allowGoalContinuation?.({ threadId: row.threadId, allowed: false })
      const allowContinuation = codex('session',{op:'continuation',status,disabled:disabledFor.has(sessionId),
        selected:stillCodex(sessionId, selection)})
      const latest = activity.get(row.threadId) ?? {}
      if (objective) delete latest.latest
      activity.set(row.threadId, latest)
      const result = await connection.setGoal({ ...request, objective, status, tokenBudget, allowContinuation })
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
      if (!codex('session', { op: 'compact', row, inputTokens: activity.get(row.threadId)?.usage?.last?.inputTokens })) {
        const { goal } = await connection.getGoal({ threadId: row.threadId, signal })
        if (!codex('session', { op: 'compact', row, tokensUsed: goal?.tokensUsed })) return note('当前会话还没有可压缩的 Codex 上下文。')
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
      let limits
      try { limits = (await connection.rateLimits({ signal })).rateLimits } catch { signal?.throwIfAborted() }
      return codex('session', { op: 'status', selection, sessionId, row, usage: stats?.usage, limits })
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
  const route = sessionId => codex('session', { op: 'ticket', sessionId }) ? tickets : interactive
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
