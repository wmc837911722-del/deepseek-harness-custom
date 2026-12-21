import { isAbsolute } from 'node:path'
import { runAccountCommand } from './account-command.mjs'
import { openPipe } from './pipe.mjs'

import { rustCall } from '../rust-core.mjs'
const policy = (op, args) => rustCall('workbench.accounts.' + op, args)
const errorState = () => ({ state:'error', detail:'未能读取本机登录状态，请检查 CLI 版本或稍后刷新' })

// Reuse the chat transport for its process-group/Windows Job lifetime, without
// constructing a chat, submitting a prompt, starting a thread or accepting tools.
export async function exchange(entry, { cwd, signal }, flags, task) {
  if (signal?.aborted) throw new Error('检测已取消')
  let pending, seq = 0, failed = false
  function fail() {
    failed = true
    pending?.reject(new Error('账户查询未完成'))
  }
  const claude = entry.id === 'claude'
  const pipe = openPipe({ ...entry, cwd }, flags, frame => {
    if (!pending || failed) return
    if (claude) {
      const r = frame.response
      if (frame.type !== 'control_response' || r?.request_id !== String(seq)) return
      return r.subtype === 'success' && r.response ? pending.resolve(r.response) : fail()
    }
    if (frame.method || frame.id !== seq) return
    return !frame.error && frame.result ? pending.resolve(frame.result) : fail()
  }, fail)
  async function request(method, params, timeout = 5000) {
    if (failed) throw new Error('连接已关闭')
    const timer = setTimeout(fail, timeout)
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject }
        const id = ++seq
        pipe.write(claude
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
    const init = await request('initialize', claude ? { hooks:null } :
      { clientInfo:{ name:'dsh_agent_workbench', version:'1.0.0' } }, claude?3500:5500)
    if (!claude) pipe.write({ method:'initialized', params:{} })
    return await task(request, init)
  } finally {
    signal?.removeEventListener('abort', fail)
    pipe.close()
    await pipe.drained
  }
}

async function probeCodex(entry, options) {
  const { codex } = policy('probe')
  return exchange(entry, options, codex.flags, async request => {
    const auth = await request('account/read', { refreshToken:false }, 1800)
    const agent = entry.id
    const result = policy('auth', { agent, auth })
    if (!options.usage || result.state !== 'connected') return result
    let usage
    try { usage = await request('account/rateLimits/read', undefined, 4300) }
    catch { /* quota is optional */ }
    return { ...result, ...policy('usage', { agent, usage }) }
  })
}

function safeClaude(entry) {
  const { claude } = policy('probe')
  return { ...entry, env:{ ...entry.env, ...claude.env } }
}

export function inspectClaude(entry, options, task) {
  return exchange(safeClaude(entry), options, policy('probe').claude.flags, task)
}

async function probeClaude(entry, options) {
  const { code, stdout } = await runAccountCommand(safeClaude(entry), policy('probe').claude.auth, { ...options, timeout:3400 })
  const auth = JSON.parse(stdout)
  const agent = entry.id
  const result = policy('auth', { agent, code, auth })
  if (!options.usage || result.state !== 'connected') return result
  let usage
  try {
    usage = await inspectClaude(entry, options, async (request, init) => {
      if (!policy('same', { email:auth.email, observed:init.account?.email })) return
      const { rate_limits } = await request('get_usage', {}, 3400)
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
