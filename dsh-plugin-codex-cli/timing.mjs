import { createHash } from 'node:crypto'

import { codex, policy } from './core.mjs'
const limit = policy.timingHistoryLimit
const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 16)

// These are CLI event timestamps. The CLI does not expose service-side queue/compute boundaries.
export function turnTimer(start, now = () => performance.now()) {
  let state, events=0, reconnects=0
  const batch=[]
  const label = s => typeof s !== 'string' ? '' : s.length<=64 ? s : s.slice(0,64).toWellFormed()
  function flush(op, fields) {
    state = codex('timer',{op,start,state,batch,...fields})
    batch.length=0
  }
  return {
    get events() { return events },
    get reconnects() { return reconnects },
    reconnect() { reconnects++ },
    event(type, itemType) {
      events++
      const at=now()
      if (state?.track === false) return
      // Replays of an adjacent label cannot change an earlier first-event
      // timestamp. A retry always flushes first and starts a new window.
      const prev=batch.at(-1)
      if (prev && prev[1]===type && prev[2]===itemType) return
      batch.push([at,label(type),label(itemType)])
      if (batch.length >= 64) flush('batch')
    },
    retry({ status, waitMs }) { flush('retry',{at:now(),status,waitMs}) },
    finish(outcome, events, reconnects, usage) {
      const row = codex('timer', { op: 'finish', start, state, batch, at: now(), outcome, events, reconnects, usage })
      return { firstEventMs: undefined, firstModelItemMs: undefined, ...row }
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
