import { randomUUID } from 'node:crypto'
import { validEffort } from './model.mjs'

// Claude Agent SDK's bidirectional stream-json protocol, without an SDK dependency.
export function claude(io, { model, effort = '', fast }) {
  if (fast!==undefined && (typeof fast!=='boolean'||!model)) throw new Error('无效的快速模式')
  if (effort !== '' && (!validEffort(effort) || effort !== effort.toLowerCase())) throw new Error('无效的推理等级')
  const flags = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--include-partial-messages', '--permission-mode', 'default', '--permission-prompt-tool', 'stdio']
  if (model) flags.push('--model', model)
  if (effort) flags.push('--effort', effort)
  if (io.session) flags.push('--resume', io.session)

  let running = false
  let streaming = false
  let hasText = false
  let matches
  function init(text) {
    io.request('initialize', { hooks: null }, result => {
      if (fast===undefined) return send(text)
      const offered=Array.isArray(result?.models) && result.models.filter(item=>
        item && !item.hidden && (item.resolvedModel || item.value)===model)
      if (!offered || !offered.some(item=>item.supportsFastMode===true)) {
        throw new Error('Claude 未确认该模型支持快速模式，已阻止发送')
      }
      matches=value=>value===model || offered.some(item=>item.value===value)
      // This setting belongs only to the running SDK process. Never write
      // the account's settings file or send a slash command to the model.
      io.request('apply_flag_settings',{settings:{fastMode:fast}},()=>prompt(text))
    })
  }
  function prompt(text) {
    if (fast===undefined) return send(text)
    io.request('get_settings',{},result=>{
      if (result?.effective?.fastMode!==fast || !matches(result.applied?.model) ||
          (effort && result.applied?.effort!==effort)) {
        throw new Error('Claude 未确认所选模型、推理等级或速度，已阻止发送')
      }
      send(text)
    })
  }
  function send(text) {
    running = true
    streaming = hasText = false
    io.write({ type: 'user', session_id: io.session || '', parent_tool_use_id: null,
      message: { role: 'user', content: text } })
  }
  function control({ request_id: id, request: r }) {
    const reply = response => io.write({ type: 'control_response', response: { request_id: id, ...response } })
    if (!running || r?.subtype !== 'can_use_tool' || typeof r.tool_name !== 'string' || !r.input) {
      return reply({ subtype: 'error', error: 'Unsupported control request' })
    }
    const deny = { behavior: 'deny', message: '用户未授权本次操作' }
    if (r.tool_name === 'AskUserQuestion' || r.tool_name === 'ExitPlanMode') {
      io.report('status', '该操作需要交互输入或修改权限模式，请在 Claude 原生终端中继续')
      return reply({ subtype: 'success', response: deny })
    }
    io.ask(id, r.tool_name + '\n' + JSON.stringify(r.input, null, 2), allowed => {
      reply({ subtype: 'success', response: allowed ? { behavior: 'allow', updatedInput: r.input } : deny })
    })
  }
  function report(text) {
    if (text) {
      io.report('text', text)
      hasText = true
    }
  }
  function receive(frame) {
    if (frame.type === 'control_request') return control(frame)
    if (frame.type === 'control_cancel_request') return io.revoked(frame.request_id)
    if (!running || frame.parent_tool_use_id) return
    if (frame.session_id && ['system', 'assistant', 'result'].includes(frame.type)) io.sessionReady(frame.session_id)

    if (frame.type === 'stream_event') {
      const e = frame.event
      if (e?.type === 'message_start') streaming = false
      if (e?.delta?.type === 'text_delta') {
        streaming = true
        report(e.delta.text)
      }
    }
    if (frame.type === 'assistant') {
      for (const part of frame.message?.content || []) {
        if (part.type === 'text' && !streaming) report(part.text)
        if (part.type === 'tool_use') io.report('tool', part.name)
      }
    }
    if (frame.type === 'result') {
      running = false
      if (frame.is_error || frame.subtype !== 'success') {
        return io.done(new Error(frame.errors?.[0] || frame.result || 'Claude 执行失败'))
      }
      if (!hasText) report(frame.result)
      io.done()
    }
  }
  function cancel() {
    if (!running) return false
    io.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
    return true
  }
  return { flags, init, prompt, receive, cancel }
}
