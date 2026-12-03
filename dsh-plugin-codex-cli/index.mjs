import { turnTimingSink } from './timing.mjs'
import { readModelPicker } from './picker.mjs'
import { installSkillEvidence } from './skill-evidence.mjs'
import { failure, fastServiceTier, loadRawCatalog, streamCodex } from './transport.mjs'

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

  function register(route, name, fast = false) {
    async function models(signal) {
      const rows = await catalog(signal)
      return fast ? rows.filter(row => row.serviceTiers?.some(tier => tier.id === fastServiceTier)) : rows
    }
    async function lookup(id, signal) {
      const rows = await models(signal)
      // Old saved sessions may reference the v0.1 recommended-model alias.
      const row = id === 'default' ? (rows.find(m => m.isDefault) ?? rows[0]) : rows.find(m => m.model === id)
      if (!row) throw failure('UNKNOWN_MODEL', name + ' does not offer model ' + id + '.')
      return row
    }
    async function resolve(id, signal) {
      const row = await lookup(id, signal)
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
      return {
        model: info,
        stream: options => streamCodex({
          ...options,
          model: row.model,
          reasoningEffort: options.reasoningEffort ?? info.reasoning?.defaultEffort,
        }, {
          onTurnTiming: metrics => recordTiming(metrics, options.sessionId, fast),
          executable, modelEntry, fast, turnIdleMs, inputModalities: info.inputModalities, readImage, imageHandle,
          botSkillNames: options.sessionId ? ctx.get?.('botSkillCatalog')?.namesFor(options.sessionId) : undefined,
        }),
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
        const rows = await models()
        // Preserve the CLI picker on versions without a working debug catalog.
        // It remains possible to list models even if exact execution is unavailable.
        const needsRaw = rows.some(row => !Array.isArray(row.inputModalities) || row.inputModalities.includes('image'))
        const entries = needsRaw ? await rawCatalog().catch(() => []) : []
        return rows.map(row => modelInfo(route, row, entries.find(entry => entry.slug === row.model)))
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
