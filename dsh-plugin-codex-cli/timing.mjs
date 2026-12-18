import { createHash } from 'node:crypto'

const limit = 64
const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 16)

// These are CLI event timestamps. The CLI does not expose service-side queue/compute boundaries.
export function turnTimer(start, now = () => performance.now()) {
  let firstEventMs, firstModelItemMs, events = 0, reconnects = 0
  let announcedMs = 0, coveredMs = 0, windowStart, windowEnd
  let retries429 = 0, retries503 = 0
  function closeWindow(at) {
    if (windowStart === undefined) return
    coveredMs += Math.max(0, Math.min(at, windowEnd) - windowStart)
    windowStart = undefined
  }
  return {
    get events() { return events },
    get reconnects() { return reconnects },
    reconnect() { reconnects++ },
    event(type, itemType) {
      events++
      const at = now()
      firstEventMs ??= Math.round(at - start)
      if (type.startsWith('item.') || type.startsWith('item/')) {
        if (itemType === 'agent_message' || itemType === 'agentMessage' || itemType === 'reasoning' ||
            type.startsWith('item/agentMessage/') || type.startsWith('item/reasoning/')) {
          firstModelItemMs ??= Math.round(at - start)
        }
        closeWindow(at)
      }
      if (type === 'turn.completed' || type === 'turn.failed' || type === 'turn/completed') closeWindow(at)
    },
    retry({ status, waitMs }) {
      const at = now()
      closeWindow(at)
      windowStart = at
      windowEnd = at + waitMs
      announcedMs += waitMs
      if (status === 429) retries429++
      else if (status === 503) retries503++
    },
    finish(outcome, events, reconnects, usage) {
      const at = now()
      closeWindow(at)
      const valid = value => Number.isSafeInteger(value) && value >= 0
      const hasUsage = valid(usage?.input_tokens) && valid(usage?.output_tokens)
      const cached = usage?.cached_input_tokens
      return {
        ...(hasUsage ? { totalInputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : {}),
        ...(hasUsage && valid(cached) && cached <= usage.input_tokens ? { cachedInputTokens: cached } : {}),
        outcome, elapsedMs: Math.round(at - start), firstEventMs, firstModelItemMs,
        events, reconnectNotices: reconnects, observed429Retries: retries429, observed503Retries: retries503,
        announcedRetryMs: announcedMs, observedRetryWindowMs: Math.round(coveredMs),
      }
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
