import { createHash } from 'node:crypto'

import { codex, policy } from './core.mjs'
import { withRust } from './rust-core.mjs'
const labels = new Map(policy.timerLabels.map((key, i) => [key, i]))
function metric(usage, field) {
  const d = usage == null ? null : Object.getOwnPropertyDescriptor(usage, field)
  if (!d?.enumerable) return NaN
  // Delegate custom getters / nested serializers to the ordinary wire.
  if (d.get || typeof d.value === 'object' || typeof d.value === 'bigint') return
  return Number.isFinite(d.value) ? d.value : NaN
}

// A complete, retry-free frame goes through one binary call. Capture host
// fields before reserving the shared buffer, including any nested getters.
function complete(start, end, batch, outcome, events, reconnects, usage) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || typeof outcome !== 'string'
    || !Number.isSafeInteger(events) || !Number.isSafeInteger(reconnects)
    || (usage != null && (typeof usage !== 'object' || 'toJSON' in usage || Array.isArray(usage)))) return
  const input = metric(usage, 'input_tokens'), output = metric(usage, 'output_tokens')
  const cached = metric(usage, 'cached_input_tokens')
  if (input === undefined || output === undefined || cached === undefined) return
  for (const [at, kind, item] of batch) {
    if (!Number.isFinite(at) || !labels.has(kind) || !labels.has(item)) return
  }
  return withRust(wasm => {
    const ptr = wasm.reserve_input(Math.max(48, batch.length * 10)) >>> 0
    const view = new DataView(wasm.memory.buffer, ptr)
    for (let i = 0; i < batch.length; i++) {
      const slot = batch[i], offset = i * 10
      view.setFloat64(offset, slot[0], true)
      view.setUint8(offset + 8, labels.get(slot[1]))
      view.setUint8(offset + 9, labels.get(slot[2]))
    }
    if (!wasm.codex_timing(start, end, batch.length, input, output, cached)) throw new Error('Invalid timing frame')
    const first = view.getFloat64(8, true), model = view.getFloat64(16, true)
    const row = {
      firstEventMs: Number.isNaN(first) ? undefined : first,
      firstModelItemMs: Number.isNaN(model) ? undefined : model,
      outcome, elapsedMs: view.getFloat64(0, true), events, reconnectNotices: reconnects,
      observed429Retries: 0, observed503Retries: 0, announcedRetryMs: 0, observedRetryWindowMs: 0,
    }
    if (!Number.isNaN(view.getFloat64(24, true))) {
      row.totalInputTokens = view.getFloat64(24, true)
      row.outputTokens = view.getFloat64(32, true)
      if (!Number.isNaN(view.getFloat64(40, true))) row.cachedInputTokens = view.getFloat64(40, true)
    }
    return row
  })
}
const limit = policy.timingHistoryLimit
const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 16)

// These are CLI event timestamps. The CLI does not expose service-side queue/compute boundaries.
export function turnTimer(start, now = () => performance.now()) {
  let state, events = 0, reconnects = 0
  const batch = []
  const label = s => typeof s !== 'string' ? '' : s.length <= 64 ? s : s.slice(0, 64).toWellFormed()
  function flush(op, ...fields) {
    state = codex('timer', [op, start, state, batch, ...fields])
    batch.length = 0
  }
  return {
    get events() { return events },
    get reconnects() { return reconnects },
    reconnect() { reconnects++ },
    event(type, itemType) {
      events++
      const at = now()
      if (state?.track === false) return
      // The clock and event count include every notification. The first
      // occurrence of a label wins within a batch, so repeated or alternating
      // deltas can reuse their earlier timestamps. A retry always flushes.
      const kind = label(type), item = label(itemType)
      const last = batch.length - 1
      if (last >= 0 && batch[last][1] === kind && batch[last][2] === item) return
      if (last >= 1 && batch[last - 1][1] === kind && batch[last - 1][2] === item) return
      batch.push([at, kind, item])
      if (batch.length >= 64) flush('batch')
    },
    retry({ status, waitMs }) { flush('retry', now(), status, waitMs) },
    finish(outcome, events, reconnects, usage) {
      const end = now()
      if (!state) {
        const row = complete(start, end, batch, outcome, events, reconnects, usage)
        if (row) return row
      }
      // Rust returns a compact tuple. Keep the public result a fresh named
      // object, with optional fields present only for validated token counts.
      const [
        result, elapsedMs, count, reconnectNotices, observed429Retries, observed503Retries,
        announcedRetryMs, observedRetryWindowMs, first, model, tokens,
      ] = codex('timer', ['finish', start, state, batch, end, outcome, events, reconnects, usage])
      const row = {
        firstEventMs: first ?? undefined, firstModelItemMs: model ?? undefined,
        outcome: result, elapsedMs, events: count, reconnectNotices,
        observed429Retries, observed503Retries, announcedRetryMs, observedRetryWindowMs,
      }
      if (tokens) {
        const [input, output, cached] = tokens
        row.totalInputTokens = input
        row.outputTokens = output
        if (cached !== null) row.cachedInputTokens = cached
      }
      return row
    },
  }
}

// Use the host's local JSON backend. Coalesce writes while it is busy; model calls never wait on storage.
export function turnTimingSink(ctx) {
  let opened, writing, disposed = false
  let pending = [], history = []
  async function writePending() {
    const profile = ctx.get?.('profileContext')?.dir
    if (typeof profile !== 'string' || !profile) return false
    const kv = ctx.get?.('storage')?.backend.get('json')?.kv
    if (!kv) return false
    if (!opened) {
      const unit = await kv.open({ name: 'codex_timing_' + fingerprint(profile), version: 1, tables: [], hasGlobal: true })
      try {
        const { global } = await unit.loadAll()
        if (Array.isArray(global)) history = global.slice(-limit)
        opened = unit
      } catch (error) {
        await unit.close()
        throw error
      }
    }
    while (pending.length) {
      history = history.concat(pending).slice(-limit)
      pending = []
      await opened.setGlobal(history)
    }
    return true
  }
  function schedule() {
    if (writing) return
    writing = writePending().then(available => {
      writing = undefined
      if (available && pending.length) schedule()
    }, () => { writing = undefined })
  }
  ctx.effect?.(() => async () => {
    disposed = true
    while (writing) await writing
    await opened?.close()
  })
  return (metrics, sessionId, fast) => {
    if (disposed) return
    const row = { ...metrics, at: Date.now(), fast,
      ...(typeof sessionId === 'string' && sessionId ? { session: fingerprint(sessionId) } : {}) }
    try { ctx.logger?.info?.('codex-cli timing %o', row) } catch {}
    pending.push(row)
    if (pending.length > limit) pending.shift()
    schedule()
  }
}
