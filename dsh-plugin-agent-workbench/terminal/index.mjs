import { spawn } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validModel } from '../engines/model.mjs'
import { windowsLaunch, terminalData, terminalSize } from './windows-bridge.mjs'
import { catalog } from './discover.mjs'

export { discoverAgents } from './discover.mjs'

const bridge = fileURLToPath(new URL('./pty.py', import.meta.url))
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const sizes = (cols, rows) => {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 1000 || rows < 1 || rows > 1000) {
    throw new Error('终端尺寸无效')
  }
  return [cols, rows]
}

export function launchArgs(id, model, resumeId) {
  if (resumeId && (typeof resumeId !== 'string' || !uuid.test(resumeId))) throw new Error('原生会话 ID 无效')
  if (model && !resumeId && !validModel(model)) throw new Error('模型名称无效')
  const modelArgs = model && !resumeId ? ['--model', model] : []
  if (id === 'codex') {
    return ['-a', 'on-request', '-s', 'workspace-write', ...modelArgs, ...(resumeId ? ['resume', resumeId] : [])]
  }
  if (id === 'claude') {
    return ['--permission-mode', 'default', ...modelArgs, ...(resumeId ? ['--resume', resumeId] : [])]
  }
  if (resumeId) throw new Error('该助手不支持从聊天恢复终端')
  return []
}

export function createTerminal({ agent, cwd, command, env:profileEnv, args = [], cols = 100, rows = 30, emit, resumeId, model }) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('请指定有效的项目目录')
  if (typeof emit !== 'function') throw new Error('缺少终端事件处理器')
  const { python, tui, agents } = catalog()
  const target = agents.find(a => a.id === agent)
  if (!target?.terminal) throw new Error(target?.reason || '终端不可用')
  if (command !== target.command || !Array.isArray(args) || args.length !== target.args.length
      || target.args.some((value, i) => value !== args[i])) throw new Error('助手安装路径已变化，请刷新后再试')
  const program = agent === 'dsh' ? tui : target.command
  const argv = [...target.args, ...launchArgs(agent, model, resumeId)]
  // The program and arguments never go through a shell. -I -S keeps imports
  // independent of untrusted local Python modules or sitecustomize.py.
  const env = { ...target.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', PWD: cwd }
  const root=agent==='codex'?'CODEX_HOME':agent==='claude'?'CLAUDE_CONFIG_DIR':null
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
    if (pipe.writableLength + Buffer.byteLength(data) > 1024 * 1024) throw new Error('终端输入过快，请稍后再试')
    pipe.write(data)
  }
  return {
    write(data) {
      if (typeof data !== 'string') throw new Error('终端输入无效')
      push(child.stdin, windows ? terminalData(data) : data)
    },
    resize(cols, rows) {
      sizes(cols, rows)
      const frame = Buffer.alloc(4)
      frame.writeUInt16BE(cols)
      frame.writeUInt16BE(rows, 2)
      if (windows) push(child.stdin, terminalSize(frame))
      else push(control, frame)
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
