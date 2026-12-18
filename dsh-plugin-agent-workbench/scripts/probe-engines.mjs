// Usage: node scripts/probe-engines.mjs dsh /absolute/path/to/dsh
// Optional, never executed by the test runner. No session, login or model turn.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openPipe } from '../engines/pipe.mjs'
import { claude } from '../engines/claude.mjs'
import { codex } from '../engines/codex.mjs'
import { acp } from '../engines/acp.mjs'

async function probe(agent, command) {
  const adapters = { claude, codex, dsh: acp, gemini: acp, codebuddy: acp, opencode: acp, workbuddy: acp }
  if (!Object.hasOwn(adapters, agent) || !command || !isAbsolute(command) || process.argv.length !== 4) {
    throw new Error('Usage: node scripts/probe-engines.mjs <agent> /absolute/path/to/trusted-cli')
  }
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-probe-'))
  // Set an empty, private home; do not inherit keys, login or shell config.
  const env = {
    HOME: cwd, TMPDIR: cwd, LANG: 'en_US.UTF-8',
    PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    XDG_CONFIG_HOME: cwd, XDG_DATA_HOME: cwd, XDG_CACHE_HOME: cwd,
    XDG_STATE_HOME: cwd, DSH_HOME: cwd, CODEX_HOME: cwd,
    GEMINI_CLI_HOME: cwd, GEMINI_FORCE_FILE_STORAGE: 'true',
    CODEBUDDY_CONFIG_DIR: cwd, WORKBUDDY_CONFIG_DIR: cwd, CLAUDE_CONFIG_DIR: cwd,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
  }
  let pipe, timer
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Handshake timed out')), 20000)
      function receive(frame) {
        if (agent === 'claude') {
          if (frame.type !== 'control_response' || frame.response?.request_id !== '1') return
          if (frame.response.subtype !== 'success') return reject(new Error('Claude initialize failed'))
          console.log(agent, 'stream-json initialize OK (--bare)')
        } else {
          if (frame.id !== 1 || frame.method) return
          if (frame.error || !frame.result) return reject(new Error('initialize failed'))
          if (agent === 'codex') console.log(agent, 'app-server initialize OK')
          else {
            if (frame.result.protocolVersion !== 1) return reject(new Error('Unsupported ACP version'))
            const caps = frame.result.agentCapabilities || {}
            console.log(agent, 'ACP v1 initialize OK', { load: !!caps.loadSession, resume: !!caps.sessionCapabilities?.resume })
          }
        }
        resolve()
      }
      const adapter = adapters[agent]({
        request(method, params) {
          if (method !== 'initialize') throw new Error('Only initialize is allowed')
          pipe.write(agent === 'claude'
            ? { type: 'control_request', request_id: '1', request: { subtype: method, ...params } }
            : { jsonrpc: '2.0', method, id: 1, params })
        },
      }, { cwd, agent })
      const flags = agent === 'claude' ? ['--bare', ...adapter.flags] : adapter.flags
      pipe = openPipe({ cwd, env, command }, flags, receive, reject)
      adapter.init()
    })
  } finally {
    clearTimeout(timer)
    pipe?.close()
    await pipe?.drained
    await rm(cwd, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  probe(...process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1 })
}
