import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { validModel } from './model.mjs'
import { openPipe } from './pipe.mjs'
import { codex } from './codex.mjs'
import { claude } from './claude.mjs'
import { acp } from './acp.mjs'

const adapters = { codex, claude, dsh: acp, gemini: acp, opencode: acp, codebuddy: acp, workbuddy: acp }
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_][\w.:-]{0,255}$/.test(id)


// The host supplies the command, environment, directory and saved native id.
// All session identifiers shown to the renderer are opaque, never argv fragments.
export function createChat(options) {
  const { agent, cwd, command, emit } = options
  if (!Object.hasOwn(adapters, agent) || !isAbsolute(command) || !isAbsolute(cwd)) throw new Error('助手或工作目录不正确')
  if (options.model && !validModel(options.model)) throw new Error('请使用有效模型 ID')
  if (options.resumeId && !validId(options.resumeId)) throw new Error('无法识别会话编号')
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
    if (cancelled) emit({ type: 'status', text: '已停止' })
    else if (error) emit({ type: 'error', text: String(error.message || error).slice(0, 3000) })
    emit({ type: 'done' })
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
          if (!active && !disposed && !connection) emit({ type: 'status', text: '助手进程已断开。已完成的消息不会重发，下一次发送时尝试重新连接。' })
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
        pending.timer = setTimeout(() => close(new Error('等待助手响应超时：' + method)), 60000)
        pending.timer.unref()
      }
      if (agent === 'claude') write({ type: 'control_request', request_id: String(id), request: { subtype: method, ...params } })
      else write({ jsonrpc: '2.0', id, method, params })
    }
    function receive(frame) {
      if (!active) {
        // A live ACP session may announce a changed model between turns.
        if (conn.adapter.models && frame.id === undefined && frame.method === 'session/update' &&
            frame.params?.update?.sessionUpdate === 'config_option_update') conn.adapter.receive(frame)
        return
      }
      if (agent === 'claude' && frame.type === 'control_response') {
        const r = frame.response
        if (!pending || String(pending.id) !== r?.request_id) return
        frame = { id: pending.id, result: r.response, error: r.subtype === 'success' ? undefined : { message: r.error || '初始化失败' } }
      }
      if (pending && frame.id === pending.id && !frame.method) {
        const job = pending
        pending = null
        clearTimeout(job.timer)
        if (frame.error) throw new Error(job.method + '：' + (frame.error.message || '请求失败'))
        if (!Object.hasOwn(frame, 'result')) throw new Error('助手响应缺少结果：' + job.method)
        if (active.cancelled) return close()
        job.callback(frame.result)
        return
      }
      conn.adapter.receive(frame)
    }
    const io = {
      write, request,
      get session() { return sessionId },
      sessionReady(id) {
        if (!validId(id) || (sessionId && sessionId !== id)) throw new Error('助手返回了不匹配的会话，已中止')
        if (!sessionId) {
          sessionId = id
          emit({ type: 'session', id })
        }
      },
      report(type, text) {
        if (active && !active.cancelled && typeof text === 'string' && text) emit({ type, text })
      },
      ask(key, text, reply) {
        if (active.cancelled) return reply(false, true)
        if (!(typeof key === 'string' && key) && !Number.isSafeInteger(key)) throw new Error('无效审批编号')
        if (text.length > 10000 || /[\u202a-\u202e\u2066-\u2069]/u.test(text)) {
          io.report('status', '审批内容过长或包含方向控制符，已拒绝。请在原生终端核对。')
          return reply(false, false)
        }
        if (approvals.size >= 32) throw new Error('等待授权的请求过多')
        for (const item of approvals.values()) if (item.key === key) throw new Error('重复的审批请求')
        const id = randomUUID()
        const timer = setTimeout(() => {
          if (connection !== conn || !approvals.has(id)) return
          removeApproval(id)
          io.report('status', '审批等待超过 10 分钟，已拒绝本次操作')
          try { reply(false, false) } catch (error) { close(error) }
        }, 600000)
        timer.unref()
        approvals.set(id, { key, reply, timer })
        emit({ type: 'approval', id, text })
      },
      revoked(key) {
        for (const [id, item] of approvals) if (item.key === key) removeApproval(id)
      },
      done(error) {
        if (active?.cancelled || error || pending || approvals.size) close(error)
        else finish()
      },
    }
    conn.close = close
    conn.adapter = adapters[agent](io, options)
    pipe = openPipe(options, conn.adapter.flags, receive, close)
    drains.add(pipe.drained)
    pipe.drained.finally(()=>drains.delete(pipe.drained))
    return conn
  }

  function send(text) {
    if (disposed) throw new Error('会话已关闭')
    if (active) throw new Error('请等待当前回复完成')
    if (typeof text !== 'string' || !text.trim()) throw new Error('请输入消息')
    const turn = active = { cancelled: false }
    function launch() {
      if (active !== turn) return
      if (turn.cancelled || disposed) return finish()
      try {
        if (connection) connection.adapter.prompt(text)
        else start().adapter.init(text)
      } catch (error) { connection ? connection.close(error) : finish(error) }
    }
    if (!connection && drains.size) Promise.allSettled([...drains]).then(launch)
    else launch()
  }
  function respond(id, allow) {
    const item = approvals.get(id)
    if (!item || !active || active.cancelled) throw new Error('审批已失效')
    removeApproval(id, false)
    try { item.reply(allow === true, false) }
    catch (error) { connection?.close(error); throw error }
    return true
  }
  function cancel() {
    if (!active || active.cancelled) return
    active.cancelled = true
    const conn = connection
    if (!conn) return
    try {
      for (const [id, item] of approvals) {
        removeApproval(id)
        item.reply(false, true)
      }
      if (!conn.adapter.cancel()) return conn.close()
      active.timer = setTimeout(() => conn.close(), 1800)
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
