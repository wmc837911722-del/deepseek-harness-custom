import { codex, policy } from './core.mjs'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { cliPath, cliEnvironment, closeCliPipes, startCli, failure } from './transport.mjs'

const DRAIN_MS = policy.drainMs

// This is the same provider-scoped, paginated picker the Codex CLI uses.
export async function readModelPicker(configuredExecutable, signal) {
  signal?.throwIfAborted()
  const executable = await cliPath(configuredExecutable)
  const { child, closed, kill } = startCli(executable, ['app-server', '--stdio'], tmpdir(), cliEnvironment(), signal,
    { reapGroupOnClose: true })
  const exit = closed.then(code => ({ code }), error => ({ error }))
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let requestId = 1, timedOut = false, oversized = false, bytes = 0, drain
  const closePipes = () => {
    lines.close()
    closeCliPipes(child)
  }
  const stop = () => { kill(); closePipes() }
  // Bound both a detached pipe owner and a wrapper with a closed protocol stream.
  const drainSoon = () => { drain ??= setTimeout(stop, DRAIN_MS) }
  child.once('exit', drainSoon)
  child.stdout.once('end', drainSoon)
  signal?.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(() => { timedOut = true; stop() }, policy.requestMs)
  child.stderr.resume()
  child.stdout.on('data', chunk => {
    bytes += chunk.length
    if (bytes > policy.frameBytes && !oversized) { oversized = true; stop() }
  })
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  const nextPage = cursor => send({
    id: ++requestId, method: 'model/list',
    params: { modelProvider: 'openai', includeHidden: false, limit: 100, ...(cursor ? { cursor } : {}) },
  })
  const models = [], cursors = new Set()
  try {
    send({ id: requestId, method: 'initialize', params: { clientInfo: { name: 'dsh_codex_cli', version: '0.3.0' } } })
    for await (const line of lines) {
      signal?.throwIfAborted()
      if (oversized || timedOut) break
      const page = codex('model', { op: 'page', line, id: requestId, cursors: [...cursors] })
      if (!page) continue
      if (page.initialized) {
        send({ method: 'initialized' })
        nextPage()
        continue
      }
      models.push(...page.models)
      if (!page.next) return models
      cursors.add(page.next)
      nextPage(page.next)
    }
    signal?.throwIfAborted()
    if (timedOut) throw failure('TIMEOUT', 'Timed out reading the Codex model picker.')
    if (oversized) throw failure('INVALID_CATALOG', 'Codex model picker response exceeds 16 MiB.')
    const { error, code } = await exit
    if (error?.code === 'ENOENT' && error.path === executable) {
      throw failure('INVALID_CONFIG', 'Codex CLI executable was not found. Install the CLI or set executable to its absolute path.')
    }
    if (error) throw error
    const status = Number.isSafeInteger(code) ? ` (exit ${code})` : ''
    throw failure('INVALID_CATALOG', `Codex closed its model picker before returning a model list${status}.`)
  } finally {
    clearTimeout(timer)
    clearTimeout(drain)
    child.removeListener('exit', drainSoon)
    child.stdout.removeListener('end', drainSoon)
    signal?.removeEventListener('abort', stop)
    stop()
    await exit
    signal?.throwIfAborted()
  }
}
