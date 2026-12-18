import { createHash } from 'node:crypto'
import { validEffort, validModel } from './model.mjs'

const flagsByAgent = {
  dsh: ['--profile', 'acp'],
  gemini: ['--acp'],
  opencode: ['acp'],
  codebuddy: ['--acp'],
  workbuddy: ['--acp'],
}

const list = value => Array.isArray(value) ? value : []
const choices = option => list(option.options).flatMap(item => Array.isArray(item?.options) ? item.options : [item])
const sensitive = /@(?!\d+$)|:\/\/|(?:^|[ /:])(?:sk-|gh[pors]_|github_pat_|Bearer |eyJ[A-Za-z0-9_-]{12})/i
const safeId = value => validModel(value) && !sensitive.test(value)
const safeLabel = value => typeof value === 'string' &&
  /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+:/()[\]\-]{0,99}$/u.test(value) && !sensitive.test(value)

// ACP reports dependent settings for the currently selected model only.
// Never infer a reasoning level from a mode, speed, or context selector.
const levelKey = /^(?:(?:thought|thinking|reasoning)[_-]?level|reasoning[_-]?effort)$/i
function reasoningOption(config) {
  const matches = config.filter(o => o?.type === 'select' && typeof o.id === 'string' &&
    typeof (o.category ?? o.id) === 'string' && levelKey.test(o.category ?? o.id))
  if (matches.length !== 1) return
  const [option] = matches
  if (!option.id || option.id.length > 200 || config.some(o => o !== option && o?.id === option.id)) return
  const levels = new Map()
  for (const item of choices(option)) {
    const id = item?.value
    if (!validEffort(id) || sensitive.test(id)) continue
    if (levels.has(id) || levels.size >= 32) return
    levels.set(id, { id, name:safeLabel(item.name) ? item.name : id })
  }
  if (!levels.size) return
  const reasoning = { efforts:[...levels.values()] }
  if (levels.has(option.defaultValue)) reasoning.defaultEffort = option.defaultValue
  const current = levels.has(option.currentValue) ? option.currentValue : undefined
  return { configId:option.id, reasoning, current }
}

// A generic speed setting can include paid tiers other than Fast. Only map
// a clearly named boolean or an unambiguous normal/Fast pair to a switch.
function fastOption(config) {
  const named = id => /^fast(?:[_-]?mode)?$/i.test(id)
  const matches = config.filter(o => typeof o?.id === 'string' &&
    (o.category === 'speed' || (o.category == null && (o.id === 'speed' || named(o.id)))))
  if (matches.length !== 1) return
  const [option] = matches
  const { id:configId, currentValue, type } = option
  if (!configId || configId.length > 200 || config.some(o => o !== option && o?.id === configId)) return
  if (type === 'boolean' && named(configId) && typeof currentValue === 'boolean') {
    return { configId, type, current:currentValue, on:true, off:false }
  }
  if (type !== 'select') return
  const values = choices(option).map(item => item?.value)
  if (values.length !== 2 || values.some(value => typeof value !== 'string')) return
  const on = values.find(value => /^fast$/i.test(value))
  const off = values.find(value => /^(?:normal|default|standard)$/i.test(value))
  if (!on || !off || !values.includes(currentValue)) return
  return { configId, type, current:currentValue === on, on, off }
}

// Both the picker and session setup use the same mapping. ACP values can be
// opaque provider tuples. A portable name must resolve uniquely in the new
// session and must never shadow a real ID.
function modelOptions(session) {
  const config = list(session.configOptions)
  const option = config.find(o => o?.type === 'select' && o.id &&
    typeof o.id === 'string' && (o.category === 'model' || (!o.category && o.id === 'model')))
  const legacy = session.models
  const current = option ? option.currentValue : legacy?.currentModelId
  const entries = option
    ? choices(option)
    : list(legacy?.availableModels).map(item => ({ value:item?.modelId, name:item?.name }))
  if (!option && safeId(current) && !entries.some(item => item.value === current)) entries.push({ value:current })
  const values = new Map(), names = new Map()
  for (const item of entries) {
    if (typeof item?.value !== 'string' || !item.value) continue
    values.set(item.value, item)
    if (typeof item.name === 'string') names.set(item.name, names.has(item.name) ? null : item)
  }
  // Distinguish a listed ID from a manual alias, even if the next
  // session uses the old ID as a different model's display name.
  const listed = new Map()
  const alias = name => 'acp-alias:' + createHash('sha256').update(name).digest('hex')
  for (const item of values.values()) {
    const { value, name } = item
    const unique = safeLabel(name) && names.get(name) === item
    const direct = safeId(value) && !value.startsWith('acp-alias:')
    if (!direct && (!unique || (values.has(name) && values.get(name) !== item))) continue
    const id = direct ? value : alias(name)
    listed.set(id, { item, label:unique ? name : id })
  }
  const resolve = (id, fromCatalog) => fromCatalog ? listed.get(id)?.item : values.get(id) || names.get(id)
  function snapshot(selected = current) {
    const models = []
    let active = ''
    for (const [id,{item,label}] of listed) {
      if (models.length >= 200 && item.value !== selected) continue
      if (item.value === selected) active = id
      if (models.length >= 200) models.pop()
      models.push({id, label})
    }
    return { current:active, models }
  }
  return { configId:option?.id, current, resolve, snapshot, level:reasoningOption(config),
    speed:fastOption(config), legacy:!option && !!legacy }
}

const sameSpeedSelector = (a, b) => a?.configId === b?.configId && a?.on === b?.on && a?.off === b?.off

export function acp(io, { agent, cwd, model, fromCatalog, effort, fast }) {
  const calls = new Map()
  let catalog, legacy, activeValue, level, speed, pinned
  let modelRevision = 0, settingsRevision = 0, effortRevision = 0
  let running = false
  function observe(options, selected = options.current) {
    const next = options.snapshot(selected)
    if (activeValue !== selected || catalog?.current !== next.current) modelRevision++
    catalog = next
    activeValue = selected
    legacy = options.legacy
    // An empty legacy set_model acknowledgment gives no evidence that the
    // new model supports the previous one's settings.
    const row = selected === options.current && catalog.models.find(item => item.id === catalog.current)
    const nextLevel = row ? options.level : undefined
    const nextSpeed = row ? options.speed : undefined
    // Either setting can emit an update before its acknowledgment. Keep
    // expected transitions valid, but remember withdrawals and reversals
    // even if another notification restores the original value.
    const levelReplaced = level?.configId !== nextLevel?.configId
    const speedReplaced = !sameSpeedSelector(speed, nextSpeed)
    const speedReversed = speed && speed.current !== nextSpeed?.current && nextSpeed?.current !== fast
    if (levelReplaced || level?.current !== nextLevel?.current || speedReplaced || speedReversed) settingsRevision++
    const targetChanged = level?.current === effort &&
      (nextLevel?.current !== effort || speedReplaced || speed?.current !== nextSpeed?.current)
    if (levelReplaced || targetChanged || (speed && speedReplaced) || speedReversed) effortRevision++
    level = nextLevel
    speed = nextSpeed
    if (level) row.reasoning = level.reasoning
    if (level?.current) catalog.effort = level.current
    if (speed) row.fast = speed.current
  }
  function setModel(session, ready) {
    const options = modelOptions(session)
    observe(options)
    const initial = catalog
    if (!model) return ready()
    const chosen = validModel(model) && options.resolve(model, fromCatalog)
    if (!chosen) throw new Error('助手未提供唯一匹配的模型，请检查模型 ID 或留空')
    const { value } = chosen
    if (value === options.current) return ready()
    const { configId } = options
    const params = configId ? { configId, value } : { modelId:value }
    const method = configId ? 'session/set_config_option' : 'session/set_model'
    io.request(method, { sessionId:io.session, ...params }, result => {
      if (result?.models || (configId && result?.configOptions)) {
        const next = modelOptions(result)
        if (next.current !== value) throw new Error('助手未切换到所选模型，请重新选择')
        observe(next)
      } else if (catalog === initial) {
        // Legacy ACP servers send an empty success response.
        observe(options, value)
      } else if (activeValue !== value || catalog.current !== options.snapshot(value).current) {
        throw new Error('助手未切换到所选模型，请重新选择')
      }
      ready()
    })
  }
  function init(text) {
    const params = { protocolVersion: 1, clientInfo: { name: 'dsh-agent-workbench', version: '1.0.0' },
      clientCapabilities: { session:{ configOptions:{ boolean:{} } } } }
    io.request('initialize', params, result => {
      if (result.protocolVersion !== 1) throw new Error('助手不支持 ACP v1')
      const caps = result.agentCapabilities || {}
      const sessionId = io.session
      let method = 'session/new'
      if (sessionId) {
        if (caps.sessionCapabilities?.resume) method = 'session/resume'
        else if (caps.loadSession) method = 'session/load'
        else throw new Error('该助手版本不支持恢复历史，请新建聊天')
      }
      io.request(method, { cwd, mcpServers: [], ...(sessionId && { sessionId }) }, session => {
        io.sessionReady(session.sessionId ?? sessionId)
        setModel(session, () => prompt(text))
      })
    })
  }
  function prompt(text) {
    const explicitEffort = effort !== undefined && effort !== ''
    if (fast !== undefined && typeof fast !== 'boolean') throw new Error('快速模式设置无效')
    // A catalog selection belongs to the same model on every turn, even
    // when no effort is selected. Manual aliases need not equal an ACP ID.
    const sameModel = () => activeValue === pinned.value && catalog.current === pinned.id
    if (explicitEffort || fast !== undefined || (fromCatalog && model)) {
      pinned ??= { value:activeValue, id:fromCatalog && model ? model : catalog.current }
      if (!sameModel()) throw new Error('助手模型已更改，请重新选择')
    }
    if (!explicitEffort) return setSpeed(text)
    if (!validEffort(effort) || !level?.reasoning.efforts.some(item => item.id === effort)) {
      throw new Error('当前模型不支持所选推理等级，请重新选择')
    }
    if (level.current === effort) return setSpeed(text)
    const { configId } = level
    const revision = modelRevision
    const effortBefore = effortRevision, initial = catalog
    io.request('session/set_config_option', { sessionId:io.session, configId, value:effort }, result => {
      // Never let a stale reply overwrite an intervening model notification,
      // even when the agent switched back before the reply arrived.
      if (revision !== modelRevision) throw new Error('助手模型已更改，请重新选择')
      const next = modelOptions(result || {})
      if (effortBefore !== effortRevision || (catalog !== initial && level?.current === effort &&
          (!sameSpeedSelector(speed,next.speed) || speed?.current !== next.speed?.current))) {
        throw new Error('助手推理等级或速度选项已更改，请重新选择')
      }
      observe(next)
      if (!sameModel() || level?.configId !== configId || level.current !== effort) {
        throw new Error('助手未确认所选模型和推理等级，请重新选择')
      }
      setSpeed(text)
    })
  }
  function setSpeed(text) {
    if (fast === undefined) return submit(text)
    if (!speed) throw new Error('当前模型或推理等级不支持快速模式，请重新选择')
    if (speed.current === fast) return submit(text)
    const { configId, type, on, off } = speed
    const params = { sessionId:io.session, configId, value:fast ? on : off }
    if (type === 'boolean') params.type = type
    const modelBefore = modelRevision, settingsBefore = settingsRevision
    const changed = () => modelBefore !== modelRevision || settingsBefore !== settingsRevision
    io.request('session/set_config_option', params, result => {
      if (changed()) throw new Error('助手模型、推理等级或速度选项已更改，请重新选择')
      observe(modelOptions(result || {}))
      if (changed() || speed?.current !== fast) {
        throw new Error('助手未确认所选模型、推理等级和快速模式，请重新选择')
      }
      submit(text)
    })
  }
  function submit(text) {
    running = true
    calls.clear()
    io.request('session/prompt', { sessionId: io.session, prompt: [{ type: 'text', text }] }, result => {
      running = false
      const stop = result?.stopReason
      const errors = { max_tokens: '已达到输出长度上限', max_turn_requests: '已达到工具调用上限',
        refusal: '助手拒绝了此请求', cancelled: '助手已取消操作' }
      if (stop !== 'end_turn') return io.done(new Error(errors[stop] || '助手未正常结束本轮'))
      io.done()
    }, true)
  }
  function permission({ id, params }) {
    const tool = params.toolCall
    const { title, rawInput, locations, kind, content, tooLarge } = { ...calls.get(tool?.toolCallId), ...tool }
    const reply = option => io.write({ jsonrpc: '2.0', id, result: {
      outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
    } })
    const once = params.options?.find(o => o.kind === 'allow_once')
    const deny = params.options?.find(o => o.kind === 'reject_once')
    if (!once || !once.optionId || !title || tooLarge || (rawInput == null && !locations?.length && !content?.length)) {
      io.report('status', '审批信息不足或未提供单次授权，已拒绝。请在终端中确认。')
      return reply(deny)
    }
    const details = { kind, rawInput, locations, content }
    io.ask(id, title + '\n' + JSON.stringify(details, null, 2), (allowed, cancelled) =>
      reply(cancelled ? undefined : allowed ? once : deny))
  }
  function receive(frame) {
    const { method, params, id } = frame
    if (method === '$/cancel_request') return io.revoked(params?.id)
    const same = running && params?.sessionId === io.session
    if (id !== undefined && method) {
      if (same && method === 'session/request_permission') return permission(frame)
      io.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported request' } })
      return
    }
    // session/load replays prior messages before its response; they are
    // already in the workbench transcript and do not belong to this turn.
    if (method !== 'session/update' || !catalog || params?.sessionId !== io.session) return
    const u = params.update
    if (u?.sessionUpdate === 'config_option_update') {
      // A complete replacement, including when the CLI is idle.
      const next = modelOptions(u)
      if (legacy && !next.configId && !u.models) {
        // A legacy model list is independent of configOptions, but a new
        // options snapshot without model identity cannot attest to settings.
        if (level || speed) {
          settingsRevision++
          effortRevision++
        }
        level = speed = undefined
        delete catalog.effort
        for (const item of catalog.models) {
          delete item.reasoning
          delete item.fast
        }
        return
      }
      observe(next)
      return
    }
    if (!same) return
    if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      io.report('text', u.content.text)
    } else if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
      if (u.status === 'completed' || u.status === 'failed') calls.delete(u.toolCallId)
      else {
        if (!calls.has(u.toolCallId) && calls.size >= 128) throw new Error('同时待处理的工具请求过多')
        const entry = { ...calls.get(u.toolCallId), ...u }
        calls.set(u.toolCallId, JSON.stringify(entry).length > 10000 ? { tooLarge: true } : entry)
      }
      if (u.title) io.report('tool', u.title)
    }
  }
  function cancel() {
    if (!running) return false
    io.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: io.session } })
    return true
  }
  function models() {
    return catalog ? structuredClone(catalog) : { current:'', models:[] }
  }
  return { flags: flagsByAgent[agent], init, prompt, receive, cancel, models }
}
