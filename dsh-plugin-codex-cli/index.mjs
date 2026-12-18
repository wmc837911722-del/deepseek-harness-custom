import { turnTimingSink } from './timing.mjs'
import { createCodexAppServer } from './app-server.mjs'
import { readModelPicker } from './picker.mjs'
import { createRoutedSessionBridge, isCodexSelection } from './session-bridge.mjs'
import { bindingStore, connectProfileServer } from './session-storage.mjs'
import { installSkillEvidence } from './skill-evidence.mjs'
import { installSlashHost } from './slash-host.mjs'
import { failure, fastServiceTier, loadRawCatalog, supportsIsolation, nativeGoalInstructions, streamCodex } from './transport.mjs'

const provider = 'codex-cli'
const fastProvider = 'codex-cli-fast'
export const name = 'llm-codex-cli'
export const inject = ['llm']

// Codex sends IDs and descriptions. Its TUI formats standard effort IDs as labels
// and displays custom effort IDs verbatim. This does not define which IDs exist.
function effortName(id) {
  if (id === 'xhigh') return 'Extra high'
  if (/^(none|minimal|low|medium|high|max|ultra|persistent)$/.test(id)) return id[0].toUpperCase() + id.slice(1)
  return id
}

function modelInfo(route, row, modelEntry, id = row.model) {
  const efforts = row.supportedReasoningEfforts.map(({ reasoningEffort, description }) => ({
    id: reasoningEffort, name: effortName(reasoningEffort), description,
  }))
  // Like Codex, a model with no alternate levels can still have a default effort.
  if (row.defaultReasoningEffort && !efforts.length) {
    efforts.push({ id: row.defaultReasoningEffort, name: effortName(row.defaultReasoningEffort) })
  }
  // Older CLIs may expose input modes in only one catalog. When both specify
  // capabilities, an explicit text-only entry must win over a stale vision listing.
  const declarations = [row.inputModalities, modelEntry?.input_modalities].filter(Array.isArray)
  const supportsImage = declarations.length > 0 && declarations.every(items => items.includes('image'))
  const inputModalities = supportsImage ? ['text', 'image'] : ['text']
  const info = { provider: route, id, name: row.displayName, description: row.description, inputModalities }
  if (efforts.length) {
    const defaultEffort = efforts.find(e => e.id === row.defaultReasoningEffort)?.id
    info.reasoning = { efforts, defaultEffort }
  }
  return info
}

function requestImageTarget(image) {
  return { width: image.width, height: image.height, maxBytes: image.bytes }
}

// The current header is already stamped before the adapter is called. An
// existing unbound Codex chat continues to use its original Harness transcript
// until a user explicitly binds it with /goal or switches away and back.
function sessionOrigin(session) {
  if (!session?.snapshotEvents) return { legacy: false }
  const events = session.snapshotEvents()
  const lastHeader = events.findLastIndex(event => event.type === 'request/header')
  const previousHeader = events.slice(0, Math.max(0, lastHeader)).findLastIndex(event => event.type === 'request/header')
  let current = events[previousHeader]?.data?.header?.config
  let boundary = previousHeader
  let switched = false
  for (let index = previousHeader + 1; index < events.length; index++) {
    const event = events[index]
    const selected = event.type === 'model/selection' ? event.data
      : event.type === 'request/header' ? event.data.header.config : undefined
    if (!selected) continue
    if (current && !isCodexSelection(current) && isCodexSelection(selected)) {
      switched = true
      // A header can follow the first user message of the new route.
      if (event.type === 'model/selection') boundary = index
    }
    current = selected
  }
  if (previousHeader >= 0 && isCodexSelection(events[previousHeader].data.header.config) && !switched) return { legacy: true }
  if (boundary < 0) return { legacy: false }
  const eligible = new Set()
  for (const event of events.slice(boundary + 1)) {
    const inputs = event.type === 'user/message' ? [event.data]
      : event.type === 'agent/inbox/spliced' ? event.data.inserted : []
    for (const item of inputs) if (item?.id) eligible.add(item.id)
  }
  return { legacy: false, eligible }
}

export function apply(ctx, config = {}) {
  const executable = config.executable
  if (executable !== undefined && (typeof executable !== 'string' || !executable.trim())) {
    throw new TypeError('codex-cli: executable must name a local Codex CLI executable')
  }
  const { turnIdleMs } = config
  if (turnIdleMs !== undefined && (!Number.isSafeInteger(turnIdleMs) || turnIdleMs < 1 || turnIdleMs > 2_147_483_647)) {
    throw new TypeError('codex-cli: turnIdleMs must be a positive integer within the Node timer range')
  }
  installSkillEvidence(ctx)

  let snapshot, expires = 0, nextRequest = 0, cachedRequest = 0
  async function catalog(signal) {
    signal?.throwIfAborted()
    if (Date.now() < expires) return snapshot
    const request = ++nextRequest
    const rows = await readModelPicker(executable, signal)
    // Callers can cancel independently. Only the newest successful lookup updates the cache.
    if (request > cachedRequest) {
      cachedRequest = request
      snapshot = rows
      expires = Date.now() + 30_000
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
      rawExpires = Date.now() + 30_000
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
    const rows = await catalog(signal)
    return route === fastProvider ? rows.filter(row => row.serviceTiers?.some(tier => tier.id === fastServiceTier)) : rows
  }

  async function lookup(route, id, signal) {
    const rows = await modelsForRoute(route, signal)
    // Chat, /goal and /compact must resolve a saved alias on the same route.
    const row = id === 'default' ? (rows.find(m => m.isDefault) ?? rows[0]) : rows.find(m => m.model === id)
    if (!row) throw failure('UNKNOWN_MODEL', route + ' does not offer model ' + id + '.')
    return row
  }

  function register(route, name, fast = false) {
    async function resolve(id, signal) {
      const row = await lookup(route, id, signal)
      const modelEntry = (await rawCatalog(signal)).find(model => model.slug === row.model)
      const info = modelInfo(route, row, modelEntry, id)
      // Match Codex's resolved window. Its maximum is only the fallback when
      // the catalog doesn't disclose the active window.
      const contextWindow = modelEntry?.context_window ?? modelEntry?.max_context_window
      if (Number.isSafeInteger(contextWindow) && contextWindow > 0) info.context = { contextWindow }
      return { row, modelEntry, info }
    }
    async function prepare(id, signal) {
      const { row, modelEntry, info } = await resolve(id, signal)
      if (!modelEntry) throw failure('UNKNOWN_MODEL', 'The current Codex CLI catalog does not list model ' + row.model + '.')
      if (!supportsIsolation(modelEntry)) {
        throw failure('INVALID_CONFIG', '此型号缺少 Codex CLI 工具配置，无法隔离原生工具。请更新 CLI 或选择其他型号。')
      }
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
        const needsRaw = rows.some(row => !Array.isArray(row.inputModalities) || row.inputModalities.includes('image'))
        const entries = needsRaw ? await rawCatalog().catch(() => []) : []
        return rows.flatMap(row => {
          const entry = entries.find(item => item.slug === row.model)
          return entry && !supportsIsolation(entry) ? [] : [modelInfo(route, row, entry)]
        })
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
