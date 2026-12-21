import { codex, policy } from './core.mjs'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { cliPath, cliEnvironment, closeCliPipes, startCli, failure } from './transport.mjs'

const DRAIN_MS = policy.drainMs

// This is the same provider-scoped, paginated picker the Codex CLI uses.
export async function readModelPicker(configuredExecutable, signal) {
  signal?.throwIfAborted()
  const executable = await cliPath(configuredExecutable)
  const { child, closed, kill } = startCli(executable, policy.catalog.picker, tmpdir(), cliEnvironment(), signal,
    { reapGroupOnClose: true })
  const exit = closed.then(code => ({ code }), error => ({ error }))
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let requestId = policy.catalog.initialize.id, timedOut = false, oversized = false, bytes = 0, drain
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
  const models = [], cursors = new Set()
  try {
    send(policy.catalog.initialize)
    for await (const line of lines) {
      signal?.throwIfAborted()
      if (oversized || timedOut) break
      const page = codex('model', { op: 'page', line, id: requestId, cursors: [...cursors] })
      if (!page) continue
      if (page.initialized) send(page.initialized)
      models.push(...page.models)
      if (!page.request) return models
      const { id, params } = page.request
      if (params.cursor) cursors.add(params.cursor)
      requestId = id
      send(page.request)
    }
    signal?.throwIfAborted()
    if (oversized || timedOut) codex('model', { op: 'catalogExit', picker: true, timedOut, oversized })
    const { error, code } = await exit
    if (error?.code === 'ENOENT' && error.path === executable) {
      throw failure('INVALID_CONFIG', 'Codex CLI executable was not found. Install the CLI or set executable to its absolute path.')
    }
    if (error) throw error
    codex('model', { op: 'catalogExit', picker: true, code })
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
