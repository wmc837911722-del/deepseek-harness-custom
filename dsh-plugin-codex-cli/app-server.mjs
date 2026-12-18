import { lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { cliEnvironment, cliPath, closeCliPipes, failure, isolatedModel, supportsIsolation, loadRawCatalog, startCli } from './transport.mjs'

const MAX_FRAME = 16 * 1024 * 1024
const MAX_QUEUE = 16 * 1024 * 1024
const MAX_IMAGE = 16 * 1024 * 1024
const MAX_PENDING = 128
const MAX_INJECTED_TEXT = 512 * 1024
const IDLE_INTERRUPT_GRACE_MS = 5_000
const nativeTurnEvents = new Set([
  'turn/started', 'turn/completed', 'item/started', 'item/completed',
  'item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta',
  'thread/tokenUsage/updated', 'thread/compacted', 'error',
])
const nativeThreadEvents = new Set(['thread/goal/updated', 'thread/goal/cleared', 'thread/status/changed'])
const isolatedConfig = [
  'approval_policy="never"', 'sandbox_mode="read-only"', 'sandbox_workspace_write.network_access=false',
  'model_provider="openai"', 'web_search="disabled"', 'mcp_servers={}', 'history.persistence="save-all"',
  'project_doc_max_bytes=0', 'skills.include_instructions=false', 'allow_login_shell=false',
  'shell_environment_policy.inherit="none"', 'tools.update_plan.enabled=false',
  'tools.experimental_request_user_input.enabled=false', 'check_for_update_on_startup=false',
  'include_environment_context=false', 'include_permissions_instructions=false',
  'include_collaboration_mode_instructions=false',
]
const disabledFeatures = [
  'hooks', 'plugins', 'apps', 'shell_tool', 'unified_exec', 'view_image', 'memories',
  'image_generation', 'multi_agent', 'multi_agent_v2', 'in_app_browser', 'sleep_tool',
  'code_mode', 'workspace_dependencies',
]

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value
const terminalStatus = value => ['completed', 'failed', 'interrupted'].includes(value)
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
  if (!Array.isArray(input) || !input.length) throw failure('INVALID_REQUEST', 'Codex turn input is required.')
  return Promise.all(input.map(async item => {
    signal?.throwIfAborted()
    if (item?.type === 'text' && typeof item.text === 'string') return { type: 'text', text: item.text }
    if (item?.type === 'localImage' && typeof item.path === 'string' && isAbsolute(item.path) &&
        ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extname(item.path).toLowerCase())) {
      const file = await realpath(item.path).catch(() => undefined)
      if (file && confined(imageRoot, file)) {
        const info = await stat(file).catch(() => undefined)
        if (info?.isFile() && info.size <= MAX_IMAGE) return { type: 'localImage', path: file }
      }
    }
    throw failure('INVALID_REQUEST', 'Codex accepts text and local images staged in the trusted image directory.')
  }))
}

async function writeCatalog(directory, models) {
  if (!Array.isArray(models) || models.some(model => !object(model) || !validId(model.slug))) {
    throw failure('INVALID_CATALOG', 'Invalid Codex model catalog.')
  }
  // Current CLIs can return a mix of newer and legacy entries. A legacy
  // entry cannot authorize a tool-enabled fallback for any selected model.
  const entries = models.filter(supportsIsolation).map(isolatedModel)
  if (!entries.length) throw failure('INVALID_CONFIG', 'The Codex model catalog cannot enforce the Harness tool boundary.')
  const path = join(directory, 'catalog.json')
  await writeFile(path, JSON.stringify({ models: entries }), { mode: 0o600, flag: 'wx' })
  return { path, available: new Set(entries.map(entry => entry.slug)) }
}

/** A local, private app-server process. The Harness integration owns thread ID binding and authorization. */
export function createCodexAppServer({
  executable, home, cwd, env = cliEnvironment(), startCli: spawnCli = startCli,
  loadCatalog = loadRawCatalog, requestTimeoutMs = 15_000, turnIdleMs = 180_000,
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
    if (retireReason && !leases && !operations.size && !pending.size && !pendingGoals.size &&
        ![...goalTurns.keys()].some(threadId => !uncertainThreads.has(threadId))) {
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
    if (mutating && uncertainThreads.has(params?.threadId)) throw failure('BUSY', 'Codex has not confirmed the previous request.')
    if (pending.size >= MAX_PENDING) throw failure('BUSY', 'The Codex app-server has too many active requests.')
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

  function background(event) {
    const { method, params } = event
    const threadId = params.threadId
    if (nativeThreadEvents.has(method)) {
      if (goalThreads.has(threadId)) publish(event)
      return
    }
    const turnId = turnIdOf(event)
    if (method === 'turn/started') {
      const previous = goalTurns.get(threadId)
      if (previous === turnId) return
      if (!goalThreads.has(threadId) || previous || unsettledTurns.has(threadId)) {
        void interrupt(threadId, turnId)
        return
      }
      goalTurns.set(threadId, turnId)
    }
    if (goalTurns.get(threadId) !== turnId) return
    if (goalThreads.has(threadId) || method === 'turn/completed') publish({ ...event, background: true })
    if (method === 'turn/completed') {
      goalTurns.delete(threadId)
      retireIfIdle()
    }
  }

  function receive(frame, bytes) {
    let message
    try { message = JSON.parse(frame) } catch {
      terminate(failure('INVALID_RESPONSE', 'Codex app-server sent invalid JSON.'))
      return
    }
    if (!object(message)) {
      terminate(failure('INVALID_RESPONSE', 'Codex app-server sent an invalid message.'))
      return
    }
    if (Object.hasOwn(message, 'id')) {
      if (typeof message.method === 'string') {
        // Never authorize native tools, elicitation, data access or credential delegation.
        send({ id: message.id, error: { code: -32601, message: 'Harness does not support this server request.' } })
      } else {
        const request = pending.get(message.id)
        if (!request) return
        const status = Number.isSafeInteger(message.error?.code) ? ` (${message.error.code})` : ''
        if (message.error) request.settle(failure('CODEX_RPC', `Codex rejected ${request.method}${status}.`))
        else if (Object.hasOwn(message, 'result')) request.settle(undefined, message.result)
        else request.settle(failure('INVALID_RESPONSE', 'Codex app-server sent an incomplete response.'))
      }
      return
    }
    const { method, params } = message
    if (!object(params) || !validId(params.threadId)) return
    const event = { method, params }
    const threadEvent = nativeThreadEvents.has(method)
    if (!threadEvent) {
      if (!nativeTurnEvents.has(method) || !validId(turnIdOf(event))) return
      if (method === 'turn/completed' && !terminalStatus(params.turn?.status)) return
      if (unsettledTurns.get(params.threadId) === turnIdOf(event)) {
        if (method === 'turn/completed') {
          unsettledTurns.delete(params.threadId)
          publish(event)
        }
        return
      }
    }
    const operation = threadEvent ? undefined : operations.get(params.threadId)
    const goal = pendingGoals.get(params.threadId)
    if (operation) {
      operation.push(event, bytes)
    } else if (goal) {
      goal.bytes += bytes
      if (goal.bytes > MAX_QUEUE || goal.events.length >= MAX_PENDING * 16) {
        terminate(failure('INVALID_RESPONSE', 'The pending Codex goal exceeded the event buffer limit.'))
      } else goal.events.push(event)
    } else background(event)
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
      if (!state.isDirectory() || (state.mode & 0o077) !== 0) {
        throw failure('INVALID_CONFIG', 'The Harness Codex home must be a private directory.')
      }
      const canonicalHome = await realpath(privateHome)
      const sharedHomes = [join(homedir(), '.codex'), env.CODEX_HOME].filter(Boolean)
      for (const shared of sharedHomes) {
        if (canonicalHome === await realpath(shared).catch(() => resolve(shared))) {
          throw failure('INVALID_CONFIG', 'The Harness Codex home must be separate from the shared Codex home.')
        }
      }
      const { path: catalog, available } = await writeCatalog(root, await loadCatalog(executable, signal))
      availableModels = available
      const config = [...isolatedConfig, 'model_catalog_json=' + JSON.stringify(catalog)]
      const args = [
        '--no-daemon', 'app-server', '--stdio', '--enable', 'goals',
        ...disabledFeatures.flatMap(name => ['--disable', name]),
        ...config.flatMap(value => ['-c', value]),
      ]
      signal.throwIfAborted()
      process = spawnCli(resolvedExecutable, args, workspace, { ...env, CODEX_HOME: canonicalHome }, signal, { reapGroupOnClose: true })
      let drain
      process.child.once('exit', () => {
        drain = setTimeout(() => terminate(failure('DISCONNECTED', 'Codex app-server exited.')), 250)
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
      await rawRequest('initialize', {
        clientInfo: { name: 'dsh_codex_cli', version: '1.0.0' },
        capabilities: { experimentalApi: true, explicitGatewayOauth: true },
      }, { signal })
      send({ method: 'initialized' })
      const loaded = await rawRequest('config/read', { cwd: workspace, includeLayers: false }, { signal })
      const servers = loaded?.config?.mcp_servers
      if (!object(servers) || Object.values(servers).some(server => server?.enabled !== false) ||
          loaded.config.model_catalog_json !== catalog || loaded.config.model_provider !== 'openai') {
        throw failure('INVALID_CONFIG', 'The Codex app-server did not apply the isolated model and tool configuration.')
      }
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
    if (model !== undefined && !availableModels.has(model)) {
      throw failure('UNKNOWN_MODEL', '当前 Codex 连接无法使用此型号。请核对型号和 CLI 目录后重试。')
    }
  }

  async function thread(method, { threadId, cwd, model, serviceTier, baseInstructions, developerInstructions, signal } = {}) {
    if (method === 'thread/resume') requireId(threadId)
    await connect(signal)
    requireAvailableModel(model)
    if (cwd && await realpath(cwd).catch(() => undefined) !== workspace) {
      throw failure('INVALID_REQUEST', 'Codex thread cwd must be the application-owned work directory.')
    }
    if (threadId !== undefined) requireSettledTurn(threadId)
    const result = await rawRequest(method, {
      cwd: workspace, model, modelProvider: 'openai', serviceTier, baseInstructions, developerInstructions,
      approvalPolicy: 'never', sandbox: 'read-only',
      ...(method === 'thread/start' ? { ephemeral: false } : { threadId, excludeTurns: true }),
    }, { signal, mutating: true })
    if (!validId(result?.thread?.id) || (threadId !== undefined && result.thread.id !== threadId)) {
      throw failure('INVALID_RESPONSE', 'Codex did not return the requested thread identity.')
    }
    if (result.thread.ephemeral !== false || result.approvalPolicy !== 'never' || result.sandbox?.type !== 'readOnly' ||
        result.sandbox?.networkAccess === true || result.modelProvider !== 'openai' || result.cwd !== workspace) {
      const error = failure('INVALID_CONFIG', 'Codex did not honor the persistent thread policy.')
      terminate(error)
      throw error
    }
    return { ...result, threadId: result.thread.id }
  }

  function begin(threadId, signal) {
    requireSettledTurn(threadId)
    if (terminal) throw terminal
    if (operations.has(threadId) || goalTurns.has(threadId) || pendingGoals.has(threadId) ||
        operations.size + unsettledTurns.size + uncertainThreads.size >= MAX_PENDING) {
      throw failure('BUSY', 'The Codex thread cannot start another operation right now.')
    }
    let bytes = 0, wake = () => {}, ended, cancelling
    const queue = []
    const queuedEnd = turnId => queue.find(({ event }) =>
      event.method === 'turn/completed' && turnIdOf(event) === turnId)
    const operation = {
      push(event, size) {
        if (ended) return
        bytes += size
        if (bytes > MAX_QUEUE || queue.length >= MAX_PENDING * 16) {
          ended = failure('INVALID_RESPONSE', 'The Codex turn exceeded the event buffer limit.')
        } else {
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
        if (requireTerminal && !terminal && validId(ownedTurn)) {
          const end = queuedEnd(ownedTurn)
          // Interrupt may finish before its ACK or arrive after this consumer left.
          // Publish the terminal transition only, never the cancelled draft.
          if (end) publish(end.event)
          else if (ended) retireAfterWork(threadId, ended)
          else unsettledTurns.set(threadId, ownedTurn)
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
    if (unsettledTurns.has(threadId) || uncertainThreads.has(threadId)) throw failure('BUSY', 'Codex has not confirmed that the previous turn ended.')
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
      const params = {
        threadId, input: entries, model, effort, serviceTierForTurn: serviceTier ?? 'default', outputSchema,
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
      }
      if (Buffer.byteLength(JSON.stringify(params)) > MAX_FRAME - 256) {
        throw failure('INVALID_REQUEST', 'Codex app-server turn input exceeds the message limit.')
      }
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
          if (error !== turnIdle || recovery || terminal) throw error
          recovery = new AbortController()
          const grace = Math.min(requestTimeoutMs, IDLE_INTERRUPT_GRACE_MS)
          deadline = performance.now() + grace
          // Only the matching terminal notification confirms that the turn has stopped.
          void requestIdleInterrupt(threadId, turnId, recovery.signal, grace)
          continue
        }
        if (turnIdOf(event) !== turnId) {
          background(event)
          continue
        }
        if (event.method === 'turn/started') continue
        completed = event.method === 'turn/completed'
        publish(event)
        if (recovery && completed && event.params.turn.status === 'interrupted') {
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
        const id = turnIdOf(event)
        const marker = event.method === 'thread/compacted' ||
          (event.method === 'item/completed' && event.params.item?.type === 'contextCompaction')
        if (!turnId && (event.method === 'turn/started' || marker)) turnId = id
        if (turnId !== id) {
          background(event)
          continue
        }
        if (marker) compacted = true
        if (event.method !== 'turn/completed') continue
        completed = true
        if (!compacted || event.params.turn.status !== 'completed') {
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
    if (typeof allowed !== 'boolean') throw failure('INVALID_REQUEST', 'Goal continuation policy must be explicit.')
    if (allowed) {
      requireSettledTurn(threadId)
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
    const wantsContinuation = allowContinuation && (status === 'active' || status === undefined)
    if (status && status !== 'active') await allowGoalContinuation({ threadId, allowed: false })
    await connect(signal)
    if (!status || status === 'active') requireSettledTurn(threadId)
    if (pendingGoals.has(threadId)) throw failure('BUSY', 'A Codex goal update is pending for this thread.')
    const goal = wantsContinuation && !goalThreads.has(threadId) ? { events: [], bytes: 0 } : undefined
    if (goal) pendingGoals.set(threadId, goal)
    try {
      const result = await rawRequest('thread/goal/set', { threadId, objective, status, tokenBudget, origin: 'user' }, { signal, mutating: true })
      if (goal && pendingGoals.get(threadId) === goal && result?.goal?.status === 'active') goalThreads.add(threadId)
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
    if (!Array.isArray(items) || !items.length || items.length > 32) {
      throw failure('INVALID_REQUEST', 'Codex injection requires a bounded set of trusted developer messages.')
    }
    let bytes = 0
    const messages = items.map(item => {
      if (item?.type !== 'message' || item.role !== 'developer' || !Array.isArray(item.content) ||
          !item.content.length || item.content.length > 32) {
        throw failure('INVALID_REQUEST', 'Only trusted Harness developer messages may be injected into Codex.')
      }
      const content = item.content.map(block => {
        if (block?.type !== 'input_text' || typeof block.text !== 'string') {
          throw failure('INVALID_REQUEST', 'Injected Codex developer messages may contain text only.')
        }
        bytes += Buffer.byteLength(block.text)
        if (bytes > MAX_INJECTED_TEXT) {
          throw failure('INVALID_REQUEST', 'Injected Codex developer text exceeds the message limit.')
        }
        return { type: 'input_text', text: block.text }
      })
      return { type: 'message', role: 'developer', content }
    })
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
    account: ({ signal } = {}) => request('account/read', { refreshToken: false }, { signal }),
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
