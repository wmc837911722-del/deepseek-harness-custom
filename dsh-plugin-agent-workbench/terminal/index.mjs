import { limits } from '../engines/runtime.mjs'
import { spawn } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rustCall } from '../rust-core.mjs'
import { windowsLaunch, terminalData, terminalSize } from './windows-bridge.mjs'
import { catalog } from './discover.mjs'

export { discoverAgents } from './discover.mjs'

const bridge = fileURLToPath(new URL('./pty.py', import.meta.url))
const sizes = (cols, rows) => rustCall('workbench.terminal.size', { cols, rows })

export function launchArgs(id, model, resumeId) {
  return rustCall('workbench.terminal.args', { id, model, resumeId })
}

export function createTerminal({ agent, cwd, command, env:profileEnv, args = [], cols = 100, rows = 30, emit, resumeId, model }) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('请指定有效的项目目录')
  if (typeof emit !== 'function') throw new Error('缺少终端事件处理器')
  const { python, tui, agents } = catalog()
  const target = agents.find(a => a.id === agent)
  const { program, argv, root, extra } = rustCall('workbench.terminal.launch', {
    target: target && { command:target.command, args:target.args, terminal:target.terminal, reason:target.reason },
    id:agent, command, args, cwd, model, resumeId, tui,
  })
  const env = { ...target.env, ...extra }
  if(root && profileEnv?.[root])env[root]=profileEnv[root]
  if (agent === 'dsh') env.PATH = dirname(target.command) + ':' + env.PATH
  const windows = process.platform === 'win32'
  const geometry = sizes(cols, rows)
  const launch = windows ? windowsLaunch('pty', program, argv, cols, rows) :
    {exe:python, args:['-I', '-S', '-B', bridge, ...geometry.map(String), program, ...argv]}
  const child = spawn(launch.exe, launch.args, {
    cwd, env, windowsHide:true,
    stdio: windows ? 'pipe' : ['pipe', 'pipe', 'pipe', 'pipe'],
  })
  const control = child.stdio[3]
  let closing = false, closed = false, failed = false, resolveExit, timer
  const finished = new Promise(resolve => { resolveExit = resolve })
  const fail = error => {
    if (closing || failed) return
    failed = true
    emit({ type: 'error', text: '终端异常：' + (error.code || error.message || '无法启动') })
  }
  child.on('error', fail)
  for (const pipe of [child.stdin, child.stdout, child.stderr, control].filter(Boolean)) {
    pipe.on('error', error => {
      if (!['EPIPE', 'ECONNRESET'].includes(error.code)) fail(error)
    })
  }
  child.stdout.setEncoding('utf8').on('data', text => { if (!closing) emit({ type: 'pty', text }) })
  // Only bridge diagnostics reach stderr. Never surface a traceback, env or payload.
  child.stderr.on('data', () => fail(new Error('伪终端连接失败')))
  child.once('close', code => {
    clearTimeout(timer)
    closed = true
    resolveExit()
    emit({ type: 'exit', code: Number.isInteger(code) ? code : 1 })
  })
  function push(pipe, data) {
    if (closed || closing || !pipe.writable) throw new Error('终端已关闭')
    const available = limits.terminalBytes - pipe.writableLength
    if (windows && typeof data === 'string') data = terminalData(data, available)
    if (data === undefined || Buffer.byteLength(data) > available) throw new Error('终端输入过快，请稍后再试')
    pipe.write(data)
  }
  return {
    write(data) {
      if (typeof data !== 'string') throw new Error('终端输入无效')
      push(child.stdin, data)
    },
    resize(cols, rows) {
      sizes(cols, rows)
      if (windows) return push(child.stdin, terminalSize(cols, rows))
      const frame = Buffer.alloc(4)
      frame.writeUInt16BE(cols)
      frame.writeUInt16BE(rows, 2)
      push(control, frame)
    },
    dispose() {
      if (!closing && !closed) {
        closing = true
        // Windows EOF notifies the Job owner. Forced termination also
        // closes its job handle if a foreground program stalls a write.
        control?.end()
        child.stdin.destroy()
        timer = setTimeout(() => { if (!closed) child.kill('SIGTERM') }, 2000)
        timer.unref()
      }
      return finished
    },
  }
}
