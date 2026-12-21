import { isAbsolute } from 'node:path'
import { runAccountCommand } from './account-command.mjs'
import { openPipe } from './pipe.mjs'
import { limits } from './runtime.mjs'

import { rustCall } from '../rust-core.mjs'
const policy = (op, args) => rustCall('workbench.accounts.' + op, args)
const errorState = () => policy('probeError')
const probes = policy('probe')

// Reuse the chat transport for its process-group/Windows Job lifetime, without
// constructing a chat, submitting a prompt, starting a thread or accepting tools.
export async function exchange(entry, { cwd, signal }, task) {
  if (signal?.aborted) throw new Error('检测已取消')
  let pending, seq = 0, failed = false
  function fail() {
    failed = true
    pending?.reject(new Error('账户查询未完成'))
  }
  const spec = probes[entry.id]
  const pipe = openPipe({ ...entry, cwd }, spec.flags, frame => {
    if (!pending || failed) return
    const reply = frame.response
    const route = policy('probeReply', {
      agent: entry.id, seq, kind: frame.type, requestId: reply?.request_id, subtype: reply?.subtype,
      controlResult: !!reply?.response, id: frame.id, method: frame.method, error: !!frame.error, result: !!frame.result,
    })
    if (route === 'control') return pending.resolve(reply.response)
    if (route === 'result') return pending.resolve(frame.result)
    if (route === 'fail') fail()
  }, fail)
  async function request({ method, params, timeout }) {
    if (failed) throw new Error('连接已关闭')
    const timer = setTimeout(fail, timeout)
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject }
        const id = ++seq
        pipe.write(entry.id === 'claude'
          ? { type:'control_request', request_id:String(id), request:{ subtype:method, ...params } }
          : { jsonrpc:'2.0', id, method, params })
      })
    } finally {
      clearTimeout(timer)
      pending = null
    }
  }
  signal?.addEventListener('abort', fail, {once:true})
  try {
    const init = await request(spec.init)
    if (spec.ready) pipe.write(spec.ready)
    return await task(request, init, spec)
  } finally {
    signal?.removeEventListener('abort', fail)
    pipe.close()
    await pipe.drained
  }
}

async function probeCodex(entry, options) {
  const deadline = options.deadline ?? (performance.now() + limits.probeMs)
  return exchange(entry, options, async (request, init, spec) => {
    const { account, requiresOpenaiAuth } = await request(spec.auth)
    const agent = entry.id
    const auth = { requiresOpenaiAuth, account: account && {
      type: account.type, email: account.email, planType: account.planType,
    } }
    const { result, quota } = policy('auth', { agent, auth, usage: options.usage, remaining: deadline - performance.now() })
    if (!quota) return result
    let usage
    try {
      const { rateLimits, rateLimitsByLimitId } = await request(quota)
      usage = { rateLimits, rateLimitsByLimitId: { codex: rateLimitsByLimitId?.codex } }
    } catch { /* quota is optional */ }
    return { ...result, ...policy('usage', { agent, usage }) }
  })
}

function safeClaude(entry) {
  return { ...entry, env:{ ...entry.env, ...probes.claude.env } }
}

export function inspectClaude(entry, options, task) {
  return exchange(safeClaude(entry), options, task)
}

async function probeClaude(entry, options) {
  const { auth: args, authMs: timeout } = probes.claude
  const { code, stdout } = await runAccountCommand(safeClaude(entry), args, { ...options, timeout })
  const { loggedIn, authMethod, email, subscriptionType } = JSON.parse(stdout)
  const agent = entry.id
  const { result, quota } = policy('auth', {
    agent, code, auth: { loggedIn, authMethod, email, subscriptionType }, usage: options.usage,
  })
  if (!quota) return result
  let usage
  try {
    usage = await inspectClaude(entry, options, async (request, init) => {
      if (!policy('same', { email, observed: init.account?.email })) return
      const { rate_limits } = await request(quota)
      return Object.fromEntries(Object.entries(rate_limits).map(([key, value]) => [
        key, { utilization:value?.utilization, resetsAt:typeof value?.resets_at === 'string' ? Date.parse(value.resets_at) : undefined }
      ]))
    })
  } catch { /* keep authoritative auth status */ }
  return { ...result, ...policy('usage', { agent, usage }) }
}

export async function probePrimary(entry, options) {
  try {
    if (!entry.env || !isAbsolute(entry.command) || !isAbsolute(options.cwd)) return errorState()
    if (entry.id === 'codex') return await probeCodex(entry, options)
    if (entry.id === 'claude') return await probeClaude(entry, options)
    return { state:'unknown' }
  } catch { return errorState() }
}
