import { validEffort } from './model.mjs'

// Native app-server protocol, using the user's own CLI account. Never accept
// policy amendments, "always allow", or an approval for a different turn.
export function codex(io, { cwd, model, effort = '', fast, readOnly = false }) {
  if (effort !== '' && (!validEffort(effort) || effort !== effort.toLowerCase())) throw new Error('无效的推理等级')
  if (typeof readOnly !== 'boolean') throw new Error('无效的 Codex 工作区权限')
  if (fast !== undefined && (typeof fast !== 'boolean'||!model)) throw new Error('无效的快速模式')
  const tier = fast===undefined ? undefined : fast ? 'priority' : 'default'
  let turn
  let queued = []
  let queuedBytes = 0
  const streamed = new Set()
  const tools = new Map()
  function init(text) {
    io.request('initialize', { clientInfo: { name: 'dsh_agent_workbench', version: '1.0.0' } }, () => {
      io.write({ method: 'initialized', params: {} })
      const id = io.session
      io.request(id ? 'thread/resume' : 'thread/start', {
        cwd, approvalPolicy: 'on-request', sandbox: readOnly ? 'read-only' : 'workspace-write',
        ...(model && { model }), ...(tier && { serviceTier:tier }), ...(id && { threadId: id }),
      }, result => {
        if (result.cwd && result.cwd !== cwd) throw new Error('Codex 工作目录与当前项目不符，已阻止发送')
        if (result.approvalPolicy === 'never' || result.sandbox?.type === 'dangerFullAccess') {
          throw new Error('Codex 未启用工作区安全限制，已阻止发送')
        }
        if (readOnly && result.sandbox?.type !== 'readOnly') {
          throw new Error('Codex 未确认只读沙箱，已阻止发送')
        }
        if (tier && (result.model!==model || !Object.hasOwn(result,'serviceTier') ||
            (result.serviceTier ?? 'default')!==tier)) {
          throw new Error('Codex 未确认所选模型或速度，已阻止发送')
        }
        io.sessionReady(result.thread?.id)
        prompt(text)
      })
    })
  }
  function prompt(text) {
    streamed.clear()
    tools.clear()
    turn = null
    queued = []
    queuedBytes = 0
    io.request('turn/start', {
      threadId: io.session, input: [{ type: 'text', text }],
      ...(model && { model }), ...(effort && { effort }), ...(tier && { serviceTierForTurn:tier }),
    }, result => {
      turn = result.turn?.id
      if (!turn) throw new Error('Codex 未返回本轮编号')
      const early = queued
      queued = []
      for (const frame of early) {
        if (!turn) break
        receive(frame)
      }
    })
  }
  function approve({ id, method, params: p }) {
    const reply = result => io.write({ id, result })
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      if (readOnly) {
        io.report('status', '只读模式已拒绝额外的命令或文件权限。')
        return reply({ decision: 'decline' })
      }
      const command = method === 'item/commandExecution/requestApproval'
      const details = { ...tools.get(p.itemId), ...p }
      const detail = JSON.stringify(details, null, 2)
      if ((command && !details.command && !details.networkApprovalContext) ||
          (!command && !details.changes && !p.grantRoot) ||
          (p.availableDecisions && !p.availableDecisions.includes('accept'))) {
        io.report('status', '审批信息不足或需要持久授权，已拒绝。可在原生终端确认。')
        return reply({ decision: 'decline' })
      }
      return io.ask(id, (command ? '执行命令' : '修改文件') + '\n' + detail, allowed =>
        reply({ decision: allowed ? 'accept' : 'decline' }))
    }
    io.report('status', '聊天模式无法处理 ' + method + '，已拒绝。请在终端继续。')
    if (method === 'item/permissions/requestApproval') return reply({ permissions: {}, scope: 'turn' })
    if (method === 'mcpServer/elicitation/request') return reply({ action: 'decline', content: null, _meta: null })
    io.write({ id, error: { code: -32601, message: 'Unsupported request' } })
  }
  function receive(frame) {
    const { method, params: p = {}, id } = frame
    if (!method) return
    if (p.threadId !== io.session) {
      if (id !== undefined) io.write({ id, error: { code: -32602, message: 'Session mismatch' } })
      return
    }
    if (method === 'serverRequest/resolved') return io.revoked(p.requestId)
    if (!turn && io.session && (p.turnId || p.turn?.id)) {
      queuedBytes += Buffer.byteLength(JSON.stringify(frame))
      if (queued.length >= 512 || queuedBytes > 8 * 1024 * 1024) throw new Error('Codex 启动事件过多')
      queued.push(frame)
      return
    }
    if (!turn || (p.turnId || p.turn?.id) !== turn) {
      if (id !== undefined) io.write({ id, error: { code: -32602, message: 'Inactive turn' } })
      return
    }
    if (id !== undefined) return approve(frame)
    const item = p.item
    if (method === 'item/agentMessage/delta') {
      streamed.add(p.itemId)
      io.report('text', p.delta)
    } else if (method === 'item/completed' && item?.type === 'agentMessage' && !streamed.has(item.id)) {
      io.report('text', item.text)
    } else if (method === 'item/completed') {
      tools.delete(item?.id)
      streamed.delete(item?.id)
    } else if (method === 'item/started' && item) {
      if ((item.type === 'commandExecution' || item.type === 'fileChange') && tools.size < 128 && JSON.stringify(item).length <= 10000) {
        tools.set(item.id, item)
      }
      if (item.type === 'commandExecution') io.report('tool', item.command)
      if (item.type === 'fileChange') io.report('tool', '修改文件 ' + (item.changes || []).map(c => c.path).join('、'))
      if (item.type === 'mcpToolCall') io.report('tool', item.server + ' · ' + item.tool)
      if (item.type === 'webSearch') io.report('tool', '搜索 ' + (item.query || ''))
    } else if (method === 'error') {
      io.report(p.willRetry ? 'status' : 'error', p.error?.message || 'Codex 连接异常')
    } else if (method === 'turn/completed') {
      turn = null
      io.done(p.turn.status === 'completed' ? undefined : new Error(p.turn.error?.message || 'Codex 执行中断'))
    }
  }
  function cancel() {
    if (!turn) return false
    io.write({ id: -1, method: 'turn/interrupt', params: { threadId: io.session, turnId: turn } })
    return true
  }
  return { flags: ['--no-daemon', 'app-server', '--stdio'], init, prompt, receive, cancel }
}
