import { runtimePolicy, limits } from './runtime.mjs'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { rustCall } from '../rust-core.mjs'
import { openPipe } from './pipe.mjs'
import { codex } from './codex.mjs'
import { claude } from './claude.mjs'
import { acp } from './acp.mjs'

const adapters = { codex, claude, acp }
// The host supplies the command, environment, directory and saved native id.
// All session identifiers shown to the renderer are opaque, never argv fragments.
export function createChat(options) {
  const { agent, cwd, command, emit } = options
  if (!isAbsolute(command) || !isAbsolute(cwd)) throw new Error('助手或工作目录不正确')
  const adapter = rustCall('workbench.protocol.validate', { agent, model: options.model, resumeId: options.resumeId })
  let sessionId = options.resumeId || null
  let connection, active, disposed = false
  const approvals = new Map()
  const drains = new Set()

  function removeApproval(id, notify = true) {
    const item = approvals.get(id)
    if (!item) return
    clearTimeout(item.timer)
    approvals.delete(id)
    if (notify) emit({ type: 'revoked', id })
  }

  function finish(error) {
    if (!active) return
    const cancelled = active.cancelled
    clearTimeout(active.timer)
    for (const id of approvals.keys()) removeApproval(id)
    active = null
    const events = runtimePolicy('finish', { cancelled, error: error ? String(error.message || error) : undefined })
    for (const event of events) emit(event)
  }

  function start() {
    const conn = {}
    connection = conn
    let pending, pipe
    let seq = 0
    function close(error) {
      if (connection !== conn) return
      connection = null
      clearTimeout(pending?.timer)
      pending = null
      pipe?.close()
      if (!active && error && !disposed) {
        pipe?.drained.then(() => {
          if (!active && !disposed && !connection) emit(runtimePolicy('disconnected'))
        })
      }
      const turn = active
      if (!turn || !pipe) return finish(error)
      clearTimeout(turn.timer)
      for (const id of approvals.keys()) removeApproval(id)
      // Keep the turn occupied until the old CLI has actually terminated.
      pipe.drained.then(() => { if (active === turn) finish(error) })
    }
    function write(message) {
      if (connection !== conn) throw new Error('会话连接已释放')
      pipe.write(message)
    }
    // One in-flight client request at a time. Incoming server requests use a
    // separate namespace, even if their numeric IDs collide with ours.
    function request(method, params, callback, longRunning = false) {
      if (pending) throw new Error('上一条协议请求尚未完成')
      const id = ++seq
      pending = { id, method, callback }
      if (!longRunning) {
        pending.timer = setTimeout(() => close(new Error('等待助手响应超时：' + method)), limits.requestMs)
        pending.timer.unref()
      }
      if (agent === 'claude') write({ type: 'control_request', request_id: String(id), request: { subtype: method, ...params } })
      else write({ jsonrpc: '2.0', id, method, params })
    }
    function receive(frame) {
      const route=runtimePolicy('reply',{agent,active:!!active,cancelled:active?.cancelled,
        models:!!conn.adapter.models, pending:pending?.id, method:frame.method,id:frame.id,
        kind:frame.type,requestId:frame.response?.request_id,update:frame.params?.update?.sessionUpdate})
      if (route==='ignore') return
      if (route==='event') return conn.adapter.receive(frame)
      if (route==='close') return close()
      if (route==='control') {
        const r = frame.response
        frame = { id: pending.id, result: r.response, error: r.subtype === 'success' ? undefined : { message: r.error || '初始化失败' } }
      }
      const job = pending
      pending = null
      clearTimeout(job.timer)
      if (frame.error) throw new Error(job.method + '：' + (frame.error.message || '请求失败'))
      if (!Object.hasOwn(frame, 'result')) throw new Error('助手响应缺少结果：' + job.method)
      job.callback(frame.result)
    }
    const io = {
      write, request,
      get session() { return sessionId },
      sessionReady(id) {
        if (rustCall('workbench.protocol.session', { id, session: sessionId })) {
          sessionId = id
          emit({ type: 'session', id })
        }
      },
      report(type, text) {
        if (active && !active.cancelled && typeof text === 'string' && text) emit({ type, text })
      },
      ask(key, text, reply) {
        if (active.cancelled) return reply(false, true)
        const denied = rustCall('workbench.protocol.approval', { key, text, keys: [...approvals.values()].map(item => item.key) })
        if (denied) {
          io.report('status', denied)
          return reply(false, false)
        }
        const id = randomUUID()
        const timer = setTimeout(() => {
          if (connection !== conn || !approvals.has(id)) return
          removeApproval(id)
          const { type, text, allow } = runtimePolicy('expired')
          io.report(type, text)
          try { reply(allow, false) } catch (error) { close(error) }
        }, limits.approvalMs)
        timer.unref()
        approvals.set(id, { key, reply, timer })
        emit({ type: 'approval', id, text })
      },
      revoked(key) {
        for (const [id, item] of approvals) if (item.key === key) removeApproval(id)
      },
      done(error) {
        if (runtimePolicy('done',{cancelled:active?.cancelled,failed:!!error,pending:!!pending,approvals:approvals.size})) close(error)
        else finish()
      },
    }
    conn.close = close
    conn.adapter = adapters[adapter](io, options)
    pipe = openPipe(options, conn.adapter.flags, receive, close)
    drains.add(pipe.drained)
    pipe.drained.finally(()=>drains.delete(pipe.drained))
    return conn
  }

  function send(text) {
    const drain=runtimePolicy('send',{disposed,active:!!active,text,connected:!!connection,draining:drains.size})
    const turn = active = { cancelled: false }
    function launch() {
      if (active !== turn) return
      const next = runtimePolicy('launch', { cancelled: turn.cancelled, disposed, connected: !!connection })
      if (next === 'finish') return finish()
      try {
        if (next === 'prompt') connection.adapter.prompt(text)
        else start().adapter.init(text)
      } catch (error) { connection ? connection.close(error) : finish(error) }
    }
    if (drain) Promise.allSettled([...drains]).then(launch)
    else launch()
  }
  function respond(id, allow) {
    const item = approvals.get(id)
    const approved=runtimePolicy('respond',{known:!!item,active:!!active,cancelled:active?.cancelled,allow})
    removeApproval(id, false)
    try { item.reply(approved, false) }
    catch (error) { connection?.close(error); throw error }
    return true
  }
  function cancel() {
    const plan = runtimePolicy('cancel', { active: !!active, cancelled: active?.cancelled, connected: !!connection })
    if (!plan.cancel) return
    active.cancelled = true
    const conn = connection
    if (!plan.connected) return
    try {
      for (const [id, item] of approvals) {
        removeApproval(id)
        item.reply(plan.allow, true)
      }
      if (!conn.adapter.cancel()) return conn.close()
      active.timer = setTimeout(() => conn.close(), limits.cancelMs)
      active.timer.unref()
    } catch { conn.close() }
  }
  function dispose() {
    disposed = true
    cancel()
    connection?.close()
    return Promise.allSettled([...drains])
  }
  return { send, respond, cancel, dispose, models: () => connection?.adapter.models?.(),
    get connected() { return !!connection || !!active || drains.size > 0 } }
}
