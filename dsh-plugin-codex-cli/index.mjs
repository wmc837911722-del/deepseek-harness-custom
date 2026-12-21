import { codex, policy } from './core.mjs'
import { turnTimingSink } from './timing.mjs'
import { createCodexAppServer } from './app-server.mjs'
import { readModelPicker } from './picker.mjs'
import { createRoutedSessionBridge } from './session-bridge.mjs'
import { bindingStore, connectProfileServer } from './session-storage.mjs'
import { installSkillEvidence } from './skill-evidence.mjs'
import { installSlashHost } from './slash-host.mjs'
import { failure, loadRawCatalog, nativeGoalInstructions, streamCodex } from './transport.mjs'

const [provider, fastProvider] = policy.providers
export const name = 'llm-codex-cli'
export const inject = ['llm']

function requestImageTarget(image) {
  return { width: image.width, height: image.height, maxBytes: image.bytes }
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

  let snapshot, expires = 0, nextRequest = 0, cachedRequest = 0
  async function catalog(signal) {
    signal?.throwIfAborted()
    if (Date.now() < expires) return snapshot
    const request = ++nextRequest
    const rows = await readModelPicker(executable, signal)
    // Callers can cancel independently. Only the newest successful lookup updates the cache.
    if (codex('schedule', {op:'catalogUpdate',request,cached:cachedRequest})) {
      cachedRequest = request
      snapshot = rows
      expires = Date.now() + policy.catalogMs
    }
    return rows
  }

  let rawRows, rawExpires = 0, rawRefresh
  async function rawCatalog(signal) {
    signal?.throwIfAborted()
    if (Date.now() < rawExpires) return rawRows
    // A model picker resolves many rows at once. Both routes share one bounded
    // refresh, whose lifetime does not depend on any caller's AbortSignal.
    rawRefresh ??= loadRawCatalog(executable).then(rows => {
      rawRows = rows
      rawExpires = Date.now() + policy.catalogMs
      return rows
    }).finally(() => { rawRefresh = undefined })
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
    connect: () => connectProfileServer(ctx, createCodexAppServer, { executable, turnIdleMs, loadCatalog: (_path, signal) => rawCatalog(signal) }),
    resolveDefault: async (route, signal) => (await lookup(route, 'default', signal)).model,
    resolveSelection: id => activeAgent(id)?.model.current(), goalInstructions: nativeGoalInstructions,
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
  ctx.effect?.(() => async () => { await bridge.close(); await Promise.allSettled(archiveWork.values()); await storage.close() })

  async function modelsForRoute(route, signal) {
    return codex('model', { op: 'route', route, rows: await catalog(signal) })
  }

  async function lookup(route, id, signal) {
    return codex('model', { op: 'lookup', route, id, rows: await modelsForRoute(route, signal) })
  }

  function register(route, name, fast = false) {
    async function resolve(id, signal, prepare = false) {
      const row = await lookup(route, id, signal)
      return codex('model', { op: 'resolve', route, id, row, prepare, entries: await rawCatalog(signal) })
    }
    async function prepare(id, signal) {
      const { row, modelEntry, info } = await resolve(id, signal, true)
      return {
        model: info,
        async *stream(options) {
          const run = { ...options, model: row.model, reasoningEffort: options.reasoningEffort ?? info.reasoning?.defaultEffort }
          const limits = {
            onTurnTiming: metrics => recordTiming(metrics, options.sessionId, fast),
            executable, modelEntry, fast, turnIdleMs, inputModalities: info.inputModalities, readImage, imageHandle,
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
            selection: { provider: route, model: row.model }, messages: options.messages, signal: options.signal,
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
        const rows = await modelsForRoute(route)
        // Preserve the CLI picker on versions without a working debug catalog.
        // It remains possible to list models even if exact execution is unavailable.
        const needsRaw = codex('model', { op: 'needsRaw', rows })
        const entries = needsRaw ? await rawCatalog().catch(() => []) : []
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

  register(provider, 'Codex CLI')
  register(fastProvider, 'Codex CLI · Fast', true)
}

export default { name, inject, apply }
