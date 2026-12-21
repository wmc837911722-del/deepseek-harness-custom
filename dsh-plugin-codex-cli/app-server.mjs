import { codex, fromFailure, policy } from './core.mjs'
import { lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { privateWindowsDirectory } from './windows.mjs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { cliEnvironment, cliPath, closeCliPipes, failure, loadRawCatalog, startCli } from './transport.mjs'

const windows = process.platform === 'win32'
const { frameBytes:MAX_FRAME } = policy
const schedule = (op, args) => codex('schedule', {op,...args})
const validId = id => codex('rpc', { op: 'validId', id })
const turnIdOf = ({ method, params }) => method.startsWith('turn/') ? params.turn?.id : params.turnId

function requireId(threadId) {
  if (!validId(threadId)) throw failure('INVALID_REQUEST', 'An exact bound Codex thread ID is required.')
  return threadId
}

function confined(root, file) {
  const child = relative(root, file)
  return child.length > 0 && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

async function normalizeInput(input, imageRoot, signal) {
  const entries = codex('rpc', { op: 'normalize', input, windows })
  return Promise.all(entries.map(async item => {
    signal?.throwIfAborted()
    if (item.type === 'text') return item
    if (item.type === 'localImage') {
      const file = await realpath(item.path).catch(() => undefined)
      if (file && confined(imageRoot, file)) {
        const info = await stat(file).catch(() => undefined)
        if (info?.isFile() && info.size <= MAX_FRAME) return { type: 'localImage', path: file }
      }
    }
    throw failure('INVALID_REQUEST', 'Codex accepts text and local images staged in the trusted image directory.')
  }))
}

async function writeCatalog(directory, models) {
  const entries = codex('model', { op: 'serverCatalog', rows: models })
  const path = join(directory, 'catalog.json')
  await writeFile(path, JSON.stringify({ models: entries }), { mode: 0o600, flag: 'wx' })
  return { path, available: new Set(entries.map(entry => entry.slug)) }
}

/** A local, private app-server process. The Harness integration owns thread ID binding and authorization. */
export function createCodexAppServer({
  executable, home, cwd, env = cliEnvironment(), startCli: spawnCli = startCli,
  loadCatalog = loadRawCatalog, requestTimeoutMs = policy.requestMs, turnIdleMs = policy.idleMs,
} = {}) {
  const lifetime = new AbortController()
  const pending = new Map()
  const operations = new Map()
  const unsettledTurns = new Map()
  const uncertainThreads = new Set()
  let retireReason, leases = 0
  const goalThreads = new Set()
  const goalTurns = new Map()
  const pendingGoals = new Map()
  const subscribers = new Set()
  const turnIdle = failure('TIMEOUT', 'Timed out waiting for the Codex turn to finish.')
  let connecting, process, root, workspace, terminal, availableModels
  let nextID = 0

  // An ambiguous write must not be replayed. Quarantine its thread immediately,
  // but wait for sibling operations (including multi-step drafts) before recycling.
  function retireIfIdle() {
    if (retireReason && schedule('retire', {
      leases, operations:operations.size, pending:pending.size, pendingGoals:pendingGoals.size,
      activeGoal:[...goalTurns.keys()].some(threadId => !uncertainThreads.has(threadId)),
    })) {
      terminate(retireReason)
    }
  }

  function retireAfterWork(threadId, error) {
    if (terminal) return
    retireReason ??= error
    if (threadId) {
      uncertainThreads.add(threadId)
      goalThreads.delete(threadId)
    }
    retireIfIdle()
  }

  function retain() {
    if (terminal) throw terminal
    leases++
    let held = true
    return () => {
      if (!held) return
      held = false
      leases--
      retireIfIdle()
    }
  }

  function terminate(error) {
    if (terminal) return
    terminal = error
    lifetime.abort(error)
    if (process) closeCliPipes(process.child)
    for (const request of pending.values()) request.settle(error)
    for (const operation of operations.values()) operation.wake()
    unsettledTurns.clear()
    goalTurns.clear()
    goalThreads.clear()
    pendingGoals.clear()
  }

  function send(value) {
    if (terminal) throw terminal
    const frame = JSON.stringify(value) + '\n'
    if (Buffer.byteLength(frame) > MAX_FRAME) throw failure('INVALID_REQUEST', 'Codex app-server request exceeds the message limit.')
    process.child.stdin.write(frame, error => {
      if (error) terminate(failure('DISCONNECTED', 'The Codex app-server connection closed while sending a request.'))
    })
  }

  function rawRequest(method, params, { signal, mutating = false, timeoutMs = requestTimeoutMs } = {}) {
    signal?.throwIfAborted()
    if (terminal) throw terminal
    schedule('admit', {mutating, uncertain:uncertainThreads.has(params?.threadId), pending:pending.size})
    return new Promise((resolve, reject) => {
      const id = ++nextID
      const options = { method, settle }
      const abort = () => lose(signal.reason)
      const timer = setTimeout(() => lose(failure('TIMEOUT', `Timed out waiting for Codex ${method}.`)), timeoutMs)
      pending.set(id, options)
      signal?.addEventListener('abort', abort, { once: true })
      function settle(error, data) {
        pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(data)
        retireIfIdle()
      }
      function lose(error) {
        settle(error)
        // A request that may have started work without an acknowledged identity cannot be safely retried.
        if (mutating) retireAfterWork(params?.threadId, error)
      }
      try { send(params === undefined ? { id, method } : { id, method, params }) } catch (error) { settle(error) }
    })
  }

  function publish(event) {
    for (const listener of subscribers) {
      try { listener(event) } catch { /* A subscriber cannot block the pipeline or another thread. */ }
    }
  }

  async function interrupt(threadId, turnId) {
    if (terminal || !validId(turnId)) return
    try { await rawRequest('turn/interrupt', { threadId, turnId }) } catch {
      retireAfterWork(threadId, failure('DISCONNECTED', 'Codex did not acknowledge cancellation.'))
    }
  }

  function backgroundState(threadId) {
    return { allowed: goalThreads.has(threadId), previous: goalTurns.get(threadId),
      unsettled: unsettledTurns.has(threadId) }
  }

  function background(event, route) {
    const { method, params } = event
    const threadId = params.threadId
    const turnId = turnIdOf(event)
    const action = route ?? codex('rpc', {
      op: 'background', method, turnId, ...backgroundState(threadId),
    })
    if (action.thread) publish(event)
    if (action.interrupt) void interrupt(threadId, turnId)
    if (action.start) goalTurns.set(threadId, turnId)
    if (action.publish) publish({ ...event, background: true })
    if (action.complete) {
      goalTurns.delete(threadId)
      retireIfIdle()
    }
  }

  function receive(frame, bytes) {
    let message
    try { message = codex('rpc', { op: 'decode', frame }) } catch (error) {
      terminate(error)
      return
    }
    if (!message) return
    if (message.deny) return send(message.deny)
    if (Object.hasOwn(message, 'id')) {
      const request = pending.get(message.id)
      if (!request) return
      if ('rejection' in message) request.settle(failure('CODEX_RPC', `Codex rejected ${request.method}${message.rejection}.`))
      else if (message.error) request.settle(fromFailure(message.error))
      else request.settle(undefined, message.result)
      return
    }
    const { event, threadEvent } = message
    const { method, params } = event
    const { threadId } = params
    const operation = operations.get(threadId)
    const goal = pendingGoals.get(threadId)
    const route = schedule('route', {
      method, threadEvent, turnId: turnIdOf(event), ...backgroundState(threadId),
      unsettledId: unsettledTurns.get(threadId), added: bytes, operation: operation?.budget(),
      goal: goal && { bytes: goal.bytes, count: goal.events.length },
    })
    if (route.resolved) {
      unsettledTurns.delete(threadId)
      publish(event)
    } else if (route.operation) {
      operation.push(event, bytes, route.operation)
    } else if (route.goal) {
      if (route.goal.failure) return terminate(fromFailure(route.goal.failure))
      goal.bytes = route.goal.bytes
      goal.events.push(event)
    } else if (route.background) background(event, route.background)
  }

  function wireOutput(child) {
    let parts = [], bytes = 0
    child.stderr.resume()
    child.stdout.on('data', chunk => {
      if (terminal) return
      for (let offset = 0; offset < chunk.length;) {
        const newline = chunk.indexOf(10, offset)
        const end = newline === -1 ? chunk.length : newline
        const part = chunk.subarray(offset, end)
        bytes += part.length
        if (bytes > MAX_FRAME) {
          terminate(failure('INVALID_RESPONSE', 'A Codex app-server message exceeded the message limit.'))
          return
        }
        if (part.length) parts.push(part)
        if (newline === -1) return
        if (bytes) receive(Buffer.concat(parts, bytes).toString('utf8'), bytes)
        if (terminal) return
        parts = []
        bytes = 0
        offset = end + 1
      }
    })
    child.stdout.once('end', () => terminate(failure('DISCONNECTED', 'Codex app-server closed the protocol stream.')))
    child.stdout.once('error', () => terminate(failure('DISCONNECTED', 'Codex app-server lost the protocol stream.')))
  }

  async function boot() {
    const signal = lifetime.signal
    try {
      const resolvedExecutable = await cliPath(executable)
      root = await mkdtemp(join(tmpdir(), 'dsh-codex-app-server-'))
      workspace = cwd ? await realpath(cwd) : await realpath(root)
      const privateHome = home ?? join(root, 'home')
      if (!isAbsolute(privateHome)) throw failure('INVALID_CONFIG', 'The Harness Codex home must be absolute.')
      await mkdir(privateHome, { recursive: true, mode: 0o700 })
      const state = await lstat(privateHome)
      if (windows) await privateWindowsDirectory(privateHome, true)
      else if (!state.isDirectory() || (state.mode & 0o077) !== 0) {
        throw failure('INVALID_CONFIG', 'The Harness Codex home must be a private directory.')
      }
      const canonicalHome = await realpath(privateHome)
      const sharedHomes = [join(homedir(), '.codex'), env.CODEX_HOME].filter(Boolean)
      for (const shared of sharedHomes) {
        if (relative(canonicalHome, await realpath(shared).catch(() => resolve(shared))) === '') {
          throw failure('INVALID_CONFIG', 'The Harness Codex home must be separate from the shared Codex home.')
        }
      }
      const { path: catalog, available } = await writeCatalog(root, await loadCatalog(executable, signal))
      availableModels = available
      const args = codex('model', { op: 'args', native: true, catalog })
      signal.throwIfAborted()
      process = spawnCli(resolvedExecutable, args, workspace, { ...env, CODEX_HOME: canonicalHome }, signal, { reapGroupOnClose: true })
      let drain
      process.child.once('exit', () => {
        drain = setTimeout(() => terminate(failure('DISCONNECTED', 'Codex app-server exited.')), policy.drainMs)
        drain.unref()
      })
      process.closed.then(
        () => {
          clearTimeout(drain)
          terminate(failure('DISCONNECTED', 'Codex app-server exited.'))
        },
        () => {
          clearTimeout(drain)
          terminate(failure('DISCONNECTED', 'The Codex app-server executable failed to start.'))
        },
      )
      wireOutput(process.child)
      await rawRequest('initialize', policy.server.initialize, { signal })
      send(policy.server.initialized)
      const loaded = await rawRequest('config/read', { cwd: workspace, ...policy.server.config }, { signal })
      const { model_provider, model_catalog_json, mcp_servers: servers } = loaded?.config ?? {}
      const mcp_servers = servers && typeof servers === 'object' && !Array.isArray(servers)
        ? Object.fromEntries(Object.entries(servers).map(([key, value]) => [key, { enabled: value?.enabled }]))
        : undefined
      codex('rpc', { op: 'config', config: { model_provider, model_catalog_json, mcp_servers }, catalog })
    } catch (error) {
      terminate(error)
      throw error
    }
  }

  async function connect(signal) {
    signal?.throwIfAborted()
    if (terminal) throw terminal
    const connection = connecting ??= boot()
    if (signal) {
      let abort
      const cancelled = new Promise((resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })
      try { await Promise.race([connection, cancelled]) } finally { signal.removeEventListener('abort', abort) }
    } else await connection
    signal?.throwIfAborted()
    if (terminal) throw terminal
  }

  async function request(method, params, options) {
    await connect(options?.signal)
    return rawRequest(method, params, options)
  }

  function requireAvailableModel(model) {
    schedule('availability', {model,available:availableModels.has(model)})
  }

  async function thread(method, { threadId, cwd, model, serviceTier, baseInstructions, developerInstructions, signal } = {}) {
    if (method === 'thread/resume') requireId(threadId)
    await connect(signal)
    requireAvailableModel(model)
    if (cwd && await realpath(cwd).catch(() => undefined) !== workspace) {
      throw failure('INVALID_REQUEST', 'Codex thread cwd must be the application-owned work directory.')
    }
    if (threadId !== undefined) requireSettledTurn(threadId)
    const params = codex('rpc', {
      op: 'threadParams', method, threadId, cwd: workspace, model, serviceTier, baseInstructions, developerInstructions,
    })
    const result = await rawRequest(method, params, { signal, mutating: true })
    try {
      const id = codex('rpc', { op: 'threadResult', result, threadId, workspace })
      return { ...result, threadId: id }
    } catch (error) {
      if (error.code === 'INVALID_CONFIG') terminate(error)
      throw error
    }
  }

  function begin(threadId, signal) {
    requireSettledTurn(threadId)
    if (terminal) throw terminal
    schedule('begin', {
      occupied:operations.has(threadId),goal:goalTurns.has(threadId),pendingGoal:pendingGoals.has(threadId),
      count: operations.size + unsettledTurns.size + uncertainThreads.size,
    })
    let bytes = 0, wake = () => {}, ended, cancelling
    const queue = []
    const queuedEnd = turnId => queue.find(({ event }) =>
      event.method === 'turn/completed' && turnIdOf(event) === turnId)
    const operation = {
      budget() { return { bytes, count: queue.length, ended: !!ended } },
      push(event, size, budget) {
        if (budget.failure) ended = fromFailure(budget.failure)
        else {
          bytes = budget.bytes
          queue.push({ event, size, receivedAt: performance.now() })
          if (cancelling && event.method === 'turn/completed' && turnIdOf(event) === cancelling.turnId) {
            cancelling.controller.abort()
          }
        }
        wake()
      },
      wake() { wake() },
      async next(deadline = performance.now() + turnIdleMs) {
        const remaining = deadline - performance.now()
        if (!queue.length && !ended && !terminal && !signal?.aborted && remaining > 0) {
          await new Promise(resolve => {
            const timeout = setTimeout(() => onWake(), Math.ceil(remaining))
            const onWake = () => {
              clearTimeout(timeout)
              signal?.removeEventListener('abort', onWake)
              wake = () => {}
              resolve()
            }
            wake = onWake
            signal?.addEventListener('abort', onWake, { once: true })
          })
        }
        signal?.throwIfAborted()
        if (ended) throw ended
        if (!queue.length && terminal) throw terminal
        if (!queue.length || queue[0].receivedAt > deadline) throw turnIdle
        const { event, size } = queue.shift()
        bytes -= size
        return event
      },
      async cancel(turnId) {
        if (terminal || !validId(turnId) || queuedEnd(turnId)) return
        // A matching completion is stronger evidence than an interrupt ACK.
        const controller = new AbortController()
        cancelling = { turnId, controller }
        try { await rawRequest('turn/interrupt', { threadId, turnId }, { signal: controller.signal }) } catch {
          if (!queuedEnd(turnId)) retireAfterWork(threadId, failure('DISCONNECTED', 'Codex did not acknowledge cancellation.'))
        } finally { cancelling = undefined }
      },
      release(ownedTurn, requireTerminal = false) {
        operations.delete(threadId)
        const end = requireTerminal && queuedEnd(ownedTurn)
        // Publish the terminal transition only, never the cancelled draft.
        switch (schedule('release', {requireTerminal,closed:!!terminal,turn:ownedTurn,completed:!!end,overflow:!!ended})) {
          case 'publish': publish(end.event); break
          case 'retire': retireAfterWork(threadId, ended); break
          case 'quarantine': unsettledTurns.set(threadId, ownedTurn); break
        }
        for (const { event } of queue) {
          if (turnIdOf(event) !== ownedTurn) background(event)
        }
        retireIfIdle()
      },
    }
    operations.set(threadId, operation)
    return operation
  }

  function requireSettledTurn(threadId) {
    schedule('settled', {unsettled:unsettledTurns.has(threadId),uncertain:uncertainThreads.has(threadId)})
  }

  async function* streamTurn({ threadId, input, model, effort, serviceTier, outputSchema, imageRoot, beforeDispatch, signal } = {}) {
    requireId(threadId)
    await connect(signal)
    requireAvailableModel(model)
    const stagedRoot = imageRoot ? await realpath(imageRoot) : workspace
    const entries = await normalizeInput(input, stagedRoot, signal)
    signal?.throwIfAborted()
    const operation = begin(threadId, signal)
    let turnId, completed = false, recovery
    try {
      const params = codex('rpc', {
        op: 'turnParams', threadId, input: entries, model, effort, serviceTier, outputSchema,
      })
      await beforeDispatch?.()
      const result = await rawRequest('turn/start', params, { signal, mutating: true })
      turnId = result?.turn?.id
      if (!validId(turnId)) {
        const error = failure('INVALID_RESPONSE', 'Codex did not return the started turn identity.')
        retireAfterWork(threadId, error)
        throw error
      }
      const started = { method: 'turn/started', params: { threadId, turn: result.turn } }
      publish(started)
      yield started
      let deadline = performance.now() + turnIdleMs
      while (!completed) {
        let event
        try {
          event = await operation.next(deadline)
        } catch (error) {
          signal?.throwIfAborted()
          const grace = schedule('recover',{idle:error===turnIdle,recovering:!!recovery,closed:!!terminal,timeout:requestTimeoutMs})
          if (!grace) throw error
          recovery = new AbortController()
          deadline = performance.now() + grace
          // Only the matching terminal notification confirms that the turn has stopped.
          void requestIdleInterrupt(threadId, turnId, recovery.signal, grace)
          continue
        }
        const action = schedule('turn', {id:turnIdOf(event),turn:turnId,method:event.method,
          status:event.params.turn?.status,recovering:!!recovery})
        if (action === 'background') { background(event); continue }
        if (action === 'ignore') continue
        completed = action === 'complete' || action === 'interrupted'
        publish(event)
        if (action === 'interrupted') {
          signal?.throwIfAborted()
          throw Object.assign(failure('CODEX_TURN_IDLE_INTERRUPTED', turnIdle.message), { threadId, turnId })
        }
        yield event
        if (!recovery) deadline = performance.now() + turnIdleMs
      }
    } finally {
      recovery?.abort()
      if (!completed && !recovery) await operation.cancel(turnId)
      operation.release(turnId, !completed)
    }
  }

  async function requestIdleInterrupt(threadId, turnId, signal, timeoutMs) {
    try { await rawRequest('turn/interrupt', { threadId, turnId }, { signal, timeoutMs }) } catch {
      // The turn remains unavailable until its terminal notification arrives.
    }
  }

  async function compactThread({ threadId, signal } = {}) {
    requireId(threadId)
    await connect(signal)
    const operation = begin(threadId, signal)
    let turnId, completed = false, compacted = false
    try {
      await rawRequest('thread/compact/start', { threadId }, { signal, mutating: true })
      while (!completed) {
        const event = await operation.next()
        const step = codex('rpc', { op: 'compact', event, turnId, compacted })
        if (step.background) {
          background(event)
          continue
        }
        turnId = step.turnId
        compacted = step.compacted
        completed = step.completed
        if (!completed) continue
        if (!step.success) {
          throw failure('CODEX_COMPACT', 'Codex did not confirm context compaction.')
        }
        return event.params
      }
    } finally {
      if (!completed) {
        if (turnId) await operation.cancel(turnId)
        else retireAfterWork(threadId, failure('DISCONNECTED', 'The active Codex compaction could not be identified safely.'))
      }
      operation.release(turnId, !completed)
    }
  }

  async function allowGoalContinuation({ threadId, allowed } = {}) {
    requireId(threadId)
    if (schedule('allowGoal', { allowed, unsettled: unsettledTurns.has(threadId), uncertain: uncertainThreads.has(threadId) })) {
      goalThreads.add(threadId)
    }
    else {
      goalThreads.delete(threadId)
      const goal = pendingGoals.get(threadId)
      if (goal) {
        pendingGoals.delete(threadId)
        for (const event of goal.events) background(event)
      }
      if (goalTurns.has(threadId)) await interrupt(threadId, goalTurns.get(threadId))
    }
  }

  async function setGoal({ threadId, objective, status, tokenBudget, signal, allowContinuation = false } = {}) {
    requireId(threadId)
    const plan = codex('rpc', { op: 'goal', status, allowContinuation })
    if (plan.stop) await allowGoalContinuation({ threadId, allowed: false })
    await connect(signal)
    const watch = schedule('beginGoal', {
      ...plan, unsettled: unsettledTurns.has(threadId), uncertain: uncertainThreads.has(threadId),
      pending: pendingGoals.has(threadId), alreadyAllowed: goalThreads.has(threadId),
    })
    const goal = watch ? { events: [], bytes: 0 } : undefined
    if (goal) pendingGoals.set(threadId, goal)
    try {
      const result = await rawRequest('thread/goal/set', { threadId, objective, status, tokenBudget, origin: 'user' }, { signal, mutating: true })
      if (goal && schedule('commitGoal', { current: pendingGoals.get(threadId) === goal, status: result?.goal?.status })) {
        goalThreads.add(threadId)
      }
      return result
    } finally {
      if (goal && pendingGoals.get(threadId) === goal) {
        pendingGoals.delete(threadId)
        for (const event of goal.events) background(event)
      }
      retireIfIdle()
    }
  }

  async function injectItems({ threadId, items, signal } = {}) {
    requireId(threadId)
    const messages = codex('rpc', { op: 'inject', items })
    await connect(signal)
    const operation = begin(threadId, signal)
    try {
      return await rawRequest('thread/inject_items', { threadId, items: messages }, { signal, mutating: true })
    } finally {
      operation.release()
    }
  }

  async function keyRequest(method, { threadId, signal } = {}, fields, mutating = false) {
    return request(method, { threadId: requireId(threadId), ...fields }, { signal, mutating })
  }

  return {
    get closed() { return terminal !== undefined },
    retain,
    startThread: options => thread('thread/start', options),
    resumeThread: options => thread('thread/resume', options),
    readThread: (options = {}) => keyRequest('thread/read', options, { includeTurns: options.includeTurns === true }),
    streamTurn,
    compactThread,
    injectItems,
    subscribe(listener) {
      if (typeof listener !== 'function') throw failure('INVALID_REQUEST', 'Codex notifications require a listener.')
      subscribers.add(listener)
      return () => subscribers.delete(listener)
    },
    allowGoalContinuation,
    getGoal: options => keyRequest('thread/goal/get', options),
    setGoal,
    async clearGoal(options) {
      await allowGoalContinuation({ threadId: options?.threadId, allowed: false })
      return keyRequest('thread/goal/clear', options, { origin: 'user' }, true)
    },
    async archiveThread(options) {
      await allowGoalContinuation({ threadId: options?.threadId, allowed: false })
      return keyRequest('thread/archive', options, undefined, true)
    },
    unarchiveThread: options => keyRequest('thread/unarchive', options, undefined, true),
    account: ({ signal } = {}) => request('account/read', policy.server.account, { signal }),
    rateLimits: ({ signal } = {}) => request('account/rateLimits/read', undefined, { signal }),
    async close() {
      terminate(failure('DISCONNECTED', 'The Harness closed its Codex app-server connection.'))
      subscribers.clear()
      await connecting?.catch(() => {})
      await process?.closed.catch(() => {})
      if (root) await rm(root, { recursive: true, force: true })
    },
  }
}
