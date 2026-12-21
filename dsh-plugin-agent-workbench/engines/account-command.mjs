import { limits } from './runtime.mjs'
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { windowsLaunch } from '../terminal/windows-bridge.mjs'

// Internal only. Callers supply catalog commands, fixed flags and a private cwd.
// Both streams are untrusted. Never attach output, arguments or env to errors.
export async function runAccountCommand({ command, args = [], env }, flags, { cwd, signal, timeout = limits.accountMs } = {}) {
  if (!command || !isAbsolute(command) || !cwd || !isAbsolute(cwd) || !env || signal?.aborted) {
    throw new Error('无法启动账户检测')
  }
  const group = process.platform !== 'win32'
  const argv = [...args, ...flags]
  const launch = group ? { exe:command, args:argv } : windowsLaunch('chat', command, argv)
  let child
  try {
    child = spawn(launch.exe, launch.args, {
      cwd, env, detached:group, windowsHide:true,
      // The Windows bridge treats EOF from its owner as cancellation.
      stdio:[group ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
  } catch { throw new Error('无法启动账户检测') }

  return new Promise((resolve, reject) => {
    const output = { stdout:[], stderr:[] }
    let bytes = 0, stopped = false
    function terminate() {
      if (!child.pid) return
      try {
        if (group) process.kill(-child.pid, 'SIGKILL')
        else child.stdin.end() // bridge drains its Job, even on cancellation
      } catch { /* already exited */ }
    }
    function stop() {
      if (stopped) return
      stopped = true
      terminate()
      // Fall back to closing the job's owning handle if the bridge stalls.
      if (!group) setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
      }, limits.killGraceMs).unref()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const timer = setTimeout(stop, timeout)
    signal?.addEventListener('abort', stop, {once:true})
    child.once('error', stop)
    child.stdin?.on('error', stop)
    for (const name of ['stdout','stderr']) {
      child[name].on('error', stop)
      child[name].on('data', chunk => {
        bytes += chunk.length
        if (bytes > limits.accountBytes) return stop()
        output[name].push(chunk)
      })
    }
    child.once('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (!stopped && group) terminate()
      if (stopped || !Number.isInteger(code)) return reject(new Error('账户检测中断'))
      resolve({ code, stdout:Buffer.concat(output.stdout).toString(), stderr:Buffer.concat(output.stderr).toString() })
    })
  })
}
