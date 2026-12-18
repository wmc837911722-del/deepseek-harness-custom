import { isAbsolute } from 'node:path'
import { runAccountCommand } from './account-command.mjs'
import { openPipe } from './pipe.mjs'

const unavailable = '暂时无法获取该账号的额度'
const plans = new Set(['free','go','plus','pro','prolite','team','enterprise','business','edu','max','ultra'])
const errorState = () => ({ state:'error', detail:'未能读取本机登录状态，请检查 CLI 版本或稍后刷新' })

function connected(email, plan) {
  const result = { state:'connected' }
  // Never forward display names, organization identifiers, arbitrary plan
  // strings, token sources or the CLI's raw response.
  const address = typeof email === 'string' && email.length <= 254 &&
    /^([a-z\d])[a-z\d._%+-]{0,63}@((?:[a-z\d-]{1,63}\.)+[a-z]{2,63})$/i.exec(email)
  if (address) result.identity = address[1] + '***@' + address[2]
  if (typeof plan === 'string' && plans.has(plan.toLowerCase())) result.plan = plan.toLowerCase()
  return result
}

function window(minutes, percent, resetsAt) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0 ||
      !Number.isFinite(percent) || percent < 0 || percent > 100) return
  const item = { minutes, percent }
  if (Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8640000000000000) item.resetsAt = resetsAt
  return item
}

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
  return exchange(entry, options, ['--no-daemon','app-server','--stdio'], async request => {
    const { account, requiresOpenaiAuth } = await request('account/read', { refreshToken:false }, 1800)
    if (account === null) {
      if (requiresOpenaiAuth === false) return { state:'configured', detail:'当前提供商无需 OpenAI 登录' }
      if (requiresOpenaiAuth === true) return { state:'signedOut' }
    }
    if (account?.type === 'apiKey') return { state:'configured', detail:'已配置 API 密钥，未验证用量' }
    if (account?.type === 'amazonBedrock') return { state:'configured', detail:'已配置 Amazon Bedrock' }
    if (account?.type !== 'chatgpt') return { state:'unknown' }
    const result = connected(account.email, account.planType)
    if (!options.usage) return result
    try {
      const data = await request('account/rateLimits/read', undefined, 4300)
      const limits = data.rateLimitsByLimitId?.codex ?? data.rateLimits
      const usage = [limits?.primary, limits?.secondary].map(w =>
        window(w?.windowDurationMins, w?.usedPercent, Number.isSafeInteger(w?.resetsAt) ? w.resetsAt * 1000 : null)
      ).filter(Boolean)
      if (usage.length) return { ...result, usage }
    } catch { /* quota is optional */ }
    return { ...result, detail:unavailable }
  })
}

function safeClaude(entry) {
  return { ...entry, env:{ ...entry.env, CLAUDE_CODE_SAFE_MODE:'1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1', DISABLE_AUTOUPDATER:'1' } }
}

export function inspectClaude(entry, options, task) {
  const flags = ['--safe-mode','--print','--input-format','stream-json','--output-format','stream-json',
    '--verbose','--no-session-persistence','--strict-mcp-config','--tools','']
  return exchange(safeClaude(entry), options, flags, task)
}

async function probeClaude(entry, options) {
  const safe = safeClaude(entry)
  const { code, stdout } = await runAccountCommand(safe, ['auth','status','--json'], { ...options, timeout:3400 })
  const auth = JSON.parse(stdout)
  if (auth?.loggedIn === false && (code === 1 || code === 0)) return { state:'signedOut' }
  if (code !== 0 || auth?.loggedIn !== true) return errorState()
  if (['api_key','api_key_helper','third_party','oauth_token'].includes(auth.authMethod)) {
    return { state:'configured', detail:'已配置 CLI 认证，未验证订阅用量' }
  }
  if (auth.authMethod !== 'claude.ai') return { state:'unknown' }
  const result = connected(auth.email, auth.subscriptionType)
  if (!options.usage) return result
  try {
    // Experimental SDK control message. Do not fall back to sending /usage
    // as a prompt. Older CLIs may not implement this request or safe mode.
    const usage = await inspectClaude(entry, options, async (request, init) => {
      if (auth.email && auth.email !== init.account?.email) return []
      const { rate_limits:limits } = await request('get_usage', {}, 3400)
      return [[300, limits?.five_hour], [10080, limits?.seven_day]].map(([minutes,w]) =>
        window(minutes, w?.utilization, typeof w?.resets_at === 'string' ? Date.parse(w.resets_at) : null)
      ).filter(Boolean)
    })
    if (usage.length) return { ...result, usage }
  } catch { /* keep the authoritative auth status */ }
  return { ...result, detail:unavailable }
}

export async function probePrimary(entry, options) {
  try {
    if (!entry.env || !isAbsolute(entry.command) || !isAbsolute(options.cwd)) return errorState()
    if (entry.id === 'codex') return await probeCodex(entry, options)
    if (entry.id === 'claude') return await probeClaude(entry, options)
    return { state:'unknown' }
  } catch { return errorState() }
}
