import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { cliPath, cliEnvironment, closeCliPipes, startCli, failure } from './transport.mjs'

const DRAIN_MS = 250

function validModel(row) {
  return typeof row?.model === 'string' && row.model.length > 0 &&
    typeof row.displayName === 'string' &&
    (row.defaultReasoningEffort == null || typeof row.defaultReasoningEffort === 'string') &&
    Array.isArray(row.supportedReasoningEfforts) &&
    row.supportedReasoningEfforts.every(effort => typeof effort?.reasoningEffort === 'string' && effort.reasoningEffort.length > 0) &&
    (row.serviceTiers == null || (Array.isArray(row.serviceTiers) && row.serviceTiers.every(tier => typeof tier?.id === 'string')))
}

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
  const timer = setTimeout(() => { timedOut = true; stop() }, 15_000)
  child.stderr.resume()
  child.stdout.on('data', chunk => {
    bytes += chunk.length
    if (bytes > 16 * 1024 * 1024 && !oversized) { oversized = true; stop() }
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
      let message
      try { message = JSON.parse(line) } catch {
        throw failure('INVALID_CATALOG', 'Codex model picker returned an invalid JSON frame.')
      }
      if (message == null || typeof message !== 'object' || Array.isArray(message)) {
        throw failure('INVALID_CATALOG', 'Codex model picker returned an invalid message.')
      }
      if (message.id !== requestId || message.method) continue
      if (message.error) {
        const code = Number.isSafeInteger(message.error.code) ? ` (code ${message.error.code})` : ''
        throw failure('INVALID_CATALOG', `Codex model picker reported a JSON-RPC error${code}.`)
      }
      if (requestId === 1) {
        send({ method: 'initialized' })
        nextPage()
        continue
      }
      const page = message.result
      if (!Array.isArray(page?.data)) throw failure('INVALID_CATALOG', 'Codex returned an invalid model list.')
      const visible = page.data.filter(model => !model?.hidden)
      if (!visible.every(validModel)) throw failure('INVALID_CATALOG', 'Codex returned invalid metadata for a visible model.')
      models.push(...visible)
      if (page.nextCursor == null) return models
      if (typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)) {
        throw failure('INVALID_CATALOG', 'Codex returned an invalid pagination cursor.')
      }
      cursors.add(page.nextCursor)
      nextPage(page.nextCursor)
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
