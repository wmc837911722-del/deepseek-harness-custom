import { AsyncLocalStorage } from 'node:async_hooks'
import { codex, failure, policy } from './core.mjs'
import { turnTimingSink } from './timing.mjs'
import { createRoutedSessionBridge } from './session-bridge.mjs'
import { bindingStore, connectProfileServer } from './session-storage.mjs'
import { installSkillEvidence } from './skill-evidence.mjs'
import { installSlashHost } from './slash-host.mjs'

export const name = 'llm-codex-cli'
export const inject = ['llm']

function requestImageTarget(image) {
  return { width: image.width, height: image.height, maxBytes: image.bytes }
}

// Drop large catalogs even when the picker is never opened again. A read
// still checks the deadline in case the desktop slept through the timer.
function catalogCache() {
  let rows, expires = 0, timer, disposed = false
  // Arm the timeout in the plugin's scope so it cannot retain a caller's
  // async context (including the current chat) for the lifetime of the cache.
  const expire = AsyncLocalStorage.bind(() => {
    const remaining = expires - Date.now()
    if (remaining > 0) {
      timer = setTimeout(expire, Math.min(remaining, policy.catalogMs))
      timer.unref()
    } else {
      rows = timer = undefined
    }
  })
  return {
    get() { return Date.now() < expires ? rows : undefined },
    set(value) {
      if (disposed) return
      clearTimeout(timer)
      rows = value
      expires = Date.now() + policy.catalogMs
      expire()
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      rows = timer = undefined
    },
  }
}

// The current header is already stamped before the adapter is called. An
// existing unbound Codex chat continues to use its original Harness transcript
// until a user explicitly binds it with /goal or switches away and back.
function sessionOrigin(session) {
  if (!session?.snapshotEvents) return { legacy: false }
  // Model boundaries and message IDs suffice. Keep prompt bodies and host
  // objects (including non-serializable event payloads) outside this lookup.
  const events = []
  for (const { type, data } of session.snapshotEvents()) {
    if (type === 'request/header') events.push({ type, data: { provider: data.header.config?.provider } })
    if (type === 'model/selection') events.push({ type, data: { provider: data?.provider } })
    if (type === 'user/message') events.push({ type, data: { id: data?.id } })
    if (type === 'agent/inbox/spliced') events.push({ type, data: { inserted: data.inserted.map(item => ({ id: item?.id })) } })
  }
  const origin = codex('session', { op: 'origin', events })
  if (origin.eligible) origin.eligible = new Set(origin.eligible)
  return origin
}

export function apply(ctx, config = {}) {
  const { executable, turnIdleMs } = config
  try { codex('model', { op: 'config', executable, turnIdleMs }) } catch (error) {
    if (error.code === 'INVALID_CONFIG') throw new TypeError(error.message)
    throw error
  }
  installSkillEvidence(ctx)

  const picker = catalogCache()
  const raw = catalogCache()
  let nextRequest = 0, cachedRequest = 0
  async function catalog(signal) {
    signal?.throwIfAborted()
    const snapshot = picker.get()
    if (snapshot) return snapshot
    const request = ++nextRequest
    const { readModelPicker } = await import('./picker.mjs')
    const rows = await readModelPicker(executable, signal)
    // Callers can cancel independently. Only the newest successful lookup updates the cache.
    if (codex('schedule', {op:'catalogUpdate',request,cached:cachedRequest})) {
      cachedRequest = request
      picker.set(rows)
    }
    return rows
  }

  let rawRefresh
  async function rawCatalog(signal) {
    signal?.throwIfAborted()
    const rawRows = raw.get()
    if (rawRows) return rawRows
    // A model picker resolves many rows at once. Both routes share one bounded
    // refresh, whose lifetime does not depend on any caller's AbortSignal.
    rawRefresh ??= import('./transport.mjs')
      .then(({ loadRawCatalog }) => loadRawCatalog(executable))
      .then(rows => { raw.set(rows); return rows })
      .finally(() => { rawRefresh = undefined })
    if (!signal) return rawRefresh

    let cancel
    const waitSignal = AbortSignal.any([signal])
    const canceled = new Promise((_, reject) => {
      cancel = () => reject(waitSignal.reason)
      waitSignal.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([rawRefresh, canceled])
    } finally {
      waitSignal.removeEventListener('abort', cancel)
    }
  }

  function readImage(ref, signal) {
    const attachments = ctx.get?.('attachments')
    if (!attachments) throw failure('IMAGE_ATTACHMENT_UNAVAILABLE', 'Harness image attachment service is unavailable.')
    return attachments.readImageRequest(ref, requestImageTarget(ref), signal)
  }

  function imageHandle(ref) {
    const hostPath = ctx.get?.('attachments')?.imageHostPath(ref)
    return hostPath === undefined ? undefined : ctx.get('fs')?.processPathFromHostPath(hostPath)
  }

  const recordTiming = turnTimingSink(ctx)
  const storage = bindingStore(ctx)
  const activeAgent = sessionId => ctx.get?.('agents')?.get(sessionId)
  const bridge = createRoutedSessionBridge({
    ...storage,
    async connect() {
      const { createCodexAppServer } = await import('./app-server.mjs')
      return connectProfileServer(ctx, createCodexAppServer, { executable, turnIdleMs, loadCatalog: (_path, signal) => rawCatalog(signal) })
    },
    resolveDefault: async (route, signal) => (await lookup(route, 'default', signal)).model,
    resolveSelection: id => activeAgent(id)?.model.current(), goalInstructions: policy.nativeGoalInstructions,
  })
  const archiveWork = new Map()
  function finishArchive({ sessionId }) {
    if (archiveWork.has(sessionId)) return archiveWork.get(sessionId)
    const operation = bridge.archive({ sessionId }).finally(() => archiveWork.delete(sessionId))
    archiveWork.set(sessionId, operation)
    return operation
  }
  installSlashHost(ctx, { ...bridge, archive: finishArchive })
  ctx.on?.('workspace/session-activity', async ({ sessionId }, next) => {
    const active = await next()
    return bridge.hasActivity(sessionId) && !active.some(item => item.kind === 'turn') ? [{ kind: 'turn' }, ...active] : active
  })
  ctx.on?.('workspace/session-stop', ({ sessionId }) => bridge.stopActivity(sessionId))
  ctx.on?.('workspace/session-archived', request => {
    void bridge.stopActivity(request.sessionId).catch(() => {})
    void finishArchive(request).catch(() => ctx.logger?.warn?.('codex-cli: Native archive follow-up failed.'))
  })
  ctx.on?.('workspace/session-unarchiving', ({ sessionId }) => archiveWork.get(sessionId)?.catch(() => {}))
  ctx.on?.('session/event', (session, event) => {
    const selection = event.type === 'model/selection' ? event.data
      : event.type === 'request/header' ? event.data.header.config : undefined
    if (selection) bridge.selectionChanged(session.id, selection)
  })
  ctx.effect?.(() => async () => {
    picker.dispose()
    raw.dispose()
    await bridge.close()
    await Promise.allSettled(archiveWork.values())
    await storage.close()
  })

  async function lookup(route, id, signal) {
    return codex('model', { op: 'lookup', route, id, rows: await catalog(signal) })
  }

  function register(route, name, fast = false) {
    async function resolve(id, signal, prepare = false) {
      const row = await lookup(route, id, signal)
      return codex('model', { op: 'resolve', route, id, row, prepare, entries: await rawCatalog(signal) })
    }
    async function prepare(id, signal) {
      const { model, modelEntry, info } = await resolve(id, signal, true)
      return {
        model: info,
        async *stream(options) {
          const { streamCodex } = await import('./transport.mjs')
          const run = { ...options, model }
          const limits = {
            onTurnTiming: metrics => recordTiming(metrics, options.sessionId, fast),
            executable, modelEntry, fast, turnIdleMs, pickerDefault: info.reasoning?.defaultEffort, inputModalities: info.inputModalities, readImage, imageHandle,
            botSkillNames: options.sessionId ? ctx.get?.('botSkillCatalog')?.namesFor(options.sessionId) : undefined,
          }
          const agent = options.sessionId && activeAgent(options.sessionId)
          if (!agent) {
            yield* streamCodex(run, limits)
            return
          }
          const saved = await storage.get(options.sessionId)
          const origin = saved ? {} : sessionOrigin(agent.session)
          if (origin.legacy) {
            yield* streamCodex(run, limits)
            return
          }
          const events = await bridge.withTurn({ sessionId: options.sessionId,
            selection: { provider: route, model }, messages: options.messages, signal: options.signal,
            eligible: origin.eligible },
          native => Array.fromAsync(streamCodex({ ...run, messages: native.messages }, { ...limits, native })))
          options.signal?.throwIfAborted()
          yield* events
        },
      }
    }

    ctx.llm.registerAdapter([route], {
      providerInfo() { return { id: route, name } },
      providerRetryPolicy() { return undefined },
      imageRequestPricing() { return undefined },
      imageRequestTarget(_provider, _model, image) {
        return requestImageTarget(image)
      },
      async listModels() {
        const rows = await catalog()
        // Preserve the CLI picker on versions without a working debug catalog.
        // It remains possible to list models even if exact execution is unavailable.
        const direct = codex('model', { op: 'list', route, rows })
        if (direct) return direct
        const entries = await rawCatalog().catch(() => [])
        return codex('model', { op: 'list', route, rows, entries })
      },
      async resolveModel(_provider, id, signal) { return (await resolve(id, signal)).info },
      prepareCall(_provider, id, signal) { return prepare(id, signal) },
      async *stream(options) {
        const call = await prepare(options.model, options.signal)
        yield* call.stream(options)
      },
    })
  }

  for (const provider of policy.providers) register(...provider)
}

export default { name, inject, apply }
