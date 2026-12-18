import { windowsLaunch } from '../terminal/windows-bridge.mjs'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

const LIMIT = 16 * 1024 * 1024

// Each tab owns exactly one local CLI process group. Never invoke a shell or
// write a prompt, a permission reply or a credential into the command line.
export function openPipe({ command, cwd, env, args = [] }, flags, receive, failed) {
  const group = process.platform !== 'win32'
  const launch = group ? {exe:command,args:[...args,...flags]} :
    windowsLaunch('chat', command, [...args,...flags])
  const child = spawn(launch.exe, launch.args, {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: group, windowsHide: true,
  })
  const decoder = new StringDecoder()
  let buffer = ''
  let closed = false
  let hint = ''

  function fail(error) {
    if (!closed) {
      close()
      failed(error)
    }
  }
  function signal(how) {
    try {
      if (!child.pid) return
      if (group) process.kill(-child.pid, how)
      else child.kill(how)
    } catch { /* The process group has already drained. */ }
  }
  let timer
  function close() {
    if (closed) return
    closed = true
    child.stdin.end()
    // On Windows, EOF tells the bridge to terminate and drain its job.
    if (group) signal('SIGTERM')
    timer = setTimeout(() => {
      if (group || child.exitCode === null) signal('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
    }, 1500)
    timer.unref()
  }
  function write(frame) {
    if (closed) throw new Error('编程助手连接已关闭')
    const line = JSON.stringify(frame) + '\n'
    if (Buffer.byteLength(line) + child.stdin.writableLength > LIMIT) throw new Error('助手输入超出限制')
    child.stdin.write(line)
  }
  child.on('error', err => fail(new Error('助手无法启动或运行：' + (err.code || '进程错误'))))
  child.stdin.on('error', () => fail(new Error('助手输入流已关闭')))
  child.stdout.on('error', () => fail(new Error('助手输出流已关闭')))
  child.stderr.on('error', () => {})
  // Never echo stderr: a CLI may print login URLs, env vars or request headers.
  child.stderr.on('data', chunk => {
    const line = chunk.toString()
    if (/not (?:logged|signed) in|unauthorized|authentication required|please log in|未登录/i.test(line)) {
      hint = '请先在原生终端中登录'
    } else if (/unknown (?:option|argument)|unrecognized flag|unexpected argument/i.test(line)) {
      hint = '当前版本不支持此启动参数，请更新 CLI 或使用终端'
    }
  })
  child.stdout.on('data', chunk => {
    if (closed) return
    buffer += decoder.write(chunk)
    const frames = buffer.split('\n')
    buffer = frames.pop()
    if (buffer.length > LIMIT) return fail(new Error('助手输出超过单条消息限制'))
    for (const line of frames) {
      if (closed) return
      if (!line.trim()) continue
      if (line.length > LIMIT) return fail(new Error('助手输出超过单条消息限制'))
      let frame
      try { frame = JSON.parse(line) } catch { return fail(new Error('该助手未返回标准 JSON 消息，请检查 CLI 版本或切换到终端')) }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return fail(new Error('助手消息格式不正确'))
      try { receive(frame) } catch (error) { fail(error) }
    }
  })
  child.stdout.on('end', () => fail(new Error(hint || '助手输出流已结束，请检查登录、模型和 CLI 版本')))
  // A stray descendant may hold stdio open after its parent has exited.
  child.on('exit', () => {
    if (!closed) setTimeout(() => fail(new Error(hint || '助手意外退出，请在终端核对登录状态')), 250).unref()
  })
  child.on('close', code => fail(new Error(hint || '助手进程已退出，退出码 ' + String(code))))
  const drained = new Promise(resolve => child.once('close', () => {
    // A helper can close stdio and keep running in the old process group.
    // Wait out the grace period in that case. Cancel deferred signals as
    // soon as the group disappears, so a reused pid cannot be targeted.
    function check() {
      if (group && child.pid) {
        try {
          process.kill(-child.pid, 0)
          setTimeout(check, 40)
          return
        } catch { /* no remaining group owned by this process */ }
      }
      clearTimeout(timer)
      resolve()
    }
    check()
  }))
  return { write, close, drained }
}
